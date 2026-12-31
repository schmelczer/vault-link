import type { Scenario } from "../types.ts";

// Arm only after the scan and receipt commit. Mutate the file in place
// while the real CLI transport still has a second chunk to read.
const path = "nested/upload.bin";

export default {
    version: 1,
    cli: ["Writer", "Reader"],
    steps: [
        ["start", "Writer"],
        ["settle"],

        ["arm", "Writer", "put", "before http PUT documents/*", "defer"],
        ["write", "Writer", path, "a".repeat(131072)],
        ["notify", "Writer", path],
        ["hit", "put"],
        ["prepared", "put"],

        ["arm", "Writer", "chunk", "native:stream-read:" + path, "hold"],
        ["release", "put"],
        ["hit", "chunk"],
        ["write", "Writer", path, "b".repeat(131072)],
        ["release", "chunk"],
        ["notify", "Writer", path],
        ["delta", 1],

        ["reload", "Writer"],
        ["start", "Reader"],
        ["quiet"]
    ]
} satisfies Scenario;
