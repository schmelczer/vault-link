import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "note.md", "hello 🌍"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],
        ["events", 1],
        ["move", "A", "note.md", "notes/moved.md"],
        ["notify", "A", "notes/moved.md", "note.md"],
        ["delta", 1],
        // The CAS parent is now the rename; the diff base is still version 1.
        ["edit", "B", "notes/moved.md", "🌍", "again"],
        ["notify", "B", "notes/moved.md"],
        ["delta", 1],
        ["arm", "A", "delete", "before http PUT documents/*", "duplicate"],
        ["remove", "A", "notes/moved.md"],
        ["notify", "A", "notes/moved.md"],
        ["hit", "delete"],
        ["delta", 1],
        ["start", "Fresh"],
        ["quiet"],
    ],
} satisfies Scenario;
