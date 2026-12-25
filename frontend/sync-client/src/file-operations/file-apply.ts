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
    type FileSystemOperations
} from "./filesystem-operations";
import {
    observedFile,
    withFile,
    type DocumentId,
    type RelativePath
} from "../persistence/state";
import { decodeText, type HashedSnapshot } from "../utils/content-utils";
import { LocalChangesDuringReconciliation } from "../errors/errors";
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
    resolveDestination
} from "./file-paths";

interface PendingMove {
    id: DocumentId;
    from: RelativePath;
    to: RelativePath;
}

type ContentResult =
    | { kind: "unchanged" }
    | { kind: "written"; path: RelativePath }
    | { kind: "deferred"; path: RelativePath }
    | { kind: "preserve"; cached: HashedSnapshot | undefined };

interface FileChanges {
    changes: Map<DocumentId, SyncDetails>;
    deferred: Map<DocumentId, RelativePath>;
}

// Update existing files before moving them. Create missing files only once
// deletes and renames have freed their destinations.
export async function applyFilePlan(
    context: DownloadContext,
    journal: SyncJournal,
    manifest: Manifest
): Promise<FileChanges> {
    const { remoteDocs, excluded, stateTag } = manifest;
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

    await applyPathChanges(context.fs, journal, paths, excluded, changes);

    for (const [id, path] of Object.entries(paths)) {
        const remote = remoteDocs[id];

        if (
            journal.state.docs[id]?.observedHash !== undefined ||
            !remote ||
            excluded.has(id)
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

        if (result.kind === "written") {
            paths[id] = result.path;
            changes.set(id, describeWrite(undefined, result.path));
        } else if (result.kind === "deferred") {
            deferred.set(id, result.path);
        }
    }

    recordManifest(journal, manifest, paths, deferred);
    await journal.commit();

    return { changes, deferred };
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
    const { id, path } = target;
    const before = journal.state.docs[id] ?? {};
    const current = before.observedHash === undefined ? undefined : before;

    // Only content I/O can be deferred. A failed metadata commit must stop the pass.
    const download = await prepareDownload(
        context,
        target,
        current,
        journal.files,
        cached
    ).catch(rethrowUnlessQuotaExceeded);

    if (!download) {
        return { kind: "deferred", path: current?.path ?? path };
    }

    const { source, write, content } = download;

    try {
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

        const destination =
            current?.path ?? (await resolveDestination(fs, paths, id, path));
        await journal.beginFile(id, {
            kind: "write",
            path: destination,
            ...content
        });

        if (!current) {
            await createParentDirectory(fs, destination);
        }

        let committed: FileStat | undefined = undefined;

        try {
            committed = await writePlannedContent(fs, destination, write);
        } catch (error) {
            rethrowUnlessQuotaExceeded(error);
            await journal.finishFile(id, journal.state.docs[id]);
            return { kind: "deferred", path: destination };
        }

        const file = observedFile(
            destination,
            content.resultHash,
            committed ?? {}
        );

        // A later stat can supply a new file's stable ID. Its fingerprint
        // might already describe another edit.
        if (!current && file.localId === undefined) {
            const created = await fs.stat(destination);
            if (created?.localId !== undefined) {
                file.localId = created.localId;
            }
        }

        await journal.finishFile(id, withFile(before, file, content));
        return { kind: "written", path: destination };
    } finally {
        if ("dispose" in source) {
            source.dispose();
        }
    }
}

function rethrowUnlessQuotaExceeded(error: unknown): void {
    if (!(error instanceof Error) || error.name !== "QuotaExceededError") {
        throw error;
    }
}

async function applyPathChanges(
    fs: FileSystemOperations,
    journal: SyncJournal,
    paths: FileManifestEntries,
    excluded: ReadonlySet<DocumentId>,
    changes: Map<DocumentId, SyncDetails>
): Promise<void> {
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

        changes.set(id, { type: SyncType.DELETE, relativePath: doc.path });
        await journal.finishFile(id, undefined);
        await removeEmptyParents(fs, doc.path);
    }

    for (const { move, park } of planMoves(pendingMoves, true)) {
        const { id, from, to } = move;
        const destination = await resolveDestination(
            fs,
            paths,
            id,
            park ? posix.basename(from) : to,
            park
        );

        await moveFile(fs, journal, id, destination);

        if (!park) {
            paths[id] = destination;
            changes.set(id, describeWrite(from, destination));
        }
    }
}

async function writePlannedContent(
    fs: FileSystemOperations,
    path: RelativePath,
    write: Exclude<PlannedContentWrite, { kind: "preserve" }>
): Promise<FileStat | undefined> {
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

        return undefined;
    }

    if ("publish" in replacement) {
        await replacement.publish(path, expected?.hash);
        return undefined;
    }

    const committed = await fs.writeIfUnchanged(path, expected?.content, {
        content: replacement.content
    });

    return committed ?? undefined;
}
