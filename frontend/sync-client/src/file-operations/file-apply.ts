import { posix } from "path";
import { reconcile } from "reconcile-text";
import { MERGE_LIMIT } from "../consts";
import {
    reconcileManifest,
    recordManifest,
    type FileManifestEntries,
    type Manifest
} from "../sync-operations/manifest";
import type { SyncJournal } from "../persistence/journal";
import { moveFile } from "./rename";
import { deleteFile } from "./streams";
import {
    FileKind,
    type FileStat,
    type RecordPublication,
    type FileSystemOperations
} from "./filesystem-operations";
import {
    observedFile,
    withFile,
    type DocumentId,
    type RelativePath
} from "../persistence/state";
import { decodeText, type HashedSnapshot } from "../utils/content-utils";
import {
    LocalChangesDuringReconciliation,
    rethrowUnlessStorageFull
} from "../errors/errors";
import { planMoves } from "../sync-operations/moves";
import {
    prepareDownload,
    type DownloadContext,
    type DownloadTarget,
    type PlannedContentWrite
} from "../sync-operations/content";
import {
    describeWrite,
    SyncType,
    type SyncDetails
} from "../tracing/sync-history";
import {
    createParentDirectory,
    removeEmptyParents,
    resolveDestination,
    type Destination
} from "./file-paths";

interface PendingMove {
    id: DocumentId;
    from: RelativePath | undefined;
    to: RelativePath;
}

type ContentResult =
    | { kind: "unchanged" }
    | { kind: "ignored" }
    | { kind: "written"; path: RelativePath }
    | { kind: "deferred"; path: RelativePath }
    | { kind: "preserve"; cached: HashedSnapshot | undefined };

interface FileChanges {
    changes: Map<DocumentId, SyncDetails>;
    deferred: Map<DocumentId, RelativePath>;
    ignoredConflict?: RelativePath;
}

// Update existing files before moving them. Create missing files only once
// deletes and renames have freed their destinations.
export async function applyFilePlan(
    context: DownloadContext,
    journal: SyncJournal,
    manifest: Manifest
): Promise<FileChanges> {
    const { remoteDocs, stateTag } = manifest;
    let paths = reconcileManifest(journal.state, manifest);

    if (stateTag !== journal.state.stateTag) {
        journal.setPendingStateTag(stateTag);
    }

    const { changes, deferred, preserved } = await updateExistingFiles(
        context,
        journal,
        manifest,
        paths
    );

    // Fork unsent branches together before assigning any final destinations.
    if (preserved.size) {
        for (const id of preserved.keys()) {
            journal.fork(id);
        }

        await journal.commit();
        paths = reconcileManifest(journal.state, manifest);
    }

    const files: FileChanges = { changes, deferred };
    const blocked = await applyPathChanges(
        context.fs,
        journal,
        paths,
        manifest,
        files
    );

    for (const [id, path] of Object.entries(paths)) {
        const remote = remoteDocs[id];

        if (
            journal.state.docs[id]?.observedHash !== undefined ||
            !remote ||
            manifest.excluded.has(id) ||
            blocked.has(id)
        ) {
            continue;
        }

        const result = await applyContent(
            context,
            journal,
            paths,
            { id, path, remote, stateTag },
            preserved.get(id)
        );

        if (result.kind === "ignored") {
            files.ignoredConflict ??= remote.path;
            blocked.set(id, remote.path);
            continue;
        }

        if (!("path" in result)) {
            continue;
        }

        // A new local file may have taken the requested path during download.
        // Keep the resolved name even if the write must wait for space.
        paths[id] = result.path;
        if (result.kind === "written") {
            changes.set(id, describeWrite(undefined, result.path));
        } else {
            deferred.set(id, result.path);
        }
    }

    // Retry blocked paths from their original names, never an ignored alias.
    for (const [id, path] of blocked) {
        deferred.set(id, path);
    }

    const excluded = blocked.size
        ? new Set([...manifest.excluded, ...blocked.keys()])
        : manifest.excluded;
    recordManifest(journal, { ...manifest, excluded }, paths, deferred);
    await journal.commit();

    return files;
}

