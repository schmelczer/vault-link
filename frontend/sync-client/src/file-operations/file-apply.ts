import { posix } from "path";
import { reconcile } from "reconcile-text";
import { MERGE_LIMIT } from "../consts";
import { reconcileManifest, recordManifest } from "../sync-operations/manifest";
import { moveFile } from "./rename";
import { deleteFile } from "./streams";
import { FileKind, type FileSystemOperations } from "./filesystem-operations";
import type { DocState, DocumentId, RelativePath } from "../persistence/state";
import { decodeText, type HashedSnapshot } from "../utils/content-utils";
import { LocalChangesDuringReconciliation } from "../errors/errors";
import { planMoves } from "../sync-operations/moves";
import {
    prepareDownload,
    type FilePlan,
    type PlannedContentWrite
} from "../sync-operations/content";
import {
    describeWrite,
    SyncType,
    type SyncDetails
} from "../tracing/sync-history";
import { FileJournal } from "./file-journal";
import {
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
 */
export async function applyFilePlan(plan: FilePlan): Promise<{
    changes: ReadonlyMap<DocumentId, SyncDetails>;
    deferred: ReadonlyMap<DocumentId, RelativePath>;
}> {
    const { fs, store, remoteDocs, excluded, ignoredFiles } = plan;
    const journal = new FileJournal(store, plan.stateTag);
    const changes = new Map<DocumentId, SyncDetails>();
    const deferred = new Map<DocumentId, RelativePath>();
    const preserved = new Map<
        DocumentId,
        { path: RelativePath; hash: string; cached?: HashedSnapshot }
    >();
    let remaining = MERGE_LIMIT;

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
        path: RelativePath
    ): Promise<void> {
        const before = store.state.docs[id];
        const currentPath =
            before?.observedHash === undefined ? undefined : before.path;

        const download = await contentIO(id, path, async () =>
            prepareDownload(plan, id, currentPath, preserved.get(id)?.cached)
        );

        if (!download) {
            return;
        }

        const { write, baseContent, baseVersion, observedHash } = download;

        const doc: DocState = {
            ...before,
            path,
            baseContent,
            baseVersion,
            observedHash
        };
        delete doc.discardedBranchHash;

        if (!write) {
            await journal.finish(id, doc);
            return;
        }

        try {
            if (write.kind === "preserve") {
                // Keep small conflicts in a single bounded budget. Stream larger
                // versions again after moving the local files out of the way.
                const { replacement } = write;
                const branch = { path, hash: write.expected.hash };

                if (
                    replacement.content &&
                    replacement.content.length <= remaining
                ) {
                    remaining -= replacement.content.length;
                    preserved.set(id, { ...branch, cached: replacement });
                } else {
                    preserved.set(id, branch);
                }

                return;
            }

            const destination =
                currentPath ??
                (await resolveDestination(fs, plan.paths, id, path));

            await journal.begin(id, {
                kind: "write",
                path: destination,
                ...(currentPath === undefined && {
                    basePath: download.basePath
                }),
                resultHash: observedHash,
                base: baseContent,
                baseVersion
            });

            if (currentPath === undefined) {
                await createParentDirectory(fs, destination);
            }

            await contentIO(id, destination, async () =>
                writePlannedContent(fs, destination, write)
            );

            if (deferred.has(id)) {
                await journal.finish(id, store.state.docs[id]);
                return;
            }

            changes.set(id, describeWrite(currentPath, destination));
            delete doc.fingerprint;

            if (currentPath === undefined) {
                plan.paths[id] = destination;
                doc.path = destination;
                doc.basePath = download.basePath;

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

        await journal.finish(id, doc);
    }

    for (const [id, doc] of Object.entries(store.state.docs)) {
        const remote = remoteDocs[id];

        if (
            doc.observedHash !== undefined &&
            plan.paths[id] !== undefined &&
            remote &&
            doc.baseContent?.version !== remote.contentVersion &&
            !excluded.has(id)
        ) {
            await applyContent(id, doc.path);
        }
    }

    // Preserve all unsent branches together, then allocate their paths once.
    if (preserved.size) {
        for (const [id, { path, hash }] of preserved) {
            journal.changes.fork(id, path, hash);
        }

        await journal.commit();
        plan.paths = reconcileManifest(
            store.state,
            remoteDocs,
            excluded,
            ignoredFiles
        );
    }

    await applyPathChanges(plan, journal, changes);

    for (const [id, path] of Object.entries(plan.paths)) {
        if (
            store.state.docs[id]?.observedHash === undefined &&
            remoteDocs[id] &&
            !excluded.has(id)
        ) {
            await applyContent(id, path);
        }
    }

    recordManifest(journal.changes, plan);
    await store.commitSync(journal.changes);

    return { changes, deferred };
}

async function applyPathChanges(
    plan: FilePlan,
    journal: FileJournal,
    changes: Map<DocumentId, SyncDetails>
): Promise<void> {
    const { fs, store, paths, excluded } = plan;
    const pendingMoves: PendingMove[] = [];
    const current = store.state;

    for (const [id, doc] of Object.entries(current.docs)) {
        const to = paths[id];

        if (
            doc.observedHash === undefined ||
            doc.path === to ||
            excluded.has(id)
        ) {
            continue;
        }

        const info = await fs.stat(doc.path);
        if (
            info?.kind !== FileKind.File ||
            store.files.isProtected(doc.path, info.size)
        ) {
            throw new LocalChangesDuringReconciliation(doc.path);
        }

        if (to !== undefined) {
            pendingMoves.push({ id, from: doc.path, to });
            continue;
        }

        await journal.begin(id, { kind: "delete" });
        await deleteFile(fs, doc.path, doc.observedHash);

        changes.set(id, { type: SyncType.DELETE, relativePath: doc.path });
        await journal.finish(id, undefined);
        await removeEmptyParents(fs, doc.path);
    }

    for (const { move, park } of planMoves(
        pendingMoves,
        (item) => item.from,
        true
    )) {
        const { id, from, to } = move;
        const destination = await resolveDestination(
            fs,
            paths,
            id,
            park ? posix.basename(from) : to,
            park
        );

        await createParentDirectory(fs, destination);
        await moveFile(fs, journal, id, from, destination);
        await removeEmptyParents(fs, from);

        changes.set(id, describeWrite(current.docs[id]?.path, destination));
        move.from = destination;
        if (!park) {
            paths[id] = destination;
        }
    }
}

async function writePlannedContent(
    fs: FileSystemOperations,
    path: RelativePath,
    write: Exclude<PlannedContentWrite, { kind: "preserve" }>
): Promise<void> {
    const { kind, expected, replacement } = write;

    if (kind === "text" && fs.atomicUpdateText) {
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

    if ("publish" in replacement) {
        return replacement.publish(path, expected?.hash);
    }

    await fs.writeIfUnchanged(path, expected?.content, {
        content: replacement.content
    });
}
