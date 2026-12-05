import { v4 as uuid } from "uuid";
import type {
    DocumentId,
    StoredDatabase,
    RelativePath
} from "../persistence/database";
import type { FileManifestEntries } from "../types/file-manifest-entries";
import type { VaultSnapshot } from "../services/types/VaultSnapshot";
import { arePathAliases } from "../utils/portable-path";

export enum LocalEventType {
    Move = "move",
    Create = "create",
    Delete = "delete"
}

export type LocalEvent = {
    // Persisted notification ID; retain the storage key for existing clients.
    changeId: string;
    // Identities are captured when the host reports the event, before paths are reused.
    identities?: FileManifestEntries;
} & (
    | {
          type: LocalEventType.Move;
          oldPath: RelativePath;
          relativePath: RelativePath;
      }
    | {
          type: LocalEventType.Create;
          path: RelativePath;
          documentId?: DocumentId;
      }
    | { type: LocalEventType.Delete; path: RelativePath }
);

export function getPendingLocalEvents(
    state: StoredDatabase,
    events: readonly LocalEvent[]
): LocalEvent[] {
    const applied = events.findIndex(
        (event) => event.changeId === state.lastAppliedLocalChangeId
    );

    return events.slice(applied + 1);
}

// Reuse a server identity on the first scan only if it has no local occupant.
export function findUntrackedRemoteDocument(
    database: StoredDatabase,
    path: RelativePath,
    initial?: VaultSnapshot
): DocumentId | undefined {
    if (initial === undefined) {
        return undefined;
    }

    return Object.entries(initial.fileManifest.entries).find(
        ([id, remotePath]) =>
            database.actualFileManifest[id] === undefined &&
            arePathAliases(remotePath, path)
    )?.[0];
}

/** Replay a host event into identity metadata; the filesystem operation already happened. */
export function replayLocalEventIntoState(
    next: StoredDatabase,
    event: LocalEvent,
    ignored: (path: RelativePath) => boolean,
    initial?: VaultSnapshot
): void {
    if (event.type === LocalEventType.Create) {
        if (
            ignored(event.path) ||
            Object.values(next.actualFileManifest).includes(event.path)
        ) {
            return;
        }

        const id = (event.documentId ??=
            findUntrackedRemoteDocument(next, event.path, initial) ?? uuid());
        next.actualFileManifest[id] = event.path;
        next.documents[id] ??= { observedHash: "" };
        return;
    }

    const from =
        event.type === LocalEventType.Move ? event.oldPath : event.path;
    event.identities ??= Object.fromEntries(
        Object.entries(next.actualFileManifest).filter(
            ([id, path]) =>
                next.documents[id]?.observedHash !== undefined &&
                (path === from || path.startsWith(from + "/"))
        )
    );
    for (const [id, path] of Object.entries(event.identities)) {
        if (event.type === LocalEventType.Delete) {
            if (ignored(path)) {
                next.excluded ??= {};
                if (next.excluded[id] === undefined) {
                    next.excluded[id] =
                        next.parentFileManifest.entries[id] ?? null;
                }
            }

            Reflect.deleteProperty(next.actualFileManifest, id);
        } else {
            const to = event.relativePath + path.slice(from.length);
            for (const [other, otherPath] of Object.entries(
                next.actualFileManifest
            )) {
                if (other !== id && otherPath === to) {
                    Reflect.deleteProperty(next.actualFileManifest, other);
                }
            }

            next.actualFileManifest[id] = to;
        }
    }
}
