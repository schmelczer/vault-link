import type { DocumentId, RelativePath } from "../domain";
import { documentIds, type SyncSnapshot } from "../persistence/state";
import { PathIndex, pathsConflict } from "../utils/portable-path";
import type { Deferral } from "./deferrals";
import { pendingUpload, type PendingMove } from "./document-policy";
import { planMoves } from "./moves";

export interface UploadStep {
    id: DocumentId;
    path: RelativePath;
    // History uses the original name even after a temporary rename.
    from?: RelativePath;
    kind: "delete" | "park" | "rename" | "stage" | "write";
}

interface UploadPlan {
    steps: UploadStep[];
    blocked: ReadonlySet<PendingMove>;
    destination: (step: UploadStep, state: SyncSnapshot) => RelativePath | null;
}

export function planUploads(
    state: SyncSnapshot,
    deferred: ReadonlyMap<DocumentId, Deferral>,
    ids: ReadonlySet<DocumentId> = documentIds(state)
): UploadPlan {
    const pending: PendingMove[] = [];
    const deletes: UploadStep[] = [];

    for (const id of ids) {
        const change = pendingUpload(state, id);
        if (change?.kind === "delete") {
            if (!deferred.has(id)) {
                deletes.push(change);
            }
        } else if (change) {
            pending.push(change);
        }
    }

    const moves = planMoves(pending);
    for (const move of pending) {
        if (deferred.has(move.id)) {
            moves.block(move);
        }
    }

    const before: UploadStep[] = [];
    const after: UploadStep[] = [];
    const delayed = new PathIndex(deletes.map((step) => step.path));
    const onlyRenames = pending.every((move) => move.kind === "rename");

    for (const { move, park } of moves.steps) {
        const { id, from, to, kind } = move;
        if (moves.blocked.has(move)) {
            continue;
        }

        const step: UploadStep = {
            id,
            ...(from !== undefined && { from }),
            path: to,
            kind: park ? "park" : kind
        };

        if (onlyRenames) {
            after.push(step);
            continue;
        }

        if (park || !delayed.conflicts(to)) {
            before.push(step);
            continue;
        }

        // The final name needs a deletion. Stage new bytes first, then
        // move them into place after the old file is safe to remove.
        if (from !== undefined) {
            delayed.reserve(from);
        }

        if (kind === "write") {
            before.push({ ...step, kind: "stage" });
        }

        after.push({ ...step, kind: "rename" });
    }

    const steps = [...before, ...deletes, ...after];
    return { steps, blocked: moves.blocked, destination: destinations(steps) };
}

// At the deletion barrier every write has either succeeded or been skipped.
// Index the remaining writes once to protect possible replacements.
export function deletionDependencies(
    state: SyncSnapshot,
    skipped: Iterable<DocumentId>
): (step: UploadStep) => RelativePath | undefined {
    interface Candidate {
        path: RelativePath;
        generation: number;
    }

    const paths = new PathIndex<RelativePath>();
    const identified = new Map<string, RelativePath>();
    let latest: Candidate | undefined = undefined;
    let unidentified: Candidate | undefined = undefined;

    for (const id of skipped) {
        const doc = state.docs[id];
        if (
            doc?.kind !== "present" ||
            pendingUpload(state, id)?.kind !== "write"
        ) {
            continue;
        }

        const candidate = {
            path: doc.path,
            generation: doc.changeGeneration ?? 0
        };
        paths.reserve(doc.path, doc.path);

        if (!latest || candidate.generation > latest.generation) {
            latest = candidate;
        }

        if (doc.localId !== undefined) {
            identified.set(doc.localId, doc.path);
        } else if (
            !unidentified ||
            candidate.generation > unidentified.generation
        ) {
            unidentified = candidate;
        }
    }

    return ({ id, path }) => {
        for (const target of paths.candidates(path)) {
            if (pathsConflict(path, target)) {
                return target;
            }
        }

        // Stable adapter IDs distinguish independent files. Native IDs can
        // change on save, so require evidence from an earlier scan instead.
        const before = state.docs[id];
        const localId = before?.localId;
        const movedTo =
            localId === undefined ? undefined : identified.get(localId);
        if (movedTo !== undefined) {
            return movedTo;
        }

        const candidate = localId === undefined ? latest : unidentified;
        if (
            candidate &&
            candidate.generation >= (before?.changeGeneration ?? 0)
        ) {
            return candidate.path;
        }

        return undefined;
    };
}

// A previous deletion may have freed a name. Choose temporary names
// against the latest acknowledged paths and all final destinations.
function destinations(steps: readonly UploadStep[]): UploadPlan["destination"] {
    let occupied: PathIndex | undefined = undefined;

    return ({ id, kind, path }, state) => {
        if (kind === "delete") {
            return null;
        }

        if (kind === "write" || kind === "rename") {
            return path;
        }

        const source = state.remoteDocs[id]?.path;
        if (kind === "stage" && source !== undefined) {
            return source;
        }

        if (!occupied) {
            occupied = new PathIndex(
                Object.values(state.remoteDocs).map((doc) => doc.path)
            );
            for (const step of steps) {
                if (step.kind !== "delete") {
                    occupied.reserve(step.path);
                }
            }
        }

        const temporary = occupied.allocate(path, id);
        occupied.reserve(temporary);

        return temporary;
    };
}
