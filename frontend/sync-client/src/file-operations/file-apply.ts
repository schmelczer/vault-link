import { MERGE_LIMIT } from "../consts";
import type { DocumentId, RelativePath } from "../domain";
import type { SyncJournal } from "../persistence/journal";
import { ABSENT, withFile } from "../persistence/state";
import {
    prepareDownload,
    type DownloadContext,
    type DownloadTarget,
    type PlannedContentWrite
} from "../sync-operations/content";
import { planFiles } from "../sync-operations/file-plan";
import {
    recordManifest,
    type FileManifestEntries,
    type Manifest
} from "../sync-operations/manifest";
import { describeWrite, type SyncDetails } from "../tracing/sync-history";
import type { HashedSnapshot } from "../utils/content-utils";
import { applyPathChanges } from "./apply-paths";
import { resolveIncoming } from "./file-paths";
import { publishContent } from "./publication";

interface FileChanges {
    changes: Map<DocumentId, SyncDetails>;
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

    context.deferred.protect(manifest.blockedIds, manifest.blockedDownload);
    let plan = await planFiles(journal.state, manifest);
    const files: FileChanges = {
        changes,
        movedDirectories: new Map()
    };
    const batch = { context, journal, paths: plan.paths, files };

    if (manifest.stateTag !== journal.state.stateTag) {
        journal.setPendingStateTag(manifest.stateTag);
    }

    context.transfers.plan(plan.transfers);

    const conflicts = await updateExisting(batch, plan.updates);
    context.signal.throwIfAborted();

    // A surviving edit of a deleted ID and an unmergeable conflict both
    // need a new identity. Allocate their names together.
    if (plan.forks.size || conflicts.size) {
        for (const id of [...plan.forks, ...conflicts.keys()]) {
            journal.fork(id);
        }

        await journal.commit();
        plan = await planFiles(journal.state, manifest);
        batch.paths = plan.paths;
    }

    // Free names before creating any files, including conflict copies.
    const applied = await applyPathChanges(batch, plan, manifest);
    for (const target of plan.creates) {
        context.signal.throwIfAborted();

        if (!applied.blockedIds.has(target.id)) {
            await applyContent(batch, target, conflicts.get(target.id));
        }
    }

    context.signal.throwIfAborted();
    recordManifest(
        journal,
        applied,
        batch.paths,
        context.deferred.reasons,
        files.movedDirectories
    );
    await journal.commit();

    return files;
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

async function applyContent(
    batch: FileBatch,
    target: DownloadTarget,
    cached?: HashedSnapshot
): Promise<Extract<PlannedContentWrite, { kind: "preserve" }> | undefined> {
    const { context, journal, paths, files } = batch;
    const { fs, signal } = context;
    const { id, path } = target;
    const before = journal.state.docs[id] ?? ABSENT;
    const current = before.kind !== "present" ? undefined : before;

    const defer = (error: unknown): void => {
        context.deferred.storage(id, current?.path ?? path, error);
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
        }
    } finally {
        if (write?.kind === "replace" && "dispose" in write.replacement) {
            write.replacement.dispose();
        }
    }

    return undefined;
}
