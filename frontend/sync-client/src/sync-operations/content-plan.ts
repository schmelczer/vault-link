import type { PlannedContentWrite } from "../file-operations/file-plan";
import type {
    ContentHead,
    DocumentState,
    RelativePath,
    VaultUpdateId
} from "../persistence/database";
import type { HashedSnapshot } from "../snapshot";

export interface ContentDownloadFacts {
    document?: Readonly<DocumentState>;
    currentPath: RelativePath | undefined;
    published: boolean;
    excluded: boolean;
    ignored: boolean;
}

export interface ContentDownloadResult {
    document: DocumentState;
    write?: PlannedContentWrite;
}

export interface ContentDownloadDecision {
    type: "skip" | "download";
    document: DocumentState;
}

export type MergeBaseRequirement =
    | { type: "none" }
    | { type: "local"; snapshot: HashedSnapshot }
    | { type: "version"; vaultUpdateId: VaultUpdateId }
    | { type: "retry" };

/** Normalize observations and decide whether this document needs remote content. */
export function decideContentDownload(
    facts: ContentDownloadFacts
): ContentDownloadDecision {
    const document: DocumentState = structuredClone(facts.document ?? {});
    if (facts.currentPath === undefined) {
        delete document.observedHash;
    }

    if (
        document.observedHash !== undefined &&
        document.remote &&
        document.remote.vaultUpdateId <= (document.base?.vaultUpdateId ?? 0)
    ) {
        delete document.remote;
    }

    const alreadyIncorporated =
        facts.currentPath !== undefined &&
        facts.currentPath !== "" &&
        document.base !== undefined &&
        document.observedHash !== undefined &&
        document.remote === undefined;
    const skip =
        facts.excluded ||
        facts.ignored ||
        (!facts.published && document.remote === undefined) ||
        alreadyIncorporated;

    return { type: skip ? "skip" : "download", document };
}

/** A detached history hash is usable only while the local bytes still match it. */
export function selectMergeBase(
    document: Readonly<DocumentState>,
    local: HashedSnapshot | undefined
): MergeBaseRequirement {
    if (!local || !document.base) {
        return { type: "none" };
    }

    if (document.base.vaultUpdateId === null) {
        return document.base.hash === local.hash
            ? { type: "local", snapshot: local }
            : { type: "retry" };
    }

    return { type: "version", vaultUpdateId: document.base.vaultUpdateId };
}

/** Incorporation records the remote base even when merged local edits remain. */
export function completeContentDownload(
    document: Readonly<DocumentState>,
    head: ContentHead,
    local: HashedSnapshot | undefined,
    remote: HashedSnapshot,
    result: HashedSnapshot,
    mergeBase?: HashedSnapshot
): ContentDownloadResult {
    const incorporated: DocumentState = {
        ...document,
        base: { vaultUpdateId: head.vaultUpdateId, hash: remote.hash },
        observedHash: result.hash
    };
    delete incorporated.remote;

    return {
        document: incorporated,
        ...(local?.hash === result.hash
            ? {}
            : {
                  write: {
                      expected: local,
                      replacement: result,
                      reconciliation: { base: mergeBase, remote }
                  }
              })
    };
}
