import {
    createEmptyDatabase,
    type DocumentId,
    type StoredDatabase
} from "../persistence/database";

export type HistoryRecoveryObservation =
    | { type: "missing" }
    | { type: "protected" }
    | { type: "present"; hash: string };

/** Abandon old server versions while retaining files and distinguishing unsent edits. */
export function recoverHistoryState(
    previous: StoredDatabase,
    observations: Readonly<Record<DocumentId, HistoryRecoveryObservation>>,
    createId: () => DocumentId
): StoredDatabase {
    const next = createEmptyDatabase(previous.vaultKey);
    next.lastAppliedLocalChangeId = previous.lastAppliedLocalChangeId;
    for (const [id, path] of Object.entries(previous.actualFileManifest)) {
        const observation = observations[id];
        if (observation === undefined) {
            throw new Error(`Missing history recovery observation for ${id}`);
        }

        if (observation.type === "missing") {
            continue;
        }

        const document = previous.documents[id];
        const publishedPath = previous.parentFileManifest.entries[id];
        const wasPublished = publishedPath !== undefined;
        if (observation.type === "protected") {
            const localId = document?.base && !wasPublished ? createId() : id;
            next.actualFileManifest[localId] = path;
            next.documents[localId] = {
                observedHash: document?.observedHash ?? "",
                base:
                    document?.base && wasPublished
                        ? { vaultUpdateId: null, hash: document.base.hash }
                        : undefined
            };
            (next.excluded ??= {})[localId] = publishedPath ?? null;
            continue;
        }

        // Content accepted without membership is still local work after a restore.
        const clean = wasPublished && document?.base?.hash === observation.hash;
        const localId = document?.base && !clean ? createId() : id;
        next.actualFileManifest[localId] = path;
        next.documents[localId] = {
            observedHash: observation.hash,
            base: clean
                ? { vaultUpdateId: null, hash: observation.hash }
                : undefined
        };
    }

    return next;
}
