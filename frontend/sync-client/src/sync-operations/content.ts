import type { Manifest } from "./manifest";
import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { reconcile } from "reconcile-text";
import { MERGE_LIMIT } from "../consts";
import type { ClientStore } from "../persistence/store";
import {
    requireStateTag,
    type DocumentId,
    type ContentBase,
    type RelativePath,
    type VaultUpdateId
} from "../persistence/state";
import {
    inspectFile,
    type FileDigest,
    type StagedFile
} from "../file-operations/streams";
import {
    ContentLimitExceeded,
    type SyncService
} from "../services/sync-service";
import {
    tryDecodeText,
    isFileTypeMergeable,
    toHashedSnapshot,
    type HashedSnapshot
} from "../utils/content-utils";
import {
    LocalChangesDuringReconciliation,
    PermanentSyncError
} from "../errors/errors";

type LocalContent = HashedSnapshot | FileDigest;
type RemoteContent = HashedSnapshot | StagedFile;

export type PlannedContentWrite =
    | {
          kind: "replace";
          expected: LocalContent | undefined;
          replacement: RemoteContent;
      }
    | { kind: "text"; expected: HashedSnapshot; replacement: HashedSnapshot }
    | { kind: "preserve"; expected: LocalContent; replacement: RemoteContent };

export interface DownloadPlan {
    write: PlannedContentWrite | undefined;
    baseContent: ContentBase;
    basePath: RelativePath;
    baseVersion: VaultUpdateId;
    observedHash: string;
}

interface MergeBase {
    hash: string;
    read: () => Promise<Uint8Array>;
}

export async function planContentWrite(
    local: LocalContent | undefined,
    remote: RemoteContent,
    mergeable: boolean,
    base?: MergeBase,
    discardedBranchHash?: string
): Promise<PlannedContentWrite | undefined> {
    if (!local) {
        return { kind: "replace", expected: undefined, replacement: remote };
    }

    if (local.hash === remote.hash) {
        return undefined;
    }

    // A restore discards a clean version. Preserve any subsequent local edits.
    const clean =
        local.hash === discardedBranchHash || local.hash === base?.hash;

    if (!clean && remote.hash === base?.hash) {
        return undefined;
    }

    const fallback: PlannedContentWrite = {
        kind: clean ? "replace" : "preserve",
        expected: local,
        replacement: remote
    };

    if (!mergeable || !local.content || !remote.content) {
        return fallback;
    }

    const localText = mergeText(local.content);
    const remoteText = mergeText(remote.content);

    if (localText === undefined || remoteText === undefined) {
        return fallback;
    }

    if (clean) {
        return { kind: "text", expected: local, replacement: remote };
    }

    // Only concurrent text edits need a historical download.
    const original = base ? await readMergeBase(base) : "";

    if (original === undefined) {
        return fallback;
    }

    const merged = reconcile(original, localText, remoteText);
    const replacement = await toHashedSnapshot({
        content: new TextEncoder().encode(merged.text)
    });

    return replacement.hash === local.hash
        ? undefined
        : { kind: "text", expected: local, replacement };
}

export interface FilePlan extends Manifest {
    fs: FileSystemOperations;
    store: ClientStore;
    service: Pick<SyncService, "getDocumentVersionContent" | "streamDocument">;
    mergeableFileExtensions: string[];
}

export async function prepareDownload(
    plan: FilePlan,
    id: DocumentId,
    currentPath: RelativePath | undefined,
    cached?: HashedSnapshot
): Promise<DownloadPlan> {
    const { fs, store, service, mergeableFileExtensions } = plan;
    const doc = store.state.docs[id];
    const remote = plan.remoteDocs[id];
    const path = plan.paths[id];

    if (path === undefined || !remote) {
        throw new Error(`Missing download target for ${id}`);
    }

    const stateTag = requireStateTag(plan);
    const version = {
        documentId: id,
        vaultUpdateId: remote.contentVersion,
        stateTag
    };

    const mergeable = isFileTypeMergeable(path, mergeableFileExtensions);
    const forMerge =
        fs.streams !== undefined &&
        currentPath !== undefined &&
        mergeable &&
        remote.contentSize <= MERGE_LIMIT &&
        ((await fs.stat(currentPath))?.size ?? 0) <= MERGE_LIMIT;

    const local =
        currentPath === undefined
            ? undefined
            : await inspectFile(fs, currentPath, forMerge);

    if (
        currentPath !== undefined &&
        (!local || store.files.isOversized(local.size))
    ) {
        throw new LocalChangesDuringReconciliation(currentPath);
    }

    const remoteSnapshot =
        cached ??
        (fs.streams && !forMerge
            ? await fs.streams.stage(
                  async (consume) => service.streamDocument(version, consume),
                  remote.contentSize,
                  currentPath
              )
            : await toHashedSnapshot({
                  content: await service.getDocumentVersionContent(
                      version,
                      undefined,
                      fs.streams ? MERGE_LIMIT : undefined
                  )
              }));

    const known = doc?.baseContent;
    const base: MergeBase | undefined =
        known && known.version < remote.contentVersion
            ? {
                  hash: known.hash,
                  read: async () =>
                      service.getDocumentVersionContent(
                          { ...version, vaultUpdateId: known.version },
                          undefined,
                          MERGE_LIMIT
                      )
              }
            : undefined;

    const write = await planContentWrite(
        local,
        remoteSnapshot,
        mergeable,
        base,
        doc?.discardedBranchHash
    );

    if (!write && "dispose" in remoteSnapshot) {
        remoteSnapshot.dispose();
    }

    // Only the executor publishes this metadata, after the corresponding bytes.
    return {
        write,
        basePath: remote.path,
        baseVersion: remote.version,
        baseContent: {
            version: remote.contentVersion,
            hash: remoteSnapshot.hash
        },
        observedHash:
            write?.replacement.hash ?? local?.hash ?? remoteSnapshot.hash
    };
}

function mergeText(content: Uint8Array): string | undefined {
    return content.length <= MERGE_LIMIT ? tryDecodeText(content) : undefined;
}

async function readMergeBase(base: MergeBase): Promise<string | undefined> {
    try {
        return mergeText(await base.read());
    } catch (error) {
        // Missing history starts from empty text. Oversized history cannot be merged.
        if (error instanceof PermanentSyncError && error.status === 404) {
            return "";
        }

        if (error instanceof ContentLimitExceeded) {
            return undefined;
        }

        throw error;
    }
}
