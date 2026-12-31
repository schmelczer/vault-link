import type { ClientAction, Scenario, Step } from "./types.ts";
import { interleavings } from "./races.ts";

// Generate a document from fields. Render the expected histories by applying
// field assignments, independently of both text reconciliation algorithms.
export function documentEdits(
    pick: (n: number) => number,
    writers: string[],
    root: string
): Step[] {
    const path = root + "/journal.markdown";
    const eol = pick(2) ? "\r\n" : "\n";
    const slots = [
        ["---", 'title: "@title"', "---"],
        ["## @heading"],
        ["- [ ] @item", "- [x] unchanged"],
        ["[open](@target.md)"],
        ["| key | value |", "| --- | --- |", "| name | @cell |"],
        ["```txt", "@line", "```"]
    ];
    const keys = ["title", "heading", "item", "target", "cell", "line"];
    const chosen = [...keys];
    const fields = writers.map((_, i) => ({
        key: chosen.splice(pick(chosen.length), 1)[0]!,
        value: ["編集", "e\u0301", "🍋", "revised"][pick(4)] + "-" + i
    }));
    const repeat = ["same line", "重複 🌿", "x x x"][pick(3)]!;
    // A single save can span a peer's edit. Assign a second disjoint
    // field to each writer without exposing a half-finished revision.
    const paired = pick(2) === 1;
    const second = paired
        ? writers.map(() => chosen.splice(pick(chosen.length), 1)[0]!)
        : [];

    function render(mask: number) {
        const values = new Map(keys.map((key) => [key, "base-" + key]));

        for (const [i, { key, value }] of fields.entries()) {
            if (mask & (1 << i)) {
                values.set(key, value);

                const other = second[i];
                if (other) {
                    values.set(other, "also-" + value);
                }
            }
        }

        return (
            slots
                .map((lines) => lines.join(eol))
                .join(eol + eol + repeat + eol + eol)
                .replace(/@([a-z]+)/gu, (_, key: string) => values.get(key)!) +
            eol
        );
    }

    const steps: Step[] = [
        ["write", writers[0]!, path, render(0)],
        ["notify", writers[0]!, path],
        ["delta", 1]
    ];

    for (const actor of writers) {
        steps.push(["kill", actor]);
    }

    for (const [i, actor] of writers.entries()) {
        if (paired) {
            steps.push(["atomic", actor, path, render(1 << i)]);
        } else {
            steps.push([
                "edit",
                actor,
                path,
                "base-" + fields[i]!.key,
                fields[i]!.value
            ]);
        }
    }

    const orders = interleavings(writers.map((_, i) => [1 << i]));
    const revisions = Array.from(orders, (order) => {
        let mask = 0;

        return order.map((bit) => {
            mask |= bit;
            return render(mask);
        });
    });

    const complete = (1 << writers.length) - 1;

    for (let mask = 1; mask < complete; mask++) {
        if (mask & (mask - 1)) {
            steps.push([
                "allow",
                path,
                render(mask),
                writers.filter((_, i) => mask & (1 << i))
            ]);
        }
    }

    steps.push(
        ["revisions", path, revisions],
        ["expect", path, render(complete)],
        ["parallel", writers.map((actor): ClientAction => ["start", actor])],
        ["delta", writers.length]
    );

    return steps;
}

// Keep a reader on an old base across many pages, a checkpoint rotation,
// deletions and reuse of a name. Only the writer is online during the burst.
export function lifecycle(seed: number, versions: number): Scenario {
    const path = "active.md";
    const value = (i: number) =>
        "line " + seed + "-" + i + "\n\nunchanged\n\nend";
    const deleted = Array.from({ length: 9 }, (_, i) => "past/" + i + ".bin");
    const steps: Step[] = [
        ["write", "A", path, value(0)],
        ...deleted.map((name): Step => ["write", "A", name, name]),
        ["start", "A"],
        ["start", "B"],
        ["settle"],
        ["kill", "B"],
        ["edit", "B", path, "end", "reader"],
        ["protect", "B", path]
    ];
    const revisions: string[] = [];

    for (let i = 1; i <= versions; i++) {
        const body = value(i);
        revisions.push(body);
        steps.push(
            ["atomic", "A", path, body],
            ["notify", "A", path],
            ["idle", "A"]
        );

        if (i === Math.ceil(versions / 2)) {
            steps.push(
                ["settings", "A", { networkRetryIntervalMs: 311 }],
                ["reload", "A"],
                ["idle", "A"]
            );
        }
    }

    steps.push(
        ["revisions", path, [revisions]],
        ["settle", ["A"]],
        ["kill", "A"]
    );

    for (const name of deleted) {
        steps.push(["remove", "A", name]);
    }

    steps.push(
        ["start", "A"],
        ["settle", ["A"]],
        ["write", "A", deleted[0]!, "reused"],
        ["notify", "A", deleted[0]!],
        ["settle", ["A"]],
        ["start", "B"],
        ["revisions", path, [[value(versions).replace("end", "reader")]]],
        ["delta", 1],
        ["start", "Fresh"],
        ["quiet"]
    );

    return { version: 1, idSeed: seed, cli: ["B"], steps };
}
