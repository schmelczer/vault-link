import equal from "fast-deep-equal";
import { v4 as uuid } from "uuid";
import { posix } from "path";
import { reconcile } from "reconcile-text";
import { FileKind, type FileSystemOperations } from "./filesystem-operations";
import type {
    ClientStore,
    DocState,
    DocumentId,
    RelativePath,
    SyncState
} from "../persistence/store";
import { decodeText, hash, type HashedSnapshot } from "../utils/content-utils";
import { LocalChangesDuringReconciliation } from "../errors/errors";
import { findUnblockedMove, pathsConflict } from "../utils/portable-path";
import {
    allocateFreePath,
    createParentDirectory,
    removeEmptyParents,
    resolveDestination
} from "./file-paths";

export interface PlannedContentWrite {
    // The replacement is valid only while the observed bytes still match.
    expected?: HashedSnapshot;
    replacement: HashedSnapshot;
    mergeableText?: boolean;
    preserveLocal?: boolean;
}

export type PrepareContentWrite = (
    doc: DocState
) => Promise<PlannedContentWrite | undefined>;

interface PendingMove {
    id: DocumentId;
    from: RelativePath;
    to: RelativePath;
}

// Commit the identity at each completed move, including temporary parking paths.
// A restart must resolve a partial adapter operation before enumerating the disk.
export async function finishFileMove(
    fs: FileSystemOperations,
    store: ClientStore,
    recovering: boolean
): Promise<boolean> {
    const move = store.state.pendingMove;
    if (!move) {
        return true;
    }

    if (!fs.recoverableRename) {
        throw Error(
            "The adapter that started this file move is required for recovery"
        );
    }

    const published = await fs.recoverableRename(
        move.from,
        move.to,
        move.ticket,
        recovering
    );
    const next = store.cloneSync();
    const doc = next.docs[move.id];
    if (published && doc) {
        doc.path = move.to;
        delete doc.fingerprint;
    }

    delete next.pendingMove;
    await store.commitSync(next);
    await fs.finishRename?.(move.to, move.ticket);
    return published;
}

/**
 * Updates existing files in place, then deletes, renames, and creates files.
 * Takes ownership of the reconciled state and prepares one content write at a time.
 */
