import { posix } from "node:path";
import type { ClientAction, Scenario, Step } from "./types.ts";
import { commands, validate } from "./validate.ts";

// Minimize the recorded program, never the random seed. Verify every
// accepted reduction twice so a one-off scheduling failure cannot replace it.
export async function shrinkScenario(
    initial: Scenario,
    reproduces: (trace: Scenario) => Promise<boolean>
) {
    let best = initial;

    async function keep(candidate: Scenario) {
        try {
            validate(candidate);
        } catch {
            return false;
        }

        if ((await reproduces(candidate)) && (await reproduces(candidate))) {
            best = candidate;
            return true;
        }

        return false;
    }

    for (;;) {
        const prior = best;

        for (const candidate of simplify(best)) {
            if (await keep(candidate)) {
                break;
            }
        }

        if (best !== prior) {
            continue;
        }

        let width = Math.floor(best.steps.length / 2);

        while (width && best === prior) {
            for (let i = 0; i + width < best.steps.length; i++) {
                const steps = best.steps.filter(
                    (_, j) => j < i || j >= i + width
                );

                if (await keep({ ...best, steps })) {
                    break;
                }
            }

            width = Math.floor(width / 2);
        }

        if (best === prior) {
            return best;
        }
    }
}

function* simplify(trace: Scenario): Generator<Scenario> {
    if (trace.latency) {
        const { latency: _latency, ...local } = trace;

        yield local;
    }

    const actors = new Set<string>();

    for (const step of trace.steps) {
        const candidates =
            step[0] === "parallel"
                ? step[1]
                : step[0] === "begin"
                  ? [step[2]]
                  : [step];

        for (const [op, actor] of candidates) {
            if (op === "start") {
                actors.add(actor);
            }
        }
    }

    if (actors.size > 1) {
        for (const actor of actors) {
            yield withoutActor(trace, actor);
        }
    }

    for (const [i, step] of trace.steps.entries()) {
        for (const change of simplerSteps(step)) {
            yield { ...trace, steps: trace.steps.with(i, change) };
        }

        if (step[0] === "write" || step[0] === "atomic" || step[0] === "move") {
            const path = step[2];
            const base = posix.basename(path);
            const shorter = base === path ? "x" + posix.extname(base) : base;

            if (shorter.length < path.length) {
                yield rename(trace, path, shorter);
            }
        }
    }
}

function withoutActor(trace: Scenario, actor: string): Scenario {
    const tags = new Set<string>();

    for (const step of trace.steps) {
        if (step[0] === "arm" && step[1] === actor) {
            tags.add(step[2]);
        } else if (step[0] === "begin" && step[2][1] === actor) {
            tags.add(step[1]);
        }
    }

    const steps: Step[] = [];

    for (const step of trace.steps) {
        if (step[0] === "parallel") {
            const group = step[1].filter((cmd) => cmd[1] !== actor);

            if (group.length) {
                steps.push(["parallel", group]);
            }
        } else if (step[0] === "settle" && step[1]) {
            const group = step[1].filter((name) => name !== actor);

            if (group.length) {
                steps.push(["settle", group]);
            }
        } else if (step[0] === "schedule") {
            steps.push([
                "schedule",
                step[1],
                step[2].filter(([name]) => name !== actor)
            ]);
        } else {
            const field = commands[step[0]].split(" ")[0];

            if (
                (field === "actor" && step[1] === actor) ||
                (field === "tag" &&
                    typeof step[1] === "string" &&
                    tags.has(step[1]))
            ) {
                continue;
            }

            steps.push(step);
        }
    }

    return {
        ...trace,
        steps,
        ...(trace.cli && { cli: trace.cli.filter((name) => name !== actor) })
    };
}

// Keep references in watcher events, file trees, gates and assertions together.
function rename(trace: Scenario, from: string, to: string): Scenario {
    const steps = structuredClone(trace.steps);
    const path = (value: string) => (value === from ? to : value);
    const boundary = (label: string) =>
        label.endsWith(":" + from) ? label.slice(0, -from.length) + to : label;

    function update(step: Step) {
        const fields = commands[step[0]].split(" ");

        for (const [index, field] of fields.entries()) {
            if (
                (field === "path" || field === "path?") &&
                step[index + 1] === from
            ) {
                step[index + 1] = to;
            }
        }

        switch (step[0]) {
            case "parallel":
                step[1].forEach(update);
                break;

            case "begin":
                update(step[2]);
                break;

            case "cursor":
            case "disk":
                if (Object.hasOwn(step[2], from)) {
                    step[2] = Object.fromEntries(
                        Object.entries(step[2]).map(([key, data]) => [
                            path(key),
                            data
                        ])
                    );
                }
                break;

            case "arm":
                step[3] = boundary(step[3]);
                break;

            case "schedule":
                for (const point of step[2]) {
                    point[1] = boundary(point[1]);

                    if (point[2]) {
                        point[2] = boundary(point[2]);
                    }
                }
                break;
        }
    }

    steps.forEach(update);

    return { ...trace, steps };
}

function* simplerSteps(step: Step): Generator<Step> {
    switch (step[0]) {
        case "write":
        case "atomic": {
            const [op, actor, path, data] = step;

            if (typeof data === "string") {
                for (const part of fragments(data)) {
                    yield [op, actor, path, part];
                }
            } else {
                const raw = Buffer.from(data.base64, "base64");

                if (raw.length) {
                    yield [
                        op,
                        actor,
                        path,
                        {
                            base64: raw
                                .subarray(0, raw.length >> 1)
                                .toString("base64")
                        }
                    ];
                }
            }
            break;
        }

        case "edit":
            for (const part of fragments(step[4])) {
                yield ["edit", step[1], step[2], step[3], part];
            }
            break;

        case "elapse":
            for (const n of smaller(step[1])) {
                yield ["elapse", n];
            }
            break;

        case "tick":
            for (const n of smaller(step[2])) {
                yield ["tick", step[1], n];
            }
            break;

        case "arm":
            if (step[5] !== undefined) {
                yield ["arm", step[1], step[2], step[3], step[4]];

                for (const n of smaller(step[5])) {
                    if (n > 1) {
                        yield ["arm", step[1], step[2], step[3], step[4], n];
                    }
                }
            }
            break;

        case "schedule":
            for (const i of step[2].keys()) {
                yield ["schedule", step[1], step[2].filter((_, j) => i !== j)];
            }
            break;

        case "parallel":
            for (const i of step[1].keys()) {
                const actions: ClientAction[] = step[1].filter(
                    (_, j) => i !== j
                );

                if (actions.length) {
                    yield actions.length === 1
                        ? actions[0]!
                        : ["parallel", actions];
                }
            }
            break;
    }
}

function* smaller(value: number) {
    for (const n of new Set([0, 1, Math.floor(value / 2)])) {
        if (n < value) {
            yield n;
        }
    }
}

function* fragments(text: string) {
    const chars = Array.from(text);

    if (chars.length) {
        yield "";
    }

    if (chars.length > 1) {
        const mid = Math.floor(chars.length / 2);

        yield chars.slice(0, mid).join("");
        yield chars.slice(mid).join("");
    }
}
