import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createExecutor } from "./execute.ts";
import {
    adapterVariant,
    mutate,
    mutations,
    type Mutation
} from "./mutations.ts";
import { snapshotRuntime } from "./runtime.ts";
import type { Scenario } from "./types.ts";

type Verdict = "detected" | "survived" | "unexpected failure";

export function selectMutations(selection: string) {
    if (selection === "all") {
        return mutations;
    }

    const selected = new Set(selection.split(","));
    const defects = mutations.filter((defect) => selected.has(defect.label));

    assert.equal(
        defects.length,
        selected.size,
        "unknown mutation in " + selection
    );
    return defects;
}

export function verdict(defect: Mutation, failure?: Error): Verdict {
    if (!failure) {
        return "survived";
    }

    return !(failure instanceof AggregateError) &&
        defect.expected.test(failure.message)
        ? "detected"
        : "unexpected failure";
}

// Only run variants after the same unmodified control passed. A timeout
// or a different assertion never counts as killing a seeded defect.
export function mutationMatrix(
    root: string,
    image: string,
    budget: number,
    control: string
) {
    const variants = new Map<string, ReturnType<typeof createExecutor>>();
    const report: Record<
        string,
        Record<
            string,
            {
                verdict: Verdict;
                artifact: string;
                layer: string;
                reached: boolean;
                executed: boolean;
                propagation: "observed" | "unknown" | "not executed";
            }
        >
    > = {};

    return async (trace: Scenario, label: string, defect: Mutation) => {
        let experiment = variants.get(defect.label);

        if (!experiment) {
            const runtime = snapshotRuntime(
                root,
                control,
                (bundle) => mutate(bundle, defect),
                defect.layer ? adapterVariant : undefined
            );
            experiment = createExecutor({
                root,
                image,
                budget,
                runtime,
                shrink: false
            });
            variants.set(defect.label, experiment);
        }

        let reached = false;
        let executed = false;

        const result = await experiment.run(
            trace,
            label + "-mutant-" + defect.label,
            (event) => {
                if ("transition" in event) {
                    reached ||=
                        event.transition === "defect-reached" ||
                        event.transition === "defect-executed";
                    executed ||= event.transition === "defect-executed";
                }
            }
        );
        const match = verdict(defect, result.failure);
        const outcome =
            match === "detected" && !executed ? "unexpected failure" : match;
        const row = (report[label] ??= {});
        row[defect.label] = {
            verdict: outcome,
            layer: defect.layer ?? "client",
            reached,
            executed,
            propagation: !executed
                ? "not executed"
                : outcome === "detected"
                  ? "observed"
                  : "unknown",
            artifact: relative(root, result.dir)
        };

        writeFileSync(
            join(root, "mutation-matrix.tmp"),
            JSON.stringify(report, null, 2) + "\n"
        );
        renameSync(
            join(root, "mutation-matrix.tmp"),
            join(root, "mutation-matrix.json")
        );

        return outcome;
    };
}
