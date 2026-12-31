import type { Scenario } from "../types.ts";

// The first scan commits a new ID but loses the save acknowledgement.
// A second scan in the same process can allocate a different ID. No stale
// row for the abandoned attempt may survive the successful transaction.
export default {
    version: 1,
    cli: ["A"],
    steps: [
        ["start", "A"],
        ["settle"],

        ["arm", "A", "uncertain", "after metadata save", { error: "EIO" }],
        ["write", "A", "a.md", "save once"],
        ["notify", "A", "a.md"],
        ["hit", "uncertain"],
        ["delta", 1],

        ["reload", "A"],
        ["start", "Fresh"],
        ["quiet"]
    ]
} satisfies Scenario;
