import { EMPTY_HASH } from "../consts";
import {
    type ContentHash,
    type DocumentId,
    type RelativePath,
    documentEntries,
    parseDocumentId
} from "../domain";
import { SyncError } from "../errors/errors";
import type {
    FileRevision,
    FileStat
} from "../file-operations/filesystem-operations";
import type {
    DocState,
    MaterializedFile,
    SyncSnapshot
} from "../persistence/state";
import { getPathKey } from "../utils/portable-path";

export type ScannedFile = MaterializedFile & Pick<FileStat, "rolledBack">;

export interface FileMatches {
    files: Map<DocumentId, ScannedFile>;
    removed: Map<DocumentId, DocState>;
}

type Documents = readonly [DocumentId, DocState][];

export function matchFiles(
    { docs, headEventId }: SyncSnapshot,
    {
        observed,
        isBlocked
    }: {
        observed: ReadonlyMap<RelativePath, ScannedFile>;
        isBlocked: (path: RelativePath) => boolean;
    },
    remoteDocs: SyncSnapshot["remoteDocs"],
    historyReset: boolean
): FileMatches {
    const entries = documentEntries(docs);
    const files = new Map<DocumentId, ScannedFile>();
    const removed = new Map<DocumentId, DocState>();
    const unclaimed = new Map(observed);

    function claim(id: DocumentId, file: ScannedFile): void {
        files.set(id, file);
        unclaimed.delete(file.path);
        removed.delete(id);
    }

    // Match identities before paths so a swap keeps both document histories.
    matchStableIds(entries, unclaimed, claim);

    const missing = new Map<DocumentId, MaterializedFile>();
    for (const [id, doc] of entries) {
        if (doc.path === undefined || files.has(id)) {
            continue;
        }

        const file = unclaimed.get(doc.path);
        if (file) {
            claim(id, file);
        } else if (observed.has(doc.path)) {
            // A stable identity displaced this path's previous owner.
            removed.set(id, doc);
        } else if (doc.observedHash !== undefined && !isBlocked(doc.path)) {
            missing.set(id, doc);
        }
    }

    for (const [id, doc] of entries) {
        if (
            doc.path !== undefined ||
            doc.basePath === undefined ||
            !remoteDocs[id]
        ) {
            continue;
        }

        const file = unclaimed.get(doc.basePath);
        if (file && undoesDelete(doc, file)) {
            claim(id, file);
        }
    }

    // Only the first scan of a server history can establish shared IDs by name.
    const initial = historyReset || headEventId === undefined;
    const canAdopt = (id: DocumentId): boolean =>
        !files.has(id) && (docs[id]?.path === undefined || removed.has(id));
    const aliases =
        initial && unclaimed.size
            ? matchServerNames(unclaimed, remoteDocs, canAdopt)
            : undefined;
    const moves = uniqueMoves(missing, unclaimed);

    for (const file of unclaimed.values()) {
        const id =
            moves.get(file.observedHash) ??
            aliases?.get(file.path) ??
            parseDocumentId(crypto.randomUUID());
        claim(id, file);
        missing.delete(id);
    }

    for (const [id, doc] of missing) {
        removed.set(id, doc);
    }

    return { files, removed };
}

function stableId(file: FileRevision): string | undefined {
    if (file.localId !== undefined) {
        return "local:" + file.localId;
    }

    return file.publicationId === undefined
        ? undefined
        : "publication:" + file.publicationId;
}

function matchStableIds(
    entries: Documents,
    unclaimed: ReadonlyMap<RelativePath, ScannedFile>,
    claim: (id: DocumentId, file: ScannedFile) => void
): void {
    const byId = new Map<string, ScannedFile>();

    for (const file of unclaimed.values()) {
        const key = stableId(file);
        if (key !== undefined) {
            byId.set(key, file);
        }
    }

    for (const [id, doc] of entries) {
        const key = stableId(doc);
        const file = key === undefined ? undefined : byId.get(key);
        if (!file || doc.observedHash === undefined) {
            continue;
        }

        if (!unclaimed.has(file.path)) {
            throw new SyncError(
                "Duplicate local file identity for " + file.path,
                {
                    kind: "conflict",
                    action: "reviewConflict",
                    retry: "manual",
                    path: file.path
                }
            );
        }

        claim(id, file);
    }
}

function undoesDelete(doc: DocState, file: ScannedFile): boolean {
    return (
        file.observedHash === doc.baseContent?.hash ||
        (file.localId !== undefined && file.localId === doc.localId)
    );
}

function matchServerNames(
    unclaimed: ReadonlyMap<RelativePath, ScannedFile>,
    remoteDocs: SyncSnapshot["remoteDocs"],
    eligible: (id: DocumentId) => boolean
): Map<RelativePath, DocumentId> {
    const groups = Map.groupBy(unclaimed.values(), (file) =>
        getPathKey(file.path)
    );
    const matches = new Map<RelativePath, DocumentId>();

    for (const [id, remote] of documentEntries(remoteDocs)) {
        if (!eligible(id)) {
            continue;
        }

        if (unclaimed.has(remote.path)) {
            matches.set(remote.path, id);
            continue;
        }

        const aliases = groups.get(getPathKey(remote.path));
        if (!aliases) {
            continue;
        }

        const candidates =
            aliases.length === 1
                ? aliases
                : aliases.filter(
                      (file) => file.observedHash === remote.contentHash
                  );
        const [file] = candidates;
        if (candidates.length === 1 && file) {
            matches.set(file.path, id);
        }
    }

    return matches;
}

// Only nonempty content unique on both sides identifies a rename.
function uniqueMoves(
    missing: ReadonlyMap<DocumentId, MaterializedFile>,
    unclaimed: ReadonlyMap<RelativePath, ScannedFile>
): Map<ContentHash, DocumentId | undefined> {
    const candidates = new Map<ContentHash, DocumentId | undefined>();

    for (const [id, { localId, observedHash }] of missing) {
        if (localId === undefined && observedHash !== EMPTY_HASH) {
            candidates.set(
                observedHash,
                candidates.has(observedHash) ? undefined : id
            );
        }
    }

    const seen = new Set<ContentHash>();
    for (const { observedHash } of unclaimed.values()) {
        if (seen.has(observedHash)) {
            candidates.delete(observedHash);
        } else if (candidates.has(observedHash)) {
            seen.add(observedHash);
        }
    }

    return candidates;
}
