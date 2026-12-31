import {
    type DocumentId,
    type ContentHash,
    type VaultUpdateId,
    type RelativePath,
    documentKeys,
    documentEntries,
    parseRelativePath
} from "../domain";
import { posix } from "path";
import { reconcile } from "reconcile-text";
import { isPortableSegment, PathIndex } from "../utils/portable-path";
import { MERGE_LIMIT } from "../consts";
import {
    reconcileManifest,
    recordManifest,
    type FileManifestEntries,
    type Manifest
} from "../sync-operations/manifest";
import type { SyncJournal } from "../persistence/journal";
import { moveFile } from "./rename";
import { archiveFile } from "./recovery-bin";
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
    type DownloadedContent
} from "../persistence/state";
import { decodeText, type HashedSnapshot } from "../utils/content-utils";
import {
    asSyncError,
    isStoragePermissionError,
    SyncError,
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
    resolveIncoming,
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
    failure?: SyncError;
    movedDirectories: Map<RelativePath, RelativePath>;
}

// Update existing files before moving them. Create missing files only once
// deletes and renames have freed their destinations.
export async function applyFilePlan(
    context: DownloadContext,
    journal: SyncJournal,
    manifest: Manifest,
    changes = new Map<DocumentId, SyncDetails>()
): Promise<FileChanges> {
    context.signal?.throwIfAborted();

    const { remoteDocs, stateTag } = manifest;
    let paths = reconcileManifest(journal.state, manifest);

    if (stateTag !== journal.state.stateTag) {
        journal.setPendingStateTag(stateTag);
    }

    if (context.transfers) {
        let downloads = 0;

        for (const id of documentKeys(paths)) {
            const doc = journal.state.docs[id];
            const remote = remoteDocs[id];

            if (
                remote &&
                !manifest.excluded.has(id) &&
                (doc?.observedHash === undefined ||
                    doc.baseContent?.version !== remote.contentVersion)
            ) {
                downloads++;
            }
        }

        context.transfers.plan(downloads);
    }

    const deferred = new Map<DocumentId, RelativePath>();
    const files: FileChanges = {
        changes,
        deferred,
        movedDirectories: new Map()
    };
    const preserved = await updateExistingFiles(
        context,
        journal,
        manifest,
        paths,
        files
    );

    context.signal?.throwIfAborted();

    // Fork unsent branches together before assigning any final destinations.
    if (preserved.size) {
        for (const id of preserved.keys()) {
            journal.fork(id);
        }

        await journal.commit();
        paths = reconcileManifest(journal.state, manifest);
    }

    const blocked = await applyPathChanges(
        context,
        journal,
        paths,
        manifest,
        files
    );

    for (const [id, path] of documentEntries(paths)) {
        context.signal?.throwIfAborted();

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
            files,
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

        if (result.kind === "written") {
            changes.set(id, describeWrite(undefined, result.path));
        } else {
            deferred.set(id, result.path);
        }
    }

    context.signal?.throwIfAborted();

    // Retry blocked paths from their original names, never an ignored alias.
    for (const [id, path] of blocked) {
        deferred.set(id, path);
    }

    const excluded = blocked.size
        ? new Set([...manifest.excluded, ...blocked.keys()])
        : manifest.excluded;
    recordManifest(
        journal,
        { ...manifest, excluded },
        paths,
        deferred,
        files.movedDirectories
    );
    await journal.commit();

    return files;
}

