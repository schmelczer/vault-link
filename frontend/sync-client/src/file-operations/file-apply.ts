import equal from "fast-deep-equal";
import { posix } from "path";
import { reconcile } from "reconcile-text";
import { FileKind, type FileSystemOperations } from "./filesystem-operations";
import {
    forkLocalDocument,
    type DocumentId,
    type RelativePath
} from "../persistence/store";
import { decodeText, hash } from "../utils/content-utils";
import { LocalChangesDuringReconciliation } from "../errors/errors";
import { planMoves } from "../sync-operations/moves";
import {
    prepareDownload,
    type FilePlan,
    type PlannedContentWrite
} from "../sync-operations/content";
import { FileJournal } from "./file-journal";
import {
    allocateFreePath,
    createParentDirectory,
    removeEmptyParents,
    resolveDestination
} from "./file-paths";

interface PendingMove {
    id: DocumentId;
    from: RelativePath;
    to: RelativePath;
}

/**
 * Updates existing files in place, then deletes, renames, and creates files.
 * Takes ownership of the reconciled state and prepares one content write at a time.
 */
export async function applyFilePlan(
    plan: FilePlan,
    onPathsChanged?: () => void,
    deferred?: Map<DocumentId, RelativePath>
): Promise<ReadonlySet<DocumentId>> {
    const { fs, store, result, excluded } = plan;
    const current = store.state;
    const journal = new FileJournal(store, result.stateTag);
    let changedDisk = false;
    const written = new Set<DocumentId>();

    function needsDownload(id: DocumentId, existing: boolean): boolean {
        const doc = result.docs[id];
        const remote = result.remoteDocs[id];

        return (
            doc?.path !== undefined &&
            remote !== undefined &&
            !excluded.has(id) &&
            (!existing || doc.baseContent?.version !== remote.contentVersion)
        );
    }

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

    async function applyContent(
        id: DocumentId,
        path: RelativePath,
        existing: boolean
    ): Promise<void> {
        const doc = result.docs[id];
        if (!doc) {
            return;
        }

        const download = await contentIO(id, path, async () =>
            prepareDownload(plan, id, existing ? path : undefined)
        );

        if (!download) {
            return;
        }

        const { write, baseContent, baseVersion, observedHash } = download;

        if (write) {
            try {
                if (write.preserveLocal === true && write.expected) {
                    // Give unsent work its own durable identity before allocating a conflict path.
                    const fork = store.cloneSync();
                    forkLocalDocument(fork, id, path, write.expected.hash);

                    await store.commitSync(fork);
                    throw new LocalChangesDuringReconciliation(path);
                }

                const destination = existing
                    ? path
                    : await resolveDestination(fs, result, id, path);

                await journal.begin(id, {
                    kind: "write",
                    path: destination,
                    ...(!existing &&
                        doc.basePath !== undefined && {
                            basePath: doc.basePath
                        }),
                    resultHash: observedHash,
                    base: baseContent,
                    baseVersion
                });

                if (!existing) {
                    await createParentDirectory(fs, destination);
                }

                await contentIO(id, destination, async () =>
                    writePlannedContent(fs, destination, write)
                );

                if (deferred?.has(id) ?? false) {
                    await journal.finish(id, store.state.docs[id]);
                    return;
                }

                changedDisk = true;
                written.add(id);
                delete doc.fingerprint;

                if (!existing) {
                    doc.path = destination;

                    const localId = (await fs.stat(destination))?.localId;
                    if (localId !== undefined) {
                        doc.localId = localId;
                    }
                }
            } finally {
                if ("dispose" in write.replacement) {
                    write.replacement.dispose();
                }
            }
        }

        Object.assign(doc, { baseContent, baseVersion, observedHash });
        delete doc.discardedBranchHash;

        // A content replacement does not incorporate a still-pending rename.
        const progress = { ...doc };

        if (existing) {
            progress.path = path;
            const prior = current.docs[id]?.basePath;

            if (prior === undefined) {
                delete progress.basePath;
            } else {
                progress.basePath = prior;
            }
        }

        await journal.finish(id, progress);
    }

    try {
        // Validate existing materialized files before touching disk.
        const pendingMoves: PendingMove[] = [];
        const existingWrites: { id: DocumentId; path: RelativePath }[] = [];

        for (const [id, currentDoc] of Object.entries(current.docs)) {
            const from =
                currentDoc.observedHash !== undefined
                    ? currentDoc.path
                    : undefined;
            const to = result.docs[id]?.path;

            if (from === undefined) {
                continue;
            }

            const needsMove = to !== undefined && from !== to;
            const download = needsDownload(id, true);

            if (!needsMove && !download) {
                continue;
            }

            const info = await fs.stat(from);
            if (info?.kind !== FileKind.File) {
                throw new LocalChangesDuringReconciliation(from);
            }

            if (store.isProtected(from, info.size)) {
                if (download) {
                    throw new LocalChangesDuringReconciliation(from);
                }

                result.docs[id] = structuredClone(currentDoc);
                continue;
            }

            if (download) {
                existingWrites.push({ id, path: from });
            }

            if (needsMove) {
                pendingMoves.push({ id, from, to });
            }
        }

        // Phase 1: Load and update one existing file at its current path.
        for (const { id, path } of existingWrites) {
            await applyContent(id, path, true);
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
                throw new LocalChangesDuringReconciliation(from);
            }

            if (store.isProtected(from, info.size)) {
                result.docs[id] = structuredClone(currentDoc);
                continue;
            }

            await journal.begin(id, { kind: "delete" });

            if (fs.streams) {
                await fs.streams.delete(from, currentDoc.observedHash);
            } else {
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
            }

            changedDisk = true;
            await journal.finish(id, undefined);
            await removeEmptyParents(fs, from);
        }

        // Phase 3: Execute cycle-safe renames.
        for (const { move, park } of planMoves(
            pendingMoves,
            (item) => item.from,
            true
        )) {
            const destination = park
                ? await allocateFreePath(
                      fs,
                      result,
                      move.id,
                      posix.basename(move.from),
                      true
                  )
                : await resolveDestination(fs, result, move.id, move.to);

            const ticket = crypto.randomUUID();
            const recoverable =
                !fs.renameIfUnchanged && fs.recoverableRename !== undefined;
            const doc = store.state.docs[move.id];

            if (doc?.observedHash === undefined) {
                throw new LocalChangesDuringReconciliation(move.from);
            }

            await createParentDirectory(fs, destination);

            await journal.begin(move.id, {
                kind: "move",
                requestId: ticket,
                from: move.from,
                path: destination,
                recoverable,
                expectedHash: doc.observedHash
            });

            if (fs.renameIfUnchanged) {
                await fs.renameIfUnchanged(move.from, destination, {
                    ...(doc.localId !== undefined && { localId: doc.localId }),
                    ...(doc.fingerprint !== undefined && {
                        fingerprint: doc.fingerprint
                    })
                });
            } else if (fs.recoverableRename) {
                if (
                    !(await fs.recoverableRename(
                        move.from,
                        destination,
                        ticket,
                        false
                    ))
                ) {
                    throw new LocalChangesDuringReconciliation(move.from);
                }
            } else {
                await fs.rename(move.from, destination);
            }

            changedDisk = true;
            const progress = { ...doc, path: destination };
            delete progress.fingerprint;

            await journal.finish(move.id, progress);

            if (recoverable) {
                await fs.finishRename?.(destination, ticket);
            }

            await removeEmptyParents(fs, move.from);
            move.from = destination;

            const target = result.docs[move.id];
            if (!park && target) {
                target.path = destination;
                delete target.fingerprint;
            }
        }

        // Phase 4: Download and create new files one at a time.
        for (const [id, doc] of Object.entries(result.docs)) {
            const before = current.docs[id];

            if (
                before?.observedHash !== undefined &&
                before.path !== undefined
            ) {
                continue;
            }

            if (doc.path !== undefined && needsDownload(id, false)) {
                await applyContent(id, doc.path, false);
            }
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
    if ("publish" in replacement) {
        return replacement.publish(path, expected?.hash);
    }

    const before = expected?.content;

    if (mergeableText === true && before && fs.atomicUpdateText) {
        const original = decodeText(before);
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
        await fs.writeIfUnchanged(path, before, {
            content: replacement.content
        });

        return;
    }

    const current = await fs.read(path);

    if (
        current?.content.length !== before?.length ||
        (current &&
            before &&
            current.content.some((byte, i) => byte !== before[i]))
    ) {
        throw new LocalChangesDuringReconciliation(path);
    }

    await fs.write(path, { content: replacement.content });
}
