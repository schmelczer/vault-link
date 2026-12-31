import {
    type ContentHash,
    type DocumentId,
    type RelativePath,
    type StateTag,
    parseContentHash
} from "../domain";
import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import { diffChars } from "diff";
import { reconcile } from "reconcile-text";
import type { ReportProgress, TransferTracker } from "./transfer-progress";
import { MERGE_LIMIT } from "../consts";
import type { FilePolicy } from "../persistence/settings";
import {
    sharedContentHash,
    type DocumentBase,
    type DownloadedContent,
    type MaterializedFile,
    type RemoteDocMeta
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
    hash,
    tryDecodeText,
    isFileTypeMergeable,
    toHashedSnapshot,
    type HashedSnapshot
} from "../utils/content-utils";
import { SyncError } from "../errors/errors";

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

interface MergeBase {
    hash: ContentHash;
    read: () => Promise<Uint8Array>;
}

export async function planContentWrite(
    local: LocalContent | undefined,
    remote: RemoteContent,
    mergeable: boolean,
    base?: MergeBase,
    discardedBranchHash?: ContentHash
): Promise<PlannedContentWrite | undefined> {
    if (!local) {
        return { kind: "replace", expected: undefined, replacement: remote };
    }

    if (local.hash === remote.hash) {
        return undefined;
    }

    // A restore invalidates version numbers but either side may still match
    // the last shared bytes.
    const sharedHash = base?.hash ?? discardedBranchHash;
    const clean = local.hash === sharedHash;

    if (remote.hash === sharedHash) {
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

    const text = mergeChanges(original, localText, remoteText);
    if (text === undefined) {
        return fallback;
    }

    const replacement = await toHashedSnapshot({
        content: new TextEncoder().encode(text)
    });

    return replacement.hash === local.hash
        ? undefined
        : { kind: "text", expected: local, replacement };
}

export interface DownloadContext {
    transfers?: TransferTracker;
    fs: FileSystemOperations;
    signal?: AbortSignal;
    service: Pick<SyncService, "getDocumentVersionContent" | "streamDocument">;
    mergeableFileExtensions: string[];
}

export interface DownloadTarget {
    id: DocumentId;
    path: RelativePath;
    remote: RemoteDocMeta;
    stateTag: StateTag;
}

export async function prepareDownload(
    {
        fs,
        service,
        signal,
        mergeableFileExtensions,
        transfers
    }: DownloadContext,
    { id, path, remote, stateTag }: DownloadTarget,
    current: (DocumentBase & MaterializedFile) | undefined,
    policy: Pick<FilePolicy, "isOversized">,
    cached?: HashedSnapshot
): Promise<{
    source: RemoteContent;
    write: PlannedContentWrite | undefined;
    content: DownloadedContent;
}> {
    const currentPath = current?.path;
    const version = {
        documentId: id,
        vaultUpdateId: remote.contentVersion,
        contentHash: remote.contentHash,
        stateTag
    };

    // A deferred first download reserves a name without sharing any bytes.
    // A local file created there while waiting is an independent document.
    const awaitingFirstDownload =
        current?.basePath !== undefined &&
        sharedContentHash(current) === undefined;
    const mergeable =
        !awaitingFirstDownload &&
        isFileTypeMergeable(path, mergeableFileExtensions);
    const forMerge =
        fs.streams !== undefined &&
        currentPath !== undefined &&
        mergeable &&
        remote.contentSize <= MERGE_LIMIT &&
        ((await fs.stat(currentPath))?.size ?? 0) <= MERGE_LIMIT;

    const local =
        currentPath === undefined
            ? undefined
            : await inspectFile(fs, currentPath, signal, forMerge);

    if (
        current &&
        (local?.hash !== current.observedHash || policy.isOversized(local.size))
    ) {
        throw SyncError.localChange(current.path);
    }

    async function download(report?: ReportProgress): Promise<RemoteContent> {
        if (fs.streams && !forMerge) {
            return fs.streams.stage(
                async (consume) =>
                    service.streamDocument(version, consume, signal, report),
                remote.contentSize,
                currentPath
            );
        }

        const content = await service.getDocumentVersionContent(version, {
            ...(forMerge && { limit: MERGE_LIMIT }),
            ...(report && { onProgress: report })
        });

        if (content.length !== remote.contentSize) {
            throw SyncError.protocol(
                "Unexpected document length for " + path,
                "automatic"
            );
        }

        // The buffered reader already verified the bytes against this digest.
        return {
            content: new Uint8Array(content),
            hash: parseContentHash(remote.contentHash)
        };
    }

    const remoteSnapshot =
        cached ??
        (await (transfers
            ? transfers.track("download", path, remote.contentSize, download)
            : download()));
    checkDownload(remoteSnapshot, remote, path);

    const known = current?.baseContent;
    const base: MergeBase | undefined =
        known && known.version < remote.contentVersion
            ? {
                  hash: known.hash,
                  read: async () =>
                      service.getDocumentVersionContent(
                          {
                              ...version,
                              vaultUpdateId: known.version,
                              contentHash: known.hash
                          },
                          { limit: MERGE_LIMIT }
                      )
              }
            : undefined;

    let write = await planContentWrite(
        local,
        remoteSnapshot,
        mergeable,
        base,
        current?.discardedBranchHash
    );

    if (
        write?.kind === "text" &&
        policy.isOversized(write.replacement.content.length)
    ) {
        // Keep both eligible inputs as independent files if the merge would exclude itself.
        write = {
            kind: "preserve",
            expected: write.expected,
            replacement: remoteSnapshot
        };
    }

    // Only the executor publishes this metadata, after the corresponding bytes.
    return {
        source: remoteSnapshot,
        write,
        content: {
            resultHash:
                write?.replacement.hash ?? local?.hash ?? remoteSnapshot.hash,
            base: { version: remote.contentVersion, hash: remoteSnapshot.hash },
            baseVersion: remote.version,
            ...(currentPath === undefined && { basePath: remote.path })
        }
    };
}

function checkDownload(
    remoteSnapshot: RemoteContent,
    remote: RemoteDocMeta,
    path: RelativePath
): void {
    if (remoteSnapshot.hash !== remote.contentHash) {
        if ("dispose" in remoteSnapshot) {
            remoteSnapshot.dispose();
        }

        throw SyncError.protocol(
            "The download does not match the saved digest for " + path,
            "automatic"
        );
    }
}

interface TextEdit {
    start: number;
    end: number;
    insert: string;
}

// A word diff can repeat unchanged text when independent edits touch the
// same word. Work in Unicode scalars to avoid splitting a pair.
function mergeChanges(
    original: string,
    local: string,
    remote: string
): string | undefined {
    if (original.length === 0) {
        return reconcile(original, local, remote).text;
    }

    if (
        local.startsWith(original) &&
        local.endsWith(original) &&
        remote.startsWith(original) &&
        remote.endsWith(original)
    ) {
        // Both alignments are possible. Keep the two versions.
        return undefined;
    }

    const base = Array.from(original);
    const a = changedRange(base, Array.from(local));
    const b = changedRange(base, Array.from(remote));
    const [first, last] = a.end <= b.start ? [a, b] : [b, a];

    // Keep the linear path for separated edits, including large insertions.
    // Touching ranges may include two insertions at the same boundary.
    if (first.end < last.start) {
        return applyEdits(base, [first, last]);
    }

    // The first and last edits can surround an untouched section that a
    // peer changed. Refine both sides before deciding whether they overlap.
    const left = changedRanges(original, local);
    const right = changedRanges(original, remote);
    if (!left || !right) {
        return undefined;
    }

    const edits = [...left, ...right].sort(
        (x, y) => x.start - y.start || x.end - y.end
    );
    const merged = applyEdits(base, edits);

    // Preserve the existing policy for a single competing edit on each side.
    // More complex overlaps need a conflict copy.
    return merged === undefined && left.length === 1 && right.length === 1
        ? reconcile(original, local, remote).text
        : merged;
}

function changedRange(
    base: readonly string[],
    edited: readonly string[]
): TextEdit {
    let start = 0;
    while (start < base.length && base[start] === edited[start]) {
        start++;
    }

    let end = base.length;
    let stop = edited.length;
    while (end > start && stop > start && base[end - 1] === edited[stop - 1]) {
        end--;
        stop--;
    }

    return { start, end, insert: edited.slice(start, stop).join("") };
}

function changedRanges(
    original: string,
    edited: string
): TextEdit[] | undefined {
    // Bound the quadratic work for unrelated inputs. Keep both copies if
    // there are too many changes to establish a safe alignment.
    const changes = diffChars(original, edited, { maxEditLength: 512 });
    if (!changes) {
        return undefined;
    }

    const edits: TextEdit[] = [];
    let offset = 0;

    for (const change of changes) {
        if (change.added || change.removed) {
            let edit = edits.at(-1);
            if (edit?.end !== offset) {
                edit = { start: offset, end: offset, insert: "" };
                edits.push(edit);
            }

            if (change.added) {
                edit.insert += change.value;
                continue;
            }

            edit.end += change.count;
        }

        offset += change.count;
    }

    return edits;
}

function applyEdits(
    base: readonly string[],
    edits: readonly TextEdit[]
): string | undefined {
    let previous: TextEdit | undefined = undefined;
    const result: string[] = [];

    for (const edit of edits) {
        if (previous?.start === edit.start && previous.end === edit.end) {
            if (previous.insert !== edit.insert) {
                return undefined;
            }

            continue;
        }

        const offset = previous?.end ?? 0;
        if (edit.start < offset) {
            return undefined;
        }

        result.push(base.slice(offset, edit.start).join(""), edit.insert);
        previous = edit;
    }

    result.push(base.slice(previous?.end ?? 0).join(""));
    return result.join("");
}

function mergeText(content: Uint8Array): string | undefined {
    return content.length <= MERGE_LIMIT ? tryDecodeText(content) : undefined;
}

async function readMergeBase(base: MergeBase): Promise<string | undefined> {
    try {
        const bytes = await base.read();
        if ((await hash(bytes)) !== base.hash) {
            throw SyncError.protocol(
                "The downloaded common version does not match its saved digest.",
                "automatic"
            );
        }

        return mergeText(bytes);
    } catch (error) {
        // Missing history starts from empty text. Oversized history cannot be merged.
        if (
            error instanceof SyncError &&
            error.failure.action === "checkServer" &&
            error.failure.status === 404
        ) {
            return "";
        }

        if (error instanceof ContentLimitExceeded) {
            return undefined;
        }

        throw error;
    }
}
