import type { Scenario, Step } from "../types.ts";

const devices = ["A", "B", "C", "D", "E", "F"];
const steps: Step[] = [["write", "A", "shared.bin", "base"]];

for (const actor of devices) {
    steps.push(["freeze", actor], ["start", actor]);
}

steps.push(["settle"]);

for (const actor of devices) {
    steps.push(["pause", actor]);
}

// Thirty logical days of offline edits. Each device has a private note
// and an independent replacement for the same shared binary.
for (let day = 1; day <= 30; day++) {
    for (const actor of devices) {
        steps.push(
            ["tick", actor, 86_400_000],
            ["write", actor, actor + ".md", actor + " day " + day]
        );
    }
}

for (const actor of devices) {
    steps.push(["write", actor, "shared.bin", "binary from " + actor]);
}

steps.push(
    ["parallel", devices.map((actor) => ["resume", actor])],
    ["settle"],
    ["start", "Fresh"],
    ["quiet"]
);

export default { version: 1, cli: ["A", "C", "E"], steps } satisfies Scenario;
