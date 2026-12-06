import { FileKind, type FileSystemOperations } from "./filesystem-operations";
import type {
    ClientStore,
    DocumentId,
    RelativePath,
    SyncState
} from "../persistence/store";
import type { ServerConfig } from "../services/server-config";
import {
    toHashedSnapshot,
    type FileSnapshot,
    type HashedSnapshot
} from "../snapshot";
import { LocalChangesDuringReconciliation } from "../errors/errors";
import { FileRenamer, type RenameGuard } from "./file-renamer";
import { mergeContent } from "../sync-operations/content";
import { createTextMerger } from "../utils/text-merge";
import { decodeText } from "../utils/decode-text";
import { hash } from "../utils/hash";

export interface PlannedContentWrite {
    // Rebase edits made after planning against the observed local bytes.
    expected?: HashedSnapshot;
    replacement: HashedSnapshot;
    // Reconcile live edits against server inputs, not an already merged replacement.
    reconciliation?: { base?: HashedSnapshot; remote: HashedSnapshot };
}

export interface FileApplyOptions {
    fs: FileSystemOperations;
    store: ClientStore;
    serverConfig: Pick<ServerConfig, "getConfig">;
    isProtectedFile: (path: RelativePath, size: number) => boolean;
    onPathsChanged?: (paths: readonly RelativePath[]) => void;
    onPathMutated?: (path: RelativePath) => void;
}

export interface ApplyPlanInput {
    target: SyncState;
    writes: Readonly<Partial<Record<DocumentId, PlannedContentWrite>>>;
    consumedEventIds?: ReadonlySet<string>;
    assertRevision: () => void;
    skipCommitIfUnchanged?: boolean;
}

/**
 * Applies a planned SyncState to disk safely (deletes before renames,
 * no-replace swaps via FileRenamer, live atomic text merging) and commits
 * metadata atomically. Any host identity event aborts execution cleanly,
 * committing completed physical progress with the old remote cursor.
 */
export async function applyFilePlan(
    options: FileApplyOptions,
    input: ApplyPlanInput
): Promise<void> {
    const { fs, store, serverConfig, isProtectedFile } = options;
    const { target, writes, consumedEventIds, assertRevision } = input;
    assertRevision();

    const current = store.cloneSync();
    await saveConflictingMergeReceipts(store, current, target, writes);

    const working = store.cloneSync();
    const result = structuredClone(target);
    for (const doc of Object.values(result.docs)) {
        delete doc.pendingMerge;
    }

    const affectedPaths = new Set<RelativePath>();
    const renamer = new FileRenamer(fs, isProtectedFile);
    const mutations = { started: false };

    const markTouched = (path: RelativePath): void => {
        affectedPaths.add(path);
        options.onPathMutated?.(path);
    };

    const guard: RenameGuard = {
        working,
        target: result,
        abortIfStale: assertRevision,
        beforeMutation: () => {
            assertRevision();
            mutations.started = true;
        },
        onPathTouched: markTouched
    };

    try {
        const extensions = Object.keys(writes).length
            ? (await serverConfig.getConfig()).mergeableFileExtensions
            : [];

        // Free obsolete empty directories before a file takes their place.
        await pruneObsoleteDirectories(fs, guard);

        const allIds = [
            ...new Set([
                ...Object.keys(working.docs),
                ...Object.keys(result.docs)
            ])
        ];
        // Run deletions before renames/writes so deleted occupants don't trigger temp relocations.
        const deletions: DocumentId[] = [];
        const updates: DocumentId[] = [];
        for (const id of allIds) {
            if (result.docs[id]?.path === undefined) {
                deletions.push(id);
            } else {
                updates.push(id);
            }
        }

        for (const id of [...deletions, ...updates]) {
            await applyDocument(
                id,
                fs,
                store,
                renamer,
                guard,
                writes[id],
                extensions,
                isProtectedFile,
                markTouched
            );
        }

        // Create explicit empty directories that do not yet exist.
        for (const dir of result.directories) {
            if ((await fs.stat(dir)) === undefined) {
                guard.beforeMutation();
                await fs.createDirectory(dir);
                markTouched(dir);
            }
        }

        assertRevision();
        if (
            input.skipCommitIfUnchanged === true &&
            !mutations.started &&
            (consumedEventIds?.size ?? 0) === 0 &&
            JSON.stringify(current) === JSON.stringify(result)
        ) {
            return;
        }

        await store.commitSync(result, consumedEventIds);
    } catch (error) {
        if (
            error instanceof LocalChangesDuringReconciliation &&
            mutations.started
        ) {
            // Preserve completed physical progress with the OLD remote cursor for retry.
            await store.commitSync(working);
        }

        throw error;
    } finally {
        if (affectedPaths.size > 0) {
            options.onPathsChanged?.([...affectedPaths]);
        }
    }
}

/**
 * Only persist a pre-write crash receipt for true 3-way conflicting text merges
 * (where repeating the merge after an interrupted final save could duplicate a hunk).
 * Clean downloads, new files, and binary overwrites are already idempotent without receipts.
 */
async function saveConflictingMergeReceipts(
    store: ClientStore,
    current: Readonly<SyncState>,
    target: Readonly<SyncState>,
    writes: Readonly<Partial<Record<DocumentId, PlannedContentWrite>>>
): Promise<void> {
    let changed = false;
    const withReceipts = structuredClone(current);
    for (const [id, write] of Object.entries(writes)) {
        if (
            !write?.expected ||
            !write.reconciliation ||
            write.replacement.hash === write.reconciliation.remote.hash ||
            write.replacement.hash === write.expected.hash
        ) {
            continue;
        }

        const base = target.docs[id]?.baseContent;
        if (base !== undefined) {
            (withReceipts.docs[id] ??= {}).pendingMerge = {
                base: { ...base },
                resultHash: write.replacement.hash
            };
            changed = true;
        }
    }

    if (changed) {
        await store.commitSync(withReceipts);
    }
}

