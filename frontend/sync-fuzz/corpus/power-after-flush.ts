import before from "./power-before-flush.ts";
import type { Scenario, Step } from "../types.ts";

// The second transaction's WAL sync has completed, even though the caller has
// not received its receipt. Read the head before either client can retry.
export default {
    version: 1,
    steps: before.steps.map((step): Step => {
        if (step[0] === "arm") {
            return ["arm", "server", "dirty", "after wal sync", "hold"];
        }

        if (step[0] === "events") {
            return ["events", 2];
        }

        return step;
    })
} satisfies Scenario;
