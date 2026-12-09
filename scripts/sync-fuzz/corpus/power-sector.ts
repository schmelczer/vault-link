import before from "./power-before-flush.ts";
import type { Scenario, Step } from "../types.ts";

export default {
    version: 1,
    powerProfile: "sector-prefix",
    steps: before.steps.map(
        (step): Step =>
            step[0] === "arm"
                ? ["arm", "server", "dirty", "after wal sector", "hold"]
                : step,
    ),
} satisfies Scenario;