export async function applyFilePlan(
    fs: FileSystemOperations,
    store: ClientStore,
    result: SyncState,
    writes: ReadonlyMap<DocumentId, PrepareContentWrite> = new Map(),
    onPathsChanged?: () => void,
    deferred?: Map<DocumentId, RelativePath>
): Promise<ReadonlySet<DocumentId>> {
    const current = store.state;
    let changedDisk = false;
    const written = new Set<DocumentId>();
    // Only content I/O can be deferred. A failed metadata commit must stop the pass.
    async function contentIO<T>(
        id: DocumentId,
        path: RelativePath,
        operation: () => Promise<T>
    ): Promise<T | undefined> {
        try {
            return await operation();
        } catch (error) {
            if (
                !deferred ||
                !(error instanceof Error) ||
                error.name !== "QuotaExceededError"
            ) {
                throw error;
            }

            deferred.set(id, path);
            return undefined;
        }
    }

    try {
        // Validate existing materialized files before touching disk.
        const pendingMoves = new Map<DocumentId, PendingMove>();
        const existingWrites: {
            id: DocumentId;
            path: RelativePath;
            prepare: PrepareContentWrite;
        }[] = [];

        for (const [id, currentDoc] of Object.entries(current.docs)) {
            const from =
                currentDoc.observedHash !== undefined
                    ? currentDoc.path
                    : undefined;
            const to = result.docs[id]?.path;
            const prepare = writes.get(id);
            if (from === undefined) {
                continue;
            }

            const needsMove = to !== undefined && from !== to;
            if (!needsMove && prepare === undefined) {
                continue;
            }

            const info = await fs.stat(from);
            if (info?.kind !== FileKind.File) {
                throw new LocalChangesDuringReconciliation(from);
            }

            if (store.isProtected(from, info.size)) {
                if (prepare !== undefined) {
                    throw new LocalChangesDuringReconciliation(from);
                }

                result.docs[id] = structuredClone(currentDoc);
                continue;
            }

            if (prepare !== undefined) {
                existingWrites.push({ id, path: from, prepare });
            }

            if (needsMove) {
                pendingMoves.set(id, { id, from, to });
            }
        }

        // Phase 1: Load and update one existing file at its current path.
        for (const { id, path, prepare } of existingWrites) {
            const doc = (result.docs[id] ??= {});
            const candidate = structuredClone(doc);
            const write = await contentIO(id, path, async () =>
                prepare(candidate)
            );
            if (deferred?.has(id) ?? false) {
                continue;
            }

            if (write === undefined) {
                Object.assign(doc, candidate);
                continue;
            }

            if ((write.preserveLocal ?? false) && write.expected) {
                // Give the unsent file its own durable identity before changing
                // disk. On the next pass ordinary path reconciliation parks it
                // at a conflict sibling and downloads the accepted version.
                const fork = store.cloneSync();
                fork.docs[uuid()] = { path, observedHash: write.expected.hash };
                Reflect.deleteProperty(fork.docs, id);
                await store.commitSync(fork);
                throw new LocalChangesDuringReconciliation(path);
            }

            const base = candidate.baseContent;
            if (
                write.expected &&
                base &&
                write.replacement.hash !== base.hash
            ) {
                // Save the merge receipt before writing so retries won't merge the result twice.
                const withReceipt = store.cloneSync();
                if (
                    result.stateTag !== undefined &&
                    result.stateTag !== withReceipt.stateTag
                ) {
                    withReceipt.pendingStateTag = result.stateTag;
                }

                (withReceipt.docs[id] ??= {}).pendingMerge = {
                    base: { ...base },
                    ...(candidate.baseVersion === undefined
                        ? {}
                        : { baseVersion: candidate.baseVersion }),
                    resultHash: write.replacement.hash
                };
                await store.commitSync(withReceipt);
            }

            await contentIO(id, path, async () =>
                writePlannedContent(fs, path, write)
            );
            if (deferred?.has(id) ?? false) {
                continue;
            }

            Object.assign(doc, candidate);
            changedDisk = true;
            written.add(id);

            doc.observedHash = write.replacement.hash;
            delete doc.fingerprint;
            delete doc.pendingMerge;
        }

        // Phase 2: Delete removed files.
        for (const [id, currentDoc] of Object.entries(current.docs)) {
            if (
                currentDoc.observedHash === undefined ||
                currentDoc.path === undefined ||
                result.docs[id]?.path !== undefined
            ) {
                continue;
            }

            const from = currentDoc.path;
            const info = await fs.stat(from);
            if (info?.kind !== FileKind.File) {
                const doc = result.docs[id];
                if (doc) {
                    delete doc.path;
                    delete doc.observedHash;
                    delete doc.fingerprint;
                }

                continue;
            }

            if (store.isProtected(from, info.size)) {
                result.docs[id] = structuredClone(currentDoc);
                continue;
            }

            const live = await fs.read(from);
            if (
                !live ||
                (await hash(live.content)) !== currentDoc.observedHash
            ) {
                throw new LocalChangesDuringReconciliation(from);
            }

            if (fs.deleteIfUnchanged) {
                await fs.deleteIfUnchanged(from, live.content);
            } else {
                await fs.deleteFile(from);
            }

            changedDisk = true;
            await removeEmptyParents(fs, from);
        }

        // Phase 3: Execute cycle-safe renames.
        const moveFile = async (
            move: PendingMove,
            to: RelativePath
        ): Promise<void> => {
            if (fs.renameIfUnchanged) {
                const doc = current.docs[move.id];
                return fs.renameIfUnchanged(move.from, to, {
                    ...(doc?.localId !== undefined && { localId: doc.localId }),
                    ...(!written.has(move.id) &&
                        doc?.fingerprint !== undefined && {
                            fingerprint: doc.fingerprint
                        })
                });
            }

            if (!fs.recoverableRename) {
                return fs.rename(move.from, to);
            }

            const next = store.cloneSync();
            next.pendingMove = {
                id: move.id,
                from: move.from,
                to,
                ticket: uuid()
            };
            await store.commitSync(next);
            if (!(await finishFileMove(fs, store, false))) {
                throw new LocalChangesDuringReconciliation(move.from);
            }
        };

        const parkSource = async (move: PendingMove): Promise<void> => {
            const temp = await allocateFreePath(
                fs,
                result,
                move.id,
                posix.basename(move.from)
            );
            await moveFile(move, temp);
            changedDisk = true;
            await removeEmptyParents(fs, move.from);
            move.from = temp;
        };

        // Vacate aliased source names and directories before resolving destinations.
        // A genuine second file on a case-sensitive disk still occupies its path.
        for (const move of pendingMoves.values()) {
            if (pathsConflict(move.from, move.to)) {
                await parkSource(move);
            }
        }

        while (pendingMoves.size > 0) {
            const ready = findUnblockedMove(
                [...pendingMoves.values()],
                (move) => move.from
            );
            if (ready === undefined) {
                // Break a rename cycle (e.g. a.md <-> b.md) by parking one source temporarily.
                const park = [...pendingMoves.values()].at(-1);
                if (!park) {
                    break;
                }

                await parkSource(park);
                continue;
            }

            pendingMoves.delete(ready.id);
            const destination = await resolveDestination(
                fs,
                result,
                ready.id,
                ready.to
            );
            const doc = (result.docs[ready.id] ??= {});
            doc.path = destination;

            await createParentDirectory(fs, destination);
            delete doc.fingerprint;
            await moveFile(ready, destination);
            changedDisk = true;
            await removeEmptyParents(fs, ready.from);
        }

        // Phase 4: Download and create new files one at a time.
        for (const [id, prepare] of writes) {
            const before = current.docs[id];
            if (
                before?.observedHash !== undefined &&
                before.path !== undefined
            ) {
                continue;
            }

            const doc = result.docs[id];
            if (doc?.path === undefined) {
                continue;
            }

            const candidate = structuredClone(doc);
            const { path } = doc;
            let write: PlannedContentWrite | undefined = undefined;
            try {
                write = await contentIO(id, path, async () =>
                    prepare(candidate)
                );
            } catch (error) {
                // A new download can fail after disk changes have already succeeded.
                // Save those paths so the next scan keeps their document identities.
                if (changedDisk) {
                    await store.commitSync(result);
                }

                throw error;
            }

            if (deferred?.has(id) ?? false) {
                continue;
            }

            if (write === undefined) {
                Object.assign(doc, candidate);
                continue;
            }

            const destination = await resolveDestination(
                fs,
                result,
                id,
                doc.path
            );
            // A crash can make the downloaded bytes visible before the final
            // metadata commit. Reserve their identity before publishing them.
            if (store.state.docs[id]?.path !== destination) {
                const reserved = store.cloneSync();
                (reserved.docs[id] ??= {}).path = destination;
                await store.commitSync(reserved);
            }

            await createParentDirectory(fs, destination);
            const replacement = write;
            await contentIO(id, destination, async () =>
                writePlannedContent(fs, destination, replacement)
            );
            if (deferred?.has(id) ?? false) {
                continue;
            }

            Object.assign(doc, candidate);
            const localId = (await fs.stat(destination))?.localId;
            if (localId !== undefined) {
                doc.localId = localId;
            }

            changedDisk = true;
            written.add(id);

            doc.path = destination;
            doc.observedHash = write.replacement.hash;
            delete doc.fingerprint;
            delete doc.pendingMerge;
        }

        if (changedDisk || !equal(current, result)) {
            await store.commitSync(result);
        }

        return written;
    } finally {
        if (changedDisk) {
            onPathsChanged?.();
        }
    }
}

async function writePlannedContent(
    fs: FileSystemOperations,
    path: RelativePath,
    { expected, replacement, mergeableText }: PlannedContentWrite
): Promise<void> {
    if (mergeableText === true && expected && fs.atomicUpdateText) {
        const original = decodeText(expected.content);
        const updated = decodeText(replacement.content);
        await fs.atomicUpdateText(path, (live) => {
            if (live.text !== original) {
                throw new LocalChangesDuringReconciliation(path);
            }

            const cursors =
                live.cursors.length === 0
                    ? []
                    : reconcile(live.text, live, updated).cursors;
            return { text: updated, cursors };
        });
        return;
    }

    if (fs.writeIfUnchanged) {
        await fs.writeIfUnchanged(path, expected?.content, {
            content: replacement.content
        });
        return;
    }

    const current = await fs.read(path);
    if (
        current?.content.length !== expected?.content.length ||
        (current &&
            expected &&
            current.content.some((byte, i) => byte !== expected.content[i]))
    ) {
        throw new LocalChangesDuringReconciliation(path);
    }

    await fs.write(path, { content: replacement.content });
}
