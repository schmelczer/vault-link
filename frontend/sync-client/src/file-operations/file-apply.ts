import { MERGE_LIMIT } from "../consts";
import { documentEntries, type DocumentId, type RelativePath } from "../domain";
import type { SyncError } from "../errors/errors";
import type { SyncJournal } from "../persistence/journal";
import {
    documentIds,
    sharedContentHash,
    withFile,
    type SyncSnapshot
} from "../persistence/state";
import {
    prepareDownload,
    type DownloadContext,
    type DownloadTarget,
    type PlannedContentWrite
} from "../sync-operations/content";
import { chooseContent } from "../sync-operations/document-policy";
import {
    reconcileManifest,
    recordManifest,
    type FileManifestEntries,
    type Manifest
} from "../sync-operations/manifest";
import { describeWrite, type SyncDetails } from "../tracing/sync-history";
import type { HashedSnapshot } from "../utils/content-utils";
import { applyPathChanges } from "./apply-paths";
import { resolveIncoming } from "./file-paths";
import { publishContent } from "./publication";
import { deferStorageError } from "./storage-errors";

interface FileChanges {
    changes: Map<DocumentId, SyncDetails>;
    deferred: Map<DocumentId, RelativePath>;
    failure?: SyncError;
    movedDirectories: Map<RelativePath, RelativePath>;
}

export interface FileBatch {
    context: DownloadContext;
    journal: SyncJournal;
    paths: FileManifestEntries;
    files: FileChanges;
}

export async function applyFilePlan(
    context: DownloadContext,
    journal: SyncJournal,
    manifest: Manifest,
    changes = new Map<DocumentId, SyncDetails>()
): Promise<FileChanges> {
    context.signal.throwIfAborted();

    const paths = await reconcileManifest(journal.state, manifest);
    const files: FileChanges = {
        changes,
        deferred: new Map(),
        movedDirectories: new Map()
    };
    const batch = { context, journal, paths, files };

    if (manifest.stateTag !== journal.state.stateTag) {
        journal.setPendingStateTag(manifest.stateTag);
    }

    const { updates, transfers } = planDownloads(
        journal.state,
        manifest,
        paths
    );
    context.transfers.plan(transfers);

    // Merge at the old paths. A conflict adds a document and needs a new name.
    const conflicts = await updateExisting(batch, updates);
    context.signal.throwIfAborted();

    if (conflicts.size) {
        for (const id of conflicts.keys()) {
            journal.fork(id);
        }

        await journal.commit();
        batch.paths = await reconcileManifest(journal.state, manifest);
    }

    // Free names before creating any files, including conflict copies.
    const applied = await applyPathChanges(batch, manifest);
    await createMissing(batch, applied, conflicts);

    context.signal.throwIfAborted();
    recordManifest(
        journal,
        applied,
        batch.paths,
        files.deferred,
        files.movedDirectories
    );
    await journal.commit();

    return files;
}

function planDownloads(
    state: SyncSnapshot,
    { remoteDocs, blockedIds, stateTag }: Manifest,
    paths: Readonly<FileManifestEntries>
): { updates: DownloadTarget[]; transfers: number } {
    const updates: DownloadTarget[] = [];
    let transfers = 0;

    // Resolve name collisions by ID, but apply edits in local scan order.
    for (const id of documentIds(state, remoteDocs)) {
        const path = paths[id];
        const remote = remoteDocs[id];
        if (path === undefined || !remote || blockedIds.has(id)) {
            continue;
        }

        const doc = state.docs[id];
        if (doc?.observedHash === undefined) {
            transfers++;
            continue;
        }

        if (doc.baseContent?.version === remote.contentVersion) {
            continue;
        }

        updates.push({ id, path, remote, stateTag });

        const shared = sharedContentHash(doc);
        if (
            chooseContent(doc.observedHash, remote.contentHash, shared) !==
            "keep"
        ) {
            transfers++;
        }
    }

    return { updates, transfers };
}

async function updateExisting(
    batch: FileBatch,
    updates: DownloadTarget[]
): Promise<Map<DocumentId, HashedSnapshot | undefined>> {
    const conflicts = new Map<DocumentId, HashedSnapshot | undefined>();
    let remaining = MERGE_LIMIT;

    for (const target of updates) {
        batch.context.signal.throwIfAborted();

        const conflict = await applyContent(batch, target);
        if (!conflict) {
            continue;
        }

        // Keep failed text merges under one cache budget across the vault.
        const { cached } = conflict;
        if (cached && cached.content.length <= remaining) {
            conflicts.set(target.id, cached);
            remaining -= cached.content.length;
        } else {
            conflicts.set(target.id, undefined);
        }
    }

    return conflicts;
}

async function createMissing(
    batch: FileBatch,
    { remoteDocs, blockedIds, stateTag }: Manifest,
    conflicts: ReadonlyMap<DocumentId, HashedSnapshot | undefined>
): Promise<void> {
    for (const [id, path] of documentEntries(batch.paths)) {
        batch.context.signal.throwIfAborted();

        const remote = remoteDocs[id];
        if (
            !remote ||
            blockedIds.has(id) ||
            batch.journal.state.docs[id]?.observedHash !== undefined
        ) {
            continue;
        }

        await applyContent(
            batch,
            { id, path, remote, stateTag },
            conflicts.get(id)
        );
    }
}

async function applyContent(
    batch: FileBatch,
    target: DownloadTarget,
    cached?: HashedSnapshot
): Promise<Extract<PlannedContentWrite, { kind: "preserve" }> | undefined> {
    const { context, journal, paths, files } = batch;
    const { fs, signal } = context;
    const { id, path } = target;
    const before = journal.state.docs[id] ?? {};
    const current = before.observedHash === undefined ? undefined : before;

    const defer = (error: unknown): void => {
        deferStorageError(files, error, current?.path ?? path);
        files.deferred.set(id, path);
    };

    const download = await prepareDownload(
        context,
        target,
        current,
        cached
    ).catch(defer);
    if (!download) {
        return undefined;
    }

    const { write, content } = download;

    try {
        signal.throwIfAborted();

        if (!write) {
            const file = journal.requireFile(id);
            await journal.finishFile(id, withFile(before, file, content));
            return undefined;
        }

        if (write.kind === "preserve") {
            return write;
        }

        const destination = current
            ? { path: current.path }
            : await resolveIncoming(
                  fs,
                  paths,
                  id,
                  path,
                  files.movedDirectories,
                  signal
              ).catch(defer);

        if (!destination) {
            return undefined;
        }

        signal.throwIfAborted();
        const published = await publishContent(
            batch,
            id,
            destination,
            write,
            content
        );

        if (published) {
            files.changes.set(
                id,
                describeWrite(current?.path, destination.path)
            );
        } else {
            files.deferred.set(id, destination.path);
        }
    } finally {
        if (write?.kind === "replace" && "dispose" in write.replacement) {
            write.replacement.dispose();
        }
    }

    return undefined;
}
