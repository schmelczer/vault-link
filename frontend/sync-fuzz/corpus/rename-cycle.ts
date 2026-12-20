import type { Scenario, Step } from "../types.ts";

// The reader sees only the completed three-way rotation. Its old paths are
// all occupied, so it must temporarily park one source to apply the snapshot.
export const rotation: Step[] = [
    ["write", "B", "left.bin", "left"],
    ["write", "B", "middle.bin", "middle"],
    ["write", "B", "right.bin", "right"],
    ["start", "B"],
    ["settle"],

    ["freeze", "A"],
    ["start", "A"],
    ["settle"],

    ["disconnect", "A"],
    ["idle", "A"],
    ["arm", "A", "fetch", "before http GET vault-snapshot", "defer"],
    ["notify", "A", "left.bin"],
    ["hit", "fetch"]
];

for (const [from, to] of [
    ["left.bin", "parking.bin"],
    ["middle.bin", "left.bin"],
    ["right.bin", "middle.bin"],
    ["parking.bin", "right.bin"]
] as const) {
    rotation.push(
        ["move", "B", from, to],
        ["notify", "B", to, from],
        ["settle", ["B"]]
    );
}

export default {
    version: 1,
    steps: [
        ...rotation,

        ["arm", "A", "parked", "native:copied:*", "hold"],
        ["release", "fetch"],
        ["hit", "parked"],
        ["kill", "A"],

        ["start", "A"],
        ["start", "Fresh"],
        ["settle"],
        ["events", 7],
        ["quiet"]
    ]
} satisfies Scenario;
