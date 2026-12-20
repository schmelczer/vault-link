import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "durable.md", "on the device"],
        ["start", "A"],
        ["settle"],

        ["kill", "A"],
        ["flush", "A"],
        ["start", "A"],
        ["settle"],

        ["write", "A", "new.md", "on the server"],
        ["notify", "A", "new.md"],
        ["delta", 1],
        ["powerloss", "A"],
        ["disk", "A", { "durable.md": "on the device" }],

        ["start", "A"],
        ["start", "Fresh"],
        ["quiet"]
    ]
} satisfies Scenario;
