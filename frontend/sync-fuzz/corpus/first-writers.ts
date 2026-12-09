import { raceSteps } from "./recorded-race.ts";
import type { Scenario } from "../types.ts";

// An empty vault initializes storage on its first commit. Release both
// first-time creates through the client delivery and reply boundaries.
export default {
    version: 1,
    steps: [
        [
            "parallel",
            [
                ["start", "A"],
                ["start", "B"],
            ],
        ],
        ["settle"],
        ...raceSteps("create-create", "A", "B", "new.md", "first"),
        ["events", 2],
        ["start", "Fresh"],
        ["quiet"],
    ],
} satisfies Scenario;