async function pruneObsoleteDirectories(
    fs: FileSystemOperations,
    guard: RenameGuard
): Promise<void> {
    const wanted = new Set(guard.target.directories);
    for (const dir of [...guard.working.directories].sort().reverse()) {
        if (
            !wanted.has(dir) &&
            (await fs.stat(dir))?.kind === FileKind.Directory
        ) {
            guard.beforeMutation();
            if (await fs.removeEmptyDirectory(dir)) {
                guard.onPathTouched(dir);
            }
        }
    }
}

async function applyDocument(
    id: DocumentId,
    fs: FileSystemOperations,
    store: ClientStore,
    renamer: FileRenamer,
    guard: RenameGuard,
    plannedWrite: PlannedContentWrite | undefined,
    extensions: readonly string[],
    isProtectedFile: (path: RelativePath, size: number) => boolean,
    markTouched: (path: RelativePath) => void
): Promise<void> {
    const { working, target } = guard;
    const workingDoc = working.docs[id];
    const targetDoc = target.docs[id];
    let from =
        workingDoc?.observedHash !== undefined ? workingDoc.path : undefined;
    let to = targetDoc?.path;

    if (!plannedWrite && (from === undefined || from === to)) {
        return;
    }

    if (from !== undefined) {
        const info = await fs.stat(from);
        guard.abortIfStale();
        if (info?.kind !== FileKind.File) {
            if (targetDoc) {
                delete targetDoc.path;
                delete targetDoc.observedHash;
            }

            return;
        }

        if (isProtectedFile(from, info.size)) {
            // File became ignored/oversized right before mutation: freeze its path and basePath.
            target.docs[id] = structuredClone(workingDoc ?? { path: from });
            target.docs[id].path = from;
            return;
        }
    }

    if (to === undefined) {
        if (from !== undefined) {
            const source = from;
            guard.beforeMutation();
            if (workingDoc) {
                delete workingDoc.path;
                delete workingDoc.observedHash;
            }

            await fs.deleteFile(source);
            markTouched(source);
            await renamer.removeEmptyParents(source, target.directories);
        }

        return;
    }

    if (from !== to) {
        to = await renamer.ensureClearPath(guard, id, to);
        (target.docs[id] ??= {}).path = to;
        const latestWorking = working.docs[id];
        from =
            latestWorking?.observedHash !== undefined
                ? latestWorking.path
                : undefined;
        if (from !== undefined) {
            const source = from;
            const destination = to;
            guard.beforeMutation();
            (working.docs[id] ??= {}).path = destination;
            await fs.rename(source, destination);
            markTouched(source);
            markTouched(destination);
            await renamer.removeEmptyParents(source, target.directories);
        }
    }

    if (plannedWrite) {
        const snapshot = from === undefined ? undefined : await fs.read(to);
        if (from !== undefined && !snapshot) {
            if (target.docs[id]) {
                delete target.docs[id].path;
                delete target.docs[id].observedHash;
            }

            return;
        }

        const destination = to;
        // If durable metadata still assigns another document to `destination`
        // (vacated earlier in this plan), commit that relocation before writing
        // a different document into `destination` so a crash cannot alias them.
        if (
            from === undefined &&
            Object.entries(store.state.docs).some(
                ([otherId, otherDoc]) =>
                    otherId !== id && otherDoc.path === destination
            )
        ) {
            await store.commitSync(working);
        }

        const writtenHash = await mergeAndWriteContent(
            fs,
            destination,
            snapshot,
            plannedWrite,
            [...extensions],
            () => {
                guard.beforeMutation();
                const entry = (working.docs[id] ??= {});
                entry.path = destination;
                entry.observedHash = "";
            }
        );
        markTouched(destination);
        (target.docs[id] ??= {}).observedHash = writtenHash;
    }

    working.docs[id] = structuredClone(target.docs[id] ?? {});
    working.docs[id].path = to;
}

async function mergeAndWriteContent(
    fs: FileSystemOperations,
    path: RelativePath,
    current: FileSnapshot | undefined,
    plannedWrite: PlannedContentWrite,
    extensions: string[],
    beforeMutation: () => void
): Promise<string> {
    const { replacement, reconciliation } = plannedWrite;
    const base = reconciliation ? reconciliation.base : plannedWrite.expected;
    const incoming = reconciliation?.remote ?? replacement;
    const canReconcile =
        current !== undefined &&
        (reconciliation !== undefined || base !== undefined);
    const mergeText = canReconcile
        ? createTextMerger(path, base, current, incoming, extensions)
        : undefined;
    if (mergeText && current !== undefined) {
        beforeMutation();
        if (fs.atomicUpdateText) {
            const text = await fs.atomicUpdateText(path, mergeText);
            return hash(new TextEncoder().encode(text));
        }

        const merged = mergeText({
            text: decodeText(current.content),
            cursors: current.cursors
        });
        const content = new TextEncoder().encode(merged.text);
        await fs.write(path, {
            content,
            cursors: current.cursors ? merged.cursors : undefined
        });
        return hash(content);
    }

    const result = canReconcile
        ? await mergeContent(
              path,
              base,
              await toHashedSnapshot(current),
              incoming,
              extensions
          )
        : replacement;
    beforeMutation();
    await fs.write(path, {
        content: result.content,
        cursors: result.cursors
    });
    return result.hash;
}
