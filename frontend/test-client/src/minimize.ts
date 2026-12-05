import assert from "node:assert/strict";
import { compileProgram, type Program, type Epoch } from "./model";
import type { History } from "./histories";

export interface Failure {
    success: boolean;
    error?: string;
}
export function failureSignature(error: string): string {
    return error
        .replace(
            /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
            "<uuid>"
        )
        .replace(/localhost:\d+/g, "localhost:<port>");
}

function removeIndex(values: unknown[], index: number): void {
    const remaining = [...values.slice(0, index), ...values.slice(index + 1)];
    values.splice(0, values.length, ...remaining);
}
function partition(
    program: Program,
    epoch: number
): Extract<History, { type: "partition" }> {
    const { history } = program.epochs[epoch];
    assert(
        history?.type === "partition",
        "Expected a partition while reducing"
    );
    return history;
}
function actionLists(epoch: Epoch): unknown[][] {
    const lists: unknown[][] = [epoch.actions];
    if (epoch.tail) lists.push(epoch.tail);
    const { history } = epoch;
    if (history?.type === "partition")
        for (const round of history.rounds)
            for (const branch of round.branches) lists.push(branch.actions);
    else if (history?.type === "ignored")
        lists.push(history.local, history.remote.actions);
    if (epoch.scenario?.type === "pipeline")
        lists.push(epoch.scenario.revisions, epoch.scenario.peerRevisions);
    return lists;
}

function scenarioCounts(epoch: Epoch): string[] {
    const scenario = epoch.scenario;
    if (!scenario) return [];
    if (scenario.type === "native-crash")
        return ["recoveryCrashes", "loadFailures"];
    if (scenario.type === "namespace") return ["blockers", "drops"];
    return "drops" in scenario ? ["drops"] : [];
}

/** Dependency-invalid candidates never run. Every candidate regenerates its
 * oracle from surviving editor intents; expected states are never weakened. */
export async function minimizeProgram(
    original: Program,
    failure: string,
    run: (program: Program, attempt: number) => Promise<Failure>,
    budget = 32
): Promise<{ program: Program; attempts: number }> {
    let current = structuredClone(original),
        attempts = 0;
    const signature = failureSignature(failure);
    const accept = async (candidate: Program): Promise<boolean> => {
        if (attempts + 2 > budget) return false;
        try {
            compileProgram(candidate);
        } catch {
            return false;
        }
        // Require a reproducible failure, including its oracle and target.
        for (let repeat = 0; repeat < 2; repeat++) {
            const result = await run(candidate, ++attempts);
            if (
                result.success ||
                failureSignature(result.error ?? "") !== signature
            )
                return false;
        }
        current = candidate;
        return true;
    };
    for (
        let chunk = Math.max(1, Math.floor(current.epochs.length / 2));
        chunk >= 1;
        chunk = Math.floor(chunk / 2)
    ) {
        for (
            let index = 0;
            index < current.epochs.length && attempts + 2 <= budget;

        ) {
            const candidate = structuredClone(current);
            candidate.epochs.splice(index, chunk);
            if (!(await accept(candidate))) index += chunk;
        }
    }
    for (
        let epoch = 0;
        epoch < current.epochs.length && attempts + 2 <= budget;
        epoch++
    ) {
        if (current.epochs[epoch].history?.type === "partition") {
            for (
                let round = 0;
                round < partition(current, epoch).rounds.length &&
                attempts + 2 <= budget;

            ) {
                const candidate = structuredClone(current);
                removeIndex(partition(candidate, epoch).rounds, round);
                if (!(await accept(candidate))) round++;
            }
        }
        for (
            let list = 0;
            list < actionLists(current.epochs[epoch]).length &&
            attempts + 2 <= budget;
            list++
        ) {
            for (
                let index = 0;
                index < actionLists(current.epochs[epoch])[list].length &&
                attempts + 2 <= budget;

            ) {
                const candidate = structuredClone(current);
                removeIndex(actionLists(candidate.epochs[epoch])[list], index);
                if (!(await accept(candidate))) index++;
            }
        }
    }
    for (
        let epoch = 0;
        epoch < current.epochs.length && attempts + 2 <= budget;
        epoch++
    ) {
        for (const field of scenarioCounts(current.epochs[epoch])) {
            const value = () =>
                (
                    current.epochs[epoch].scenario as unknown as Record<
                        string,
                        number
                    >
                )[field];
            for (
                let decrement = value();
                decrement >= 1 && attempts + 2 <= budget;
                decrement = Math.floor(decrement / 2)
            ) {
                while (value() >= decrement && attempts + 2 <= budget) {
                    const candidate = structuredClone(current);
                    (
                        candidate.epochs[epoch].scenario as unknown as Record<
                            string,
                            number
                        >
                    )[field] -= decrement;
                    if (!(await accept(candidate))) break;
                }
            }
        }
    }
    return { program: current, attempts };
}
