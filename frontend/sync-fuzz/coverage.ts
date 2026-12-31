import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Observation, Scenario, Step } from "./types.ts";

// Count once per successful program. Repeating a heartbeat or looping on a
// failed operation must not make a behavior look better covered.
export class Coverage {
    private readonly counts = new Map<string, number>();
    private readonly examples = new Map<string, string>();
    private readonly outcomes = new Map<string, Map<string, number>>();
    private readonly witnesses = new Map<string, string>();
    private readonly replays = new Map<string, number>();
    private passed = 0;

    score(trace: Scenario) {
        let score = 0;

        const predicted = new Map<string, number>();

        for (const key of features(trace)) {
            const seen = this.counts.get(key) ?? 0;
            score += 1 / (1 + seen);

            // Estimate how often this feature actually exercised a transition.
            // Count each predicted outcome once even if many features correlate.
            for (const [event, n] of this.outcomes.get(key) ?? []) {
                predicted.set(
                    event,
                    Math.max(predicted.get(event) ?? 0, n / seen)
                );
            }
        }

        for (const [event, probability] of predicted) {
            score += probability / (1 + (this.counts.get(event) ?? 0));
        }

        return score;
    }

    accept(trace: Scenario, example: string, observed: Set<string>) {
        this.passed++;

        const planned = features(trace);

        for (const key of planned) {
            const actual = this.outcomes.get(key) ?? new Map<string, number>();

            for (const outcome of observed) {
                actual.set(outcome, (actual.get(outcome) ?? 0) + 1);
            }

            this.outcomes.set(key, actual);
        }

        for (const outcome of observed) {
            if (!this.witnesses.has(outcome) && trace.idSeed !== undefined) {
                this.witnesses.set(outcome, example);
            }
        }

        for (const key of new Set([...planned, ...observed])) {
            this.counts.set(key, (this.counts.get(key) ?? 0) + 1);

            if (!this.examples.has(key)) {
                this.examples.set(key, example);
            }
        }
    }

    neighbor(seed: number) {
        let best: string | undefined;
        let cost = Infinity;

        for (const [event, path] of this.witnesses) {
            const weight =
                (this.counts.get(event) ?? 0) + (this.replays.get(path) ?? 0);

            if (weight < cost) {
                cost = weight;
                best = path;
            }
        }

        if (!best) {
            return;
        }

        const trace = JSON.parse(readFileSync(best, "utf8")) as Scenario;
        this.replays.set(best, (this.replays.get(best) ?? 0) + 1);

        // Preserve the concrete operations and their references. Change the
        // worker schedules and stream partition, retaining a standalone trace.
        return { ...trace, idSeed: seed, chunkBytes: 31 + (seed % 4093) };
    }

    save(root: string) {
        const behaviors = Object.fromEntries(
            [...this.counts.keys()].sort().map((key) => [
                key,
                {
                    programs: this.counts.get(key),
                    example: relative(root, this.examples.get(key)!)
                }
            ])
        );

        writeFileSync(
            join(root, "coverage.tmp"),
            JSON.stringify({ programs: this.passed, behaviors }, null, 2) + "\n"
        );
        renameSync(join(root, "coverage.tmp"), join(root, "coverage.json"));
    }
}

export function observeFeatures(event: Observation, observed: Set<string>) {
    if ("transition" in event) {
        observed.add("transition/" + event.transition);
    } else if ("rejected" in event && event.conflictHead !== undefined) {
        observed.add("transition/conflict");
    } else if ("statusRead" in event) {
        observed.add(
            event.statusRead.result.version === null
                ? "receipt/missing"
                : "receipt/recovered"
        );
    } else if ("branch" in event) {
        observed.add("transition/verified-branch");
    } else if ("seenHead" in event && event.reset) {
        observed.add("transition/history-reset");
    } else if ("download" in event) {
        observed.add(
            event.download.path ? "read/snapshot-version" : "read/ancestor"
        );
    } else if ("lineage" in event) {
        for (const [, parent, path, sibling, hash] of event.lineage) {
            if (sibling) {
                observed.add("commit/conflict-sibling");
            }

            observed.add(
                !path
                    ? "commit/delete"
                    : !parent
                      ? "commit/create"
                      : !hash
                        ? "commit/rename"
                        : "commit/revision"
            );
        }
    } else if ("protected" in event) {
        observed.add("preserved/" + event.location);
    } else if ("checked" in event) {
        observed.add("verified/" + event.checked);
    } else if ("hit" in event) {
        observed.add("boundary/" + boundary(event.label));
    }
}

// Rank concrete programs so a selected seed is still reproducible on its own.
export function pickSeed(
    seeds: number[],
    coverage: Coverage,
    make: (seed: number) => Scenario
) {
    let best = 0;
    let score = -1;

    for (const [index, seed] of seeds.entries()) {
        const weight = coverage.score(make(seed));

        if (weight > score) {
            best = index;
            score = weight;
        }
    }

    return seeds.splice(best, 1)[0]!;
}

