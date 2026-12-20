import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["start", "A"],
        ["settle"],

        ["freeze", "B"],
        ["arm", "B", "handshake", "before ws send handshake", "defer"],
        ["start", "B"],
        ["hit", "handshake"],

        ["arm", "B", "ready", "before ws receive pong", "defer"],
        ["release", "handshake"],
        ["tick", "B", 15000],
        ["hit", "ready"],
        ["release", "ready"],
        ["settle"],

        ["arm", "B", "wakeup", "before ws receive vaultChanged", "defer"],
        ["write", "A", "note.md", "queued wakeup"],
        ["notify", "A", "note.md"],
        ["hit", "wakeup"],
        ["disk", "B", {}],

        ["disconnect", "B"],
        ["release", "wakeup"],
        ["reload", "B"],
        ["settle"],
        ["events", 1],
        ["quiet"]
    ]
} satisfies Scenario;