async function updateExistingFiles(
    context: DownloadContext,
    journal: SyncJournal,
    { remoteDocs, excluded, stateTag }: Manifest,
    paths: Readonly<FileManifestEntries>
): Promise<
    FileChanges & { preserved: Map<DocumentId, HashedSnapshot | undefined> }
> {
    const changes = new Map<DocumentId, SyncDetails>();
    const deferred = new Map<DocumentId, RelativePath>();
    const preserved = new Map<DocumentId, HashedSnapshot | undefined>();
    let remaining = MERGE_LIMIT;

    for (const [id, doc] of Object.entries(journal.state.docs)) {
        const remote = remoteDocs[id];
        const path = paths[id];

        if (
            doc.observedHash === undefined ||
            path === undefined ||
            !remote ||
            doc.baseContent?.version === remote.contentVersion ||
            excluded.has(id)
        ) {
            continue;
        }

        const result = await applyContent(context, journal, paths, {
            id,
            path,
            remote,
            stateTag
        });

        if (result.kind === "written") {
            changes.set(id, describeWrite(doc.path, result.path));
        } else if (result.kind === "deferred") {
            deferred.set(id, result.path);
        } else if (result.kind === "preserve") {
            // Keep small conflicts within a single budget. Larger versions
            // can be streamed again once the original files have moved.
            const { cached } = result;
            if (cached && cached.content.length <= remaining) {
                preserved.set(id, cached);
                remaining -= cached.content.length;
            } else {
                preserved.set(id, undefined);
            }
        }
    }

    return { changes, deferred, preserved };
}

async function applyContent(
    context: DownloadContext,
    journal: SyncJournal,
    paths: Readonly<FileManifestEntries>,
    target: DownloadTarget,
    cached?: HashedSnapshot
): Promise<ContentResult> {
    const { fs } = context;
    const { id, path: wanted } = target;
    const before = journal.state.docs[id] ?? {};
    const current = before.observedHash === undefined ? undefined : before;

    // On retries, avoid fetching the same bytes while the path is blocked.
    // Check again after the transfer in case a new local file appeared.
    if (!current && journal.state.remoteDocs[id]) {
        const destination = await resolveDestination(fs, paths, id, wanted);
        if (journal.files.isIgnored(destination.path)) {
            return { kind: "ignored" };
        }
    }

    // Only content I/O can be deferred. A failed metadata commit must stop the pass.
    const download = await prepareDownload(
        context,
        target,
        current,
        journal.files,
        cached
    ).catch(rethrowUnlessStorageFull);

    try {
        const destination = current
            ? { path: current.path }
            : await resolveDestination(fs, paths, id, wanted);
        const { path } = destination;

        if (!current && journal.files.isIgnored(path)) {
            return { kind: "ignored" };
        }

        if (!download) {
            return { kind: "deferred", path };
        }

        const { source, write, content } = download;

        if (!write) {
            const file = journal.requireFile(id);
            await journal.finishFile(id, withFile(before, file, content));
            return { kind: "unchanged" };
        }

        if (write.kind === "preserve") {
            return {
                kind: "preserve",
                cached: source.content ? source : undefined
            };
        }

        const operation = { kind: "write" as const, path, ...content };
        await journal.beginFile(id, operation);

        let committed: FileStat | undefined = undefined;

        try {
            if (!current) {
                await createParentDirectory(fs, path);
            }

            committed = await writePlannedContent(
                fs,
                destination,
                write,
                async (publicationId) => {
                    journal.setOperation(id, { ...operation, publicationId });
                    // A metadata failure must abort the pass, even if its
                    // cause was a quota error like a deferrable file write.
                    await journal.commit().catch((cause: unknown) => {
                        throw new Error(
                            `Could not record the write to “${path}”`,
                            { cause }
                        );
                    });
                }
            );
        } catch (error) {
            if (current && error instanceof LocalChangesDuringReconciliation) {
                // A failed comparison did not publish anything. The next
                // scan can merge the competing edit against the old base.
                await journal.finishFile(id, current);
                throw error;
            }

            rethrowUnlessStorageFull(error);
            await journal.finishFile(id, journal.state.docs[id]);
            return { kind: "deferred", path };
        }

        const file = observedFile(path, content.resultHash, committed ?? {});

        // A later stat can supply a new file's stable ID. Its fingerprint
        // might already describe another edit.
        if (!current && file.localId === undefined) {
            const created = await fs.stat(path);
            if (created?.localId !== undefined) {
                file.localId = created.localId;
            }
        }

        await journal.finishFile(id, withFile(before, file, content));
        return { kind: "written", path };
    } finally {
        if (download && "dispose" in download.source) {
            download.source.dispose();
        }
    }
}

