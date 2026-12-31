import type { Scenario } from "../types.ts";

// A writer replaces a destination after final validation. Kill the
// suspended worker before its syscall, then check recovery from the edit.
export default {
    version: 1,
    cli: ["A"],
    steps: [
        ["write", "A", "image.bin", "initial"],
        ["write", "A", "old.md", "old"],
        ["start", "A"],
        ["start", "B"],
        ["settle"],

        ["arm", "A", "replace", "native:validated-replace:image.bin", "hold"],
        ["write", "B", "image.bin", "remote"],
        ["notify", "B", "image.bin"],
        ["hit", "replace"],
        ["atomic", "A", "image.bin", "local"],
        ["kill", "A"],
        ["start", "A"],
        ["delta", 2],

        ["arm", "B", "unlink", "native:validated-unlink:old.md", "hold"],
        ["remove", "A", "old.md"],
        ["notify", "A", "old.md"],
        ["hit", "unlink"],
        ["atomic", "B", "old.md", "still needed"],
        ["kill", "B"],
        ["start", "B"],
        ["settle"],

        ["start", "Fresh"],
        ["quiet"]
    ]
} satisfies Scenario;
