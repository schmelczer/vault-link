import save from "./uncertain-sqlite.ts";
import type { Scenario, Step } from "../types.ts";

// Lose the result inside the SQLite adapter after COMMIT, before save returns.
export default {
    ...save,
    audit: true,
    steps: save.steps.map(
        (step): Step =>
            step[0] === "arm"
                ? [
                      "arm",
                      "A",
                      "uncertain",
                      "native:sqlite-after-commit",
                      { error: "EIO" }
                  ]
                : step
    )
} satisfies Scenario;
