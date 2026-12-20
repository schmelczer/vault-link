import type { Scenario } from "../types.ts";

export default {
    version: 1,
    latency: "wan",
    idSeed: 137,
    steps: [
        ["write", "A", "note.md", "left\n\nunchanged paragraph\n\nright"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],

        ["watch", "A", "automatic"],
        ["watch", "B", "automatic"],
        ["arm", "A", "watcher", "before watcher notify note.md", "defer"],
        ["arm", "A", "incoming", "before ws receive vaultChanged", "defer"],

        ["edit", "A", "note.md", "left", "left edit"],
        ["hit", "watcher"],
        ["edit", "B", "note.md", "right", "right edit"],
        ["hit", "incoming"],

        ["arm", "A", "receipt", "after http PUT documents/* 200", "defer"],
        ["release", "incoming"],
        ["hit", "receipt"],
        ["prepared", "receipt"],

        ["network", "A", "offline"],
        ["network", "A", "online"],
        ["release", "receipt"],
        ["release", "watcher"],

        ["expect", "note.md", "left edit\n\nunchanged paragraph\n\nright edit"],
        ["start", "Fresh"],
        ["settle"],
        ["events", 3],
        ["quiet"]
    ]
} satisfies Scenario;
