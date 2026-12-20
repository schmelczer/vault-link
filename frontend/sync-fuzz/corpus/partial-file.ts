import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "photo.bin", { base64: "AAE=" }],
        ["start", "A"],
        ["start", "B"],
        ["settle"],

        ["arm", "A", "partial", "native:partial:photo.bin", "hold"],
        ["write", "B", "photo.bin", { base64: "//79/A==" }],
        ["notify", "B", "photo.bin"],
        ["hit", "partial"],
        ["disk", "A", { "photo.bin": { base64: "AAE=" } }],

        ["kill", "A"],
        ["start", "A"],
        ["settle"],
        ["events", 2],

        ["reload", "B"],
        ["quiet"]
    ]
} satisfies Scenario;