async function updateExistingFiles(
    context: DownloadContext,
    journal: SyncJournal,
    { remoteDocs, excluded, stateTag }: Manifest,
    paths: Readonly<FileManifestEntries>,
    files: FileChanges
): Promise<Map<DocumentId, HashedSnapshot | undefined>> {
    const { changes, deferred } = files;
    const preserved = new Map<DocumentId, HashedSnapshot | undefined>();
    let remaining = MERGE_LIMIT;

    for (const [id, doc] of documentEntries(journal.state.docs)) {
        context.signal?.throwIfAborted();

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

        const result = await applyContent(
            context,
            journal,
            paths,
            { id, path, remote, stateTag },
            files
        );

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

    return preserved;
}

async function applyContent(
    context: DownloadContext,
    journal: SyncJournal,
    paths: Readonly<FileManifestEntries>,
    target: DownloadTarget,
    files: FileChanges,
    cached?: HashedSnapshot
): Promise<ContentResult> {
    const { fs } = context;
    const { id, path: wanted } = target;
    const before = journal.state.docs[id] ?? {};
    const current = before.observedHash === undefined ? undefined : before;

    if (!current && journal.files.isIgnored(wanted)) {
        return { kind: "ignored" };
    }

    // Only content I/O can be deferred. A failed metadata commit must stop the pass.
    const defer = (error: unknown): void => {
        deferStorageError(files, error, current?.path ?? wanted);
    };

    const download = await prepareDownload(
        context,
        target,
        current,
        journal.files,
        cached
    ).catch(defer);

    try {
        if (!download) {
            return { kind: "deferred", path: wanted };
        }

        const destination = current
            ? { path: current.path }
            : await resolveIncoming(
                  fs,
                  paths,
                  id,
                  wanted,
                  files.movedDirectories,
                  context.signal
              ).catch(defer);

        if (!destination) {
            return { kind: "deferred", path: wanted };
        }

        // Once beginFile records a mutation, finish it before honoring a pause.
        context.signal?.throwIfAborted();

        const { path } = destination;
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

        if (write.expected) {
            if (
                !(await protectFile(
                    fs,
                    files,
                    id,
                    path,
                    "replace",
                    write.expected.hash,
                    before.baseVersion
                ))
            ) {
                return { kind: "deferred", path };
            }

            context.signal?.throwIfAborted();
        }

        // Keep the staged source alive until publication and its receipt
        // have both finished, including recovery after a failed write.
        return await publishContent(
            fs,
            journal,
            id,
            destination,
            write,
            content,
            files
        );
    } finally {
        if (download && "dispose" in download.source) {
            download.source.dispose();
        }
    }
}

// A failed archive blocks only this file and moves waiting for its path.
// Keep all journal writes outside this catch so metadata failures stop the pass.
async function protectFile(
    fs: FileSystemOperations,
    files: FileChanges,
    id: DocumentId,
    path: RelativePath,
    reason: "replace" | "delete",
    digest: ContentHash,
    baseVersion?: VaultUpdateId
): Promise<boolean> {
    try {
        if (reason === "replace") {
            await fs.checkWritable?.(path);
        }

        await archiveFile(
            fs,
            path,
            reason,
            digest,
            id + ":" + (baseVersion ?? 0)
        );
        return true;
    } catch (error) {
        if (SyncError.isLocalChange(error)) {
            throw error;
        }

        const failure = asSyncError(error);
        if (failure.failure.kind === "storage") {
            deferStorageError(files, error, path);
        } else {
            files.failure ??= failure;
        }

        return false;
    }
}

function deferStorageError(
    files: FileChanges,
    error: unknown,
    path: RelativePath
): void {
    if (isStoragePermissionError(error)) {
        files.failure ??= new SyncError(
            `Cannot modify “${path}”. Check file and folder permissions.`,
            {
                kind: "storage",
                action: "checkPermissions",
                retry: "automatic",
                path
            },
            { cause: error }
        );
        return;
    }

    rethrowUnlessStorageFull(error);
}

async function publishContent(
    fs: FileSystemOperations,
    journal: SyncJournal,
    id: DocumentId,
    destination: Destination,
    write: Exclude<PlannedContentWrite, { kind: "preserve" }>,
    content: DownloadedContent,
    files: FileChanges
): Promise<ContentResult> {
    const { path } = destination;
    const before = journal.state.docs[id] ?? {};
    const current = before.observedHash === undefined ? undefined : before;

    const operation = { kind: "write" as const, path, ...content };
    await journal.beginFile(id, operation);

    let attempted = false;
    let committed: FileStat | "edited" | undefined = undefined;

    try {
        if (!current) {
            await createParentDirectory(fs, path);
        }

        attempted = true;
        committed = await writePlannedContent(
            fs,
            destination,
            write,
            async (publicationId, outcome) => {
                // A metadata failure must abort the pass, even if its
                // cause was a quota error like a deferrable file write.
                await journal
                    .recordPublication(id, publicationId, outcome)
                    .catch((cause: unknown) => {
                        throw new Error(
                            `Could not record the write to “${path}”`,
                            { cause }
                        );
                    });
            }
        );
    } catch (error) {
        const receipt = journal.state.inFlight?.[id];
        if (!receipt) {
            // A verified copy is already committed. A subsequent save
            // must be reconciled against that base on the next pass.
            deferStorageError(files, error, path);
            return { kind: "deferred", path };
        }

        const staged =
            receipt.kind === "write" && receipt.publicationId !== undefined;

        if (current && SyncError.isLocalChange(error) && !staged) {
            // A failed comparison did not publish anything. The next
            // scan can merge the competing edit against the old base.
            await journal.finishFile(id, current);
            throw error;
        }

        // The file can already be visible when a directory flush runs out
        // of space. Let the next scan verify the persisted write receipt.
        deferStorageError(files, error, path);
        if (
            !attempted ||
            (!staged &&
                current?.fingerprint !== undefined &&
                (await fs.stat(path))?.fingerprint === current.fingerprint)
        ) {
            await journal.finishFile(id, journal.state.docs[id]);
        }

        return { kind: "deferred", path };
    }

    const receipt = journal.state.inFlight?.[id];
    if (!receipt) {
        return { kind: "written", path };
    }

    const info = committed === "edited" ? undefined : committed;
    const file = observedFile(path, content.resultHash, info ?? {});
    if (receipt.kind === "write" && receipt.publicationId !== undefined) {
        file.publicationId = receipt.publicationId;
    }

    // A later stat can supply a new file's stable ID. Its fingerprint
    // might already describe another edit.
    if (!current && file.localId === undefined) {
        const created = await fs.stat(path);
        if (created?.localId !== undefined) {
            file.localId = created.localId;
        }
    }

    await journal.finishFile(id, withFile(before, file, content));
    if (committed === "edited") {
        throw SyncError.localChange(path);
    }

    return { kind: "written", path };
}

async function applyPathChanges(
    context: DownloadContext,
    journal: SyncJournal,
    paths: FileManifestEntries,
    { remoteDocs, excluded }: Manifest,
    files: FileChanges
): Promise<Map<DocumentId, RelativePath>> {
    const { fs, signal } = context;
    const pendingMoves: PendingMove[] = [];
    const blocked = new Map<DocumentId, RelativePath>();
    const retained = new PathIndex();

    for (const [id, doc] of documentEntries(journal.state.docs)) {
        signal?.throwIfAborted();

        const to = paths[id];

        if (
            doc.observedHash === undefined ||
            doc.path === to ||
            excluded.has(id)
        ) {
            continue;
        }

        if (files.deferred.has(id)) {
            retained.reserve(doc.path);
            blocked.set(id, doc.path);
            continue;
        }

        const info = await fs.stat(doc.path);
        signal?.throwIfAborted();

        if (
            info?.kind !== FileKind.File ||
            journal.files.isProtected(doc.path, info.size)
        ) {
            throw SyncError.localChange(doc.path);
        }

        if (to !== undefined) {
            pendingMoves.push({ id, from: doc.path, to });
            continue;
        }

        if (
            !(await protectFile(
                fs,
                files,
                id,
                doc.path,
                "delete",
                doc.observedHash,
                doc.baseVersion
            ))
        ) {
            retained.reserve(doc.path);
            blocked.set(id, doc.path);
            continue;
        }

        signal?.throwIfAborted();
        await journal.beginFile(id, { kind: "delete" });

        try {
            await deleteFile(fs, doc.path, doc.observedHash);
            await removeEmptyParents(fs, doc.path);
        } catch (error) {
            deferStorageError(files, error, doc.path);
            retained.reserve(doc.path);
            blocked.set(id, doc.path);
            continue;
        }

        await journal.finishFile(id, undefined);

        files.changes.set(id, {
            type: SyncType.DELETE,
            relativePath: doc.path
        });
    }

    if (!pendingMoves.length && !blocked.size) {
        return blocked;
    }

    // Include creations in the dependency graph. A failed rename can leave
    // a file at a path needed by a later download.
    for (const [id, to] of documentEntries(paths)) {
        if (
            !excluded.has(id) &&
            journal.state.docs[id]?.observedHash === undefined
        ) {
            pendingMoves.push({ id, from: undefined, to });
        }
    }

    const plan = planMoves(pendingMoves, true);

    for (const move of pendingMoves) {
        if (retained.conflicts(move.to)) {
            plan.block(move);
        }
    }

    await applyMoves(context, journal, paths, remoteDocs, files, plan);

    for (const { id, to } of plan.blocked) {
        blocked.set(id, to);
    }

    return blocked;
}

async function applyMoves(
    { fs, signal }: DownloadContext,
    journal: SyncJournal,
    paths: FileManifestEntries,
    remoteDocs: Manifest["remoteDocs"],
    files: FileChanges,
    plan: ReturnType<typeof planMoves<PendingMove>>
): Promise<void> {
    for (const { move, park } of plan.steps) {
        signal?.throwIfAborted();

        const { id, from, to } = move;
        if (from === undefined || plan.blocked.has(move)) {
            continue;
        }

        const remote = remoteDocs[id];
        const incoming = !park && remote?.path === to;
        const destination = incoming
            ? await resolveIncoming(
                  fs,
                  paths,
                  id,
                  to,
                  files.movedDirectories,
                  signal
              ).catch(rethrowUnlessStorageFull)
            : await resolveDestination(
                  fs,
                  paths,
                  id,
                  park ? parseRelativePath(posix.basename(from)) : to,
                  park ? journal.files : undefined
              );

        if (!destination) {
            plan.block(move);
            continue;
        }

        // A local conflict copy can stay ignored. A remote rename must
        // remain visible to future scans.
        if (
            !park &&
            ((remote && remote.path !== journal.state.docs[id]?.basePath) ||
                (!remote && !from.split("/").every(isPortableSegment))) &&
            journal.files.isIgnored(destination.path)
        ) {
            files.ignoredConflict ??= remote?.path ?? from;
            plan.block(move);
            continue;
        }

        signal?.throwIfAborted();

        const remotePath =
            !park && remote?.path === destination.path
                ? remote.path
                : undefined;
        if (!(await moveFile(fs, journal, id, destination, remotePath))) {
            plan.block(move);
            continue;
        }

        if (!park) {
            paths[id] = destination.path;
            files.changes.set(id, describeWrite(from, destination.path));
        }
    }
}

async function writePlannedContent(
    fs: FileSystemOperations,
    { path, folders }: Destination,
    write: Exclude<PlannedContentWrite, { kind: "preserve" }>,
    recordPublication: RecordPublication
): Promise<FileStat | "edited" | undefined> {
    const { kind, expected, replacement } = write;

    if (kind === "text" && fs.atomicUpdateText) {
        const original = decodeText(expected.content);
        const updated = decodeText(replacement.content);

        const saved = await fs.atomicUpdateText(
            path,
            (live) => {
                if (live.text !== original) {
                    throw SyncError.localChange(path);
                }

                const cursors =
                    live.cursors.length === 0
                        ? []
                        : reconcile(live.text, live, updated).cursors;

                return { text: updated, cursors };
            },
            recordPublication
        );

        if (saved !== updated) {
            // The editor committed our update and another edit together.
            // Record the peer base before scheduling a fresh read.
            return "edited";
        }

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