function* actions(trace: Scenario): Generator<Step> {
    for (const step of trace.steps) {
        yield step;

        if (step[0] === "parallel") {
            yield* step[1];
        } else if (step[0] === "begin") {
            yield step[2];
        }
    }
}

function features(trace: Scenario) {
    const keys = new Set<string>();
    const gates = new Map<string, { actor: string; label: string }>();
    const held = new Set<string>();
    const cli = new Set(trace.cli);
    const paths = new Map<
        string,
        { birth: number; moves: number; restarts: number }
    >();
    const edits = new Map<string, Map<string, string>>();
    const started = new Set<string>();
    let restarts = 0;
    const writers = new Map<string, Set<string>>();
    let window = 0;
    let change = "initial";

    for (const step of actions(trace)) {
        const [op, actor] = step;
        keys.add("command/" + op);

        switch (op) {
            case "start":
            case "reload":
                if (started.has(actor)) {
                    restarts++;
                }

                started.add(actor);
                break;

            case "presence":
            case "status":
                keys.add(
                    op +
                        "/" +
                        (typeof step[3] === "string" ? step[3] : "selection")
                );
                break;

            case "arm":
                gates.set(step[2], { actor, label: boundary(step[3]) });
                break;

            case "hit": {
                const gate = gates.get(actor);

                if (gate) {
                    const adapter =
                        gate.actor === "server"
                            ? "server"
                            : cli.has(gate.actor)
                              ? "cli"
                              : "node";
                    keys.add("fault/" + adapter + "/" + gate.label);
                    keys.add("during/" + change + "/" + gate.label);
                }
                break;
            }

            case "prepared":
                held.add(actor);
                break;

            case "release":
                held.delete(actor);
                break;

            case "powerloss":
            case "kill":
                for (const tag of held) {
                    if (gates.get(tag)?.actor === actor) {
                        held.delete(tag);
                    }
                }
                break;

            case "write":
            case "atomic":
            case "edit":
            case "move":
            case "competing-move":
            case "remove":
            case "discard-sibling": {
                const path = step[2];
                change = op;
                keys.add("outstanding/" + Math.min(held.size, 3) + "/" + op);
                const state = paths.get(path) ?? {
                    birth: window,
                    moves: 0,
                    restarts
                };

                if (op === "edit") {
                    const fields = edits.get(path) ?? new Map<string, string>();

                    for (const [field, author] of fields) {
                        if (author !== actor) {
                            const shape = path.endsWith(".markdown")
                                ? "structured"
                                : "plain";
                            const kind =
                                field === step[3]
                                    ? "same-field"
                                    : "different-fields";
                            keys.add("merge/" + shape + "/" + kind);
                        }
                    }

                    fields.set(step[3], actor);
                    edits.set(path, fields);
                }

                if (op === "move") {
                    // Carry the histories of descendants through a directory
                    // move so later edits count against the original files.
                    for (const [child, history] of [...paths]) {
                        if (child.startsWith(path + "/")) {
                            paths.delete(child);
                            history.moves++;
                            paths.set(
                                step[3] + child.slice(path.length),
                                history
                            );
                        }
                    }

                    paths.delete(path);
                    state.moves++;
                    paths.set(step[3], state);
                } else if (op === "remove") {
                    paths.delete(path);
                } else if (
                    op !== "discard-sibling" &&
                    op !== "competing-move"
                ) {
                    paths.set(path, state);
                }

                const age = window - state.birth;
                keys.add(
                    "age/" +
                        (age > 4 ? "5+" : age) +
                        "/moves/" +
                        Math.min(3, state.moves) +
                        "/restarts/" +
                        Math.min(3, restarts - state.restarts) +
                        "/" +
                        op
                );
                const authors = writers.get(path) ?? new Set<string>();
                authors.add(actor);
                writers.set(path, authors);

                if (authors.size >= 2) {
                    keys.add(
                        "writers/" +
                            Math.min(authors.size, 4) +
                            "/" +
                            (path.endsWith(".bin")
                                ? "binary"
                                : "text-extension")
                    );
                }
                break;
            }

            case "revisions":
                keys.add("orders/" + step[2].length);
                break;

            case "delta":
            case "quiet":
            case "settle":
                if (op === "settle" && actor !== undefined) {
                    keys.add("settle/partial");
                    break;
                }

                edits.clear();
                change = "settled";
                window++;
                writers.clear();
                break;
        }
    }

    return keys;
}

function boundary(label: string) {
    if (label.startsWith("native:")) {
        return label.split(":", 2).join(":");
    }

    return label.split(" ").slice(0, 3).join(" ");
}