async function applyPathChanges(
    fs: FileSystemOperations,
    journal: SyncJournal,
    paths: FileManifestEntries,
    { remoteDocs, excluded }: Manifest,
    files: FileChanges
): Promise<Map<DocumentId, RelativePath>> {
    const pendingMoves: PendingMove[] = [];

    for (const [id, doc] of Object.entries(journal.state.docs)) {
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
            journal.files.isProtected(doc.path, info.size)
        ) {
            throw new LocalChangesDuringReconciliation(doc.path);
        }

        if (to !== undefined) {
            pendingMoves.push({ id, from: doc.path, to });
            continue;
        }

        await journal.beginFile(id, { kind: "delete" });
        await deleteFile(fs, doc.path, doc.observedHash);
        await removeEmptyParents(fs, doc.path);

        files.changes.set(id, {
            type: SyncType.DELETE,
            relativePath: doc.path
        });
        await journal.finishFile(id, undefined);
    }

    const blocked = new Map<DocumentId, RelativePath>();
    if (!pendingMoves.length) {
        return blocked;
    }

    // Include creations in the dependency graph. A failed rename can leave
    // a file at a path needed by a later download.
    for (const [id, to] of Object.entries(paths)) {
        if (
            !excluded.has(id) &&
            journal.state.docs[id]?.observedHash === undefined
        ) {
            pendingMoves.push({ id, from: undefined, to });
        }
    }

    const plan = planMoves(pendingMoves, true);

    for (const { move, park } of plan.steps) {
        const { id, from, to } = move;
        if (from === undefined || plan.blocked.has(move)) {
            continue;
        }

        const destination = await resolveDestination(
            fs,
            paths,
            id,
            park ? posix.basename(from) : to,
            park ? journal.files : undefined
        );

        // A local conflict copy can stay ignored. A remote rename must
        // remain visible to future scans.
        const remote = remoteDocs[id];
        if (
            !park &&
            remote &&
            remote.path !== journal.state.docs[id]?.basePath &&
            journal.files.isIgnored(destination.path)
        ) {
            files.ignoredConflict ??= remote.path;
            plan.block(move);
            continue;
        }

        if (!(await moveFile(fs, journal, id, destination))) {
            plan.block(move);
            continue;
        }

        if (!park) {
            paths[id] = destination.path;
            files.changes.set(id, describeWrite(from, destination.path));
        }
    }

    for (const { id, to } of plan.blocked) {
        blocked.set(id, to);
    }

    return blocked;
}

async function writePlannedContent(
    fs: FileSystemOperations,
    { path, folders }: Destination,
    write: Exclude<PlannedContentWrite, { kind: "preserve" }>,
    recordPublication: RecordPublication
): Promise<FileStat | undefined> {
    const { kind, expected, replacement } = write;

    if (kind === "text" && fs.atomicUpdateText) {
        const original = decodeText(expected.content);
        const updated = decodeText(replacement.content);

        await fs.atomicUpdateText(
            path,
            (live) => {
                if (live.text !== original) {
                    throw new LocalChangesDuringReconciliation(path);
                }

                const cursors =
                    live.cursors.length === 0
                        ? []
                        : reconcile(live.text, live, updated).cursors;

                return { text: updated, cursors };
            },
            recordPublication
        );

        return undefined;
    }

    if ("publish" in replacement) {
        await replacement.publish(path, expected?.hash, recordPublication);
        return undefined;
    }

    const committed = await fs.writeIfUnchanged(
        path,
        expected?.content,
        { content: replacement.content },
        folders,
        recordPublication
    );

    return committed ?? undefined;
}
