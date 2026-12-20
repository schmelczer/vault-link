import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["start", "A"],
        ["settle"],

        ["arm", "A", "retry", "before http PUT documents/*", "duplicate"],
        ["atomic", "A", "note.md", "durable 🌍"],
        ["notify", "A", "note.md"],
        ["hit", "retry"],
        ["settle"],
        ["events", 1],

        ["arm", "A", "ack", "after http PUT documents/* 200", "defer"],
        ["edit", "A", "note.md", "durable", "changed"],
        ["notify", "A", "note.md"],
        ["hit", "ack"],

        ["write", "A", "note.md", "a newer local edit"],
        ["notify", "A", "note.md"],
        ["release", "ack"],
        ["settle"],

        ["events", 3],
        ["start", "reader"],
        ["quiet"]
    ]
} satisfies Scenario;
