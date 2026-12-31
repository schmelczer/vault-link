import type { DocumentId, RelativePath } from "../domain";
import { posix } from "path";
import { SyncError } from "../errors/errors";
import type { FilePolicy } from "../persistence/settings";
import { PathIndex, pathsConflict } from "../utils/portable-path";

interface MoveStep<T> {
    readonly move: T;
    readonly park: boolean;
}

interface MovePlan<T> {
    steps: readonly MoveStep<T>[];
    blocked: ReadonlySet<T>;
    block: (move: T) => void;
}

// Parking releases the source but leaves the final destination pending.
// Executors must park outside the entire set of final destinations.
export function planMoves<T extends { from: string | undefined; to: string }>(
    moves: readonly T[],
    parkAliases = false
): MovePlan<T> {
    const sources = new PathIndex<T>();

    for (const move of moves) {
        const { from } = move;
        if (from !== undefined && from !== move.to) {
            sources.reserve(from, move);
        }
    }

    const waiting = new Map<T, Set<T>>();
    const dependents = new Map<T, T[]>();
    const ready: T[] = [];

    for (const move of moves) {
        const blockers = new Set<T>();

        for (const other of sources.candidates(move.to)) {
            if (
                (move !== other || parkAliases) &&
                other.from !== undefined &&
                pathsConflict(move.to, other.from)
            ) {
                blockers.add(other);
                const list = dependents.get(other) ?? [];
                list.push(move);
                dependents.set(other, list);
            }
        }

        if (blockers.size) {
            waiting.set(move, blockers);
        } else {
            ready.push(move);
        }
    }

    const steps: MoveStep<T>[] = [];
    let index = 0;

    while (index < ready.length || waiting.size) {
        const next = ready[index];
        const move = next ?? cycleMember(waiting);

        if (next !== undefined) {
            index++;
        }

        steps.push({ move, park: next === undefined });

        for (const other of dependents.get(move) ?? []) {
            const blockers = waiting.get(other);
            if (blockers && blockers.delete(move) && !blockers.size) {
                waiting.delete(other);
                ready.push(other);
            }
        }
    }

    // A skipped move leaves its source occupied. Follow the same dependencies
    // used for ordering, including moves waiting on a whole directory.
    const blocked = new Set<T>();

    function block(move: T): void {
        const queue = [move];

        for (const item of queue) {
            if (blocked.has(item)) {
                continue;
            }

            blocked.add(item);
            for (const other of dependents.get(item) ?? []) {
                queue.push(other);
            }
        }
    }

    return { steps, blocked, block };
}

// Temporary names must still be visible to the next scan after a crash.
export function allocateParkingPath(
    occupied: PathIndex,
    wanted: RelativePath,
    id: DocumentId,
    files: Pick<FilePolicy, "isIgnored">
): RelativePath {
    const candidate = occupied.allocate(wanted, id);
    if (!files.isIgnored(candidate)) {
        return candidate;
    }

    const fallback = occupied.allocate(
        "vaultlink-move-" + id + posix.extname(wanted),
        id
    );
    if (files.isIgnored(fallback)) {
        throw new SyncError(
            `Ignore patterns block temporary names for “${wanted}”. Adjust them to finish the rename.`,
            {
                kind: "conflict",
                action: "adjustIgnoreRules",
                retry: "manual",
                path: wanted
            }
        );
    }

    return fallback;
}

function cycleMember<T>(waiting: ReadonlyMap<T, Set<T>>): T {
    // With no ready move, following any chain of blockers reaches a cycle.
    const seen = new Set<T>();
    let move = waiting.keys().next().value;

    while (move !== undefined) {
        seen.add(move);
        const blocker = waiting.get(move)?.values().next().value;

        if (blocker !== undefined && seen.has(blocker)) {
            return move;
        }

        move = blocker;
    }

    throw new Error("Broken rename dependency");
}
