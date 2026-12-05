import {
    cloneFileState,
    type DocumentId,
    type FileState,
    type RelativePath
} from "../persistence/database";
import type { FileManifestEntries } from "../types/file-manifest-entries";
import { arePathAliases } from "../utils/portable-path";

export enum LocalEventType {
    Move = "move",
    Create = "create",
    Delete = "delete"
}

export type LocalEvent = {
    changeId: string;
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

export type BoundLocalEvent = LocalEvent &
    (
        | { type: LocalEventType.Create; documentId: DocumentId }
        | {
              type: LocalEventType.Move | LocalEventType.Delete;
              identities: FileManifestEntries;
          }
    );

export function getPendingLocalEvents(
    state: Pick<FileState, "lastAppliedLocalChangeId">,
    events: readonly LocalEvent[]
): LocalEvent[] {
    const applied = events.findIndex(
        (event) => event.changeId === state.lastAppliedLocalChangeId
    );

    return events.slice(applied + 1);
}

/** Bind once against the identity projection that existed when the host reported the change. */
export function bindLocalEvent(
    state: Pick<FileState, "actualFileManifest" | "documents">,
    event: LocalEvent,
    createId: () => DocumentId,
    initialEntries?: FileManifestEntries
): BoundLocalEvent {
    if (event.type === LocalEventType.Create) {
        return {
            ...event,
            documentId:
                event.documentId ??
                findUntrackedRemoteDocument(
                    state.actualFileManifest,
                    event.path,
                    initialEntries
                ) ??
                createId()
        };
    }

    const from =
        event.type === LocalEventType.Move ? event.oldPath : event.path;
    return {
        ...event,
        identities: event.identities
            ? { ...event.identities }
            : Object.fromEntries(
                  Object.entries(state.actualFileManifest).filter(
                      ([id, path]) =>
                          state.documents[id]?.observedHash !== undefined &&
                          (path === from || path.startsWith(from + "/"))
                  )
              )
    };
}

/** Apply an attributed event without reading disk, allocating IDs, or changing the event. */
export function applyLocalEvent(
    state: FileState,
    event: BoundLocalEvent,
    isIgnored: (path: RelativePath) => boolean
): FileState {
    const next = cloneFileState(state);
    if (event.type === LocalEventType.Create) {
        if (
            !isIgnored(event.path) &&
            !Object.values(next.actualFileManifest).includes(event.path)
        ) {
            next.actualFileManifest[event.documentId] = event.path;
            next.documents[event.documentId] ??= { observedHash: "" };
        }

        return next;
    }

    const from =
        event.type === LocalEventType.Move ? event.oldPath : event.path;
    for (const [id, path] of Object.entries(event.identities)) {
        if (event.type === LocalEventType.Delete) {
            if (isIgnored(path)) {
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

    return next;
}

// Reuse a server identity on first contact only if it has no local occupant.
export function findUntrackedRemoteDocument(
    local: FileManifestEntries,
    path: RelativePath,
    initialEntries?: FileManifestEntries
): DocumentId | undefined {
    return Object.entries(initialEntries ?? {}).find(
        ([id, remotePath]) =>
            local[id] === undefined && arePathAliases(remotePath, path)
    )?.[0];
}
