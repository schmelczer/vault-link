import type { Scenario } from "../types.ts";

export default {
    version: 1,
    steps: [
        ["write", "A", "note.bin", "base"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],
        ["kill", "B"],
        ["write", "B", "note.bin", "B unsent bytes"],
        ["write", "A", "note.bin", "A accepted bytes"],
        [
            "schedule",
            "record",
            [
                ["A", "deliver http PUT documents/*"],
                ["A", "after http PUT documents/* 200"],
            ],
        ],
        ["notify", "A", "note.bin"],
        ["drain"],
        ["settle", ["A"]],
        ["retain", "note.bin", "B unsent bytes"],
        ["start", "B"],
        ["settle"],
    ],
} satisfies Scenario;
