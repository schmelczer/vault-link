import type { Step } from "./types.ts";

type Pick = (n: number) => number;

// Keep a pool of previously synchronized binary documents. Every transition
// updates the pool by user intent, never by reading the implementation's output.
export class VaultProgram {
    private readonly live = new Set<string>();
    private readonly deleted: string[] = [];

    remember(path: string) {
        this.live.add(path);
    }

    next(
        pick: Pick,
        a: string,
        b: string,
        round: number,
        peer?: string
    ): Step[] {
        const paths = [...this.live];
        const path = paths[pick(paths.length)];
        const folder = "projects/" + pick(3);
        const fresh = folder + "/item-" + round + ".bin";
        const value = "save " + round;
        const choice = pick(7);

        if (!path || choice === 0) {
            const created =
                this.deleted.length && pick(2)
                    ? this.deleted.splice(pick(this.deleted.length), 1)[0]!
                    : fresh;
            this.live.add(created);

            return [
                ["write", a, created, value],
                ["notify", a, created],
                ["delta", 1]
            ];
        }

        if (choice === 1) {
            this.live.delete(path);
            this.deleted.push(path);

            return [
                ["remove", b, path],
                ["notify", b, path],
                ["delta", 1]
            ];
        }

        if (choice === 2 || choice === 3) {
            this.live.delete(path);
            this.live.add(fresh);
            this.deleted.push(path);

            if (choice === 2) {
                return [
                    ["move", a, path, fresh],
                    ["notify", a, fresh, path],
                    ["delta", 1]
                ];
            }

            return [
                ["kill", b],
                ["move", a, path, fresh],
                ["competing-move", b, path, fresh + ".other", fresh],
                ["notify", a, fresh, path],
                ["settle", [a]],
                ["start", b],
                ["quiet"]
            ];
        }

        if (choice === 4) {
            const rival = value + " offline";
            const steps: Step[] = [
                ["kill", b],
                ["write", a, path, value],
                ["notify", a, path],
                ["settle", [a]],
                ["write", b, path, rival],
                ["protect", b, path],
                ["start", b],
                ["delta", 1]
            ];

            if (peer) {
                steps.push(
                    ["kill", peer],
                    ["atomic", peer, path, value + " pending"],
                    ["protect", peer, path]
                );
            }

            steps.push(["discard-sibling", a, path, rival]);

            if (peer) {
                steps.push(["settle", [a]], ["start", peer], ["delta", 1]);
            } else {
                steps.push(["delta", 1]);
            }

            return steps;
        }

        const drafts = [value, value + " reviewed", value + " ready"];
        if (pick(2)) {
            drafts.push(value);
        }

        return [
            ["kill", a],
            ...drafts.map(
                (draft): Step => [pick(2) ? "atomic" : "write", a, path, draft]
            ),
            ["protect", a, path],
            ["settle", [b]],
            ["start", a],
            ["delta", 1]
        ];
    }
}

export function timedEdit(
    pick: Pick,
    a: string,
    b: string,
    root: string,
    streaming: boolean
): Step[] {
    // Buffered requests expire after 30 seconds. CLI streaming requests
    // have a separate 30-minute minimum even for a small file.
    const deadline = streaming ? 30 * 60_000 : 30_000;
    const path = root + "/timed.md";
    const gate = root + "-timeout";
    const end = 1 + pick(4);

    return [
        ["kill", a],
        ["freeze", a],
        ["start", a],
        ["settle"],
        ["arm", a, gate, "after http PUT documents/* 200", "defer"],
        ["write", a, path, "first"],
        ["notify", a, path],
        ["hit", gate],
        ["prepared", gate],
        ["status", a, path, "pending"],
        ["tick", a, deadline - 1],
        ["atomic", a, path, "second"],
        ["protect", a, path],
        ["arm", a, gate + "-abort", "abort http PUT documents/*", "hold"],
        ["begin", gate + "-tick", ["tick", a, pick(2) ? 1 : 2]],
        ["hit", gate + "-abort"],
        ["release", gate + "-abort"],
        ["end", gate + "-tick"],
        ["release", gate],
        ["kill", a],
        ["start", a],
        ["revisions", path, [["first", "second"]]],
        ["delta", 2],
        ["status", a, path, "UP_TO_DATE"],
        ["cursor", a, { [path]: [{ start: 0, end }] }],
        ["presence", b, path, [0, end]],
        ["kill", a],
        ["presence", b, path, "absent"],
        ["freeze", a],
        ["start", a],
        ["quiet"],
        ["tick", a, 60000 + pick(30001)],
        ["quiet"],
        ["tick", a, 60000],
        ["quiet"],
        ["tick", a, 60000],
        ["quiet"],
        ["reload", a]
    ];
}

// Hold the sender's next scan on the common base. An older selection arrives
// after the observer edits the note, then the same path gets a new identity.
export function cursorReuse(a: string, b: string, root: string): Step[] {
    const path = root + "/selection.md";
    const scan = root + "-scan";
    const message = root + "-selection";

    return [
        ["write", b, path, "A🌿B"],
        ["notify", b, path],
        ["delta", 1],
        ["arm", a, scan, "after http GET vault-snapshot *", "defer"],
        ["notify", a, path],
        ["hit", scan],
        ["arm", b, message, "before ws receive cursorPositions", "defer"],
        ["cursor", a, { [path]: [{ start: 1, end: 3 }] }],
        ["hit", message],
        ["atomic", b, path, "new text"],
        ["notify", b, path],
        ["settle", [b]],
        ["release", message],
        ["presence", b, path, "stale"],
        ["remove", b, path],
        ["notify", b, path],
        ["settle", [b]],
        ["write", b, path, "x"],
        ["notify", b, path],
        ["settle", [b]],
        ["presence", b, path, "absent"],
        ["cursor", a, {}],
        ["release", scan],
        ["settle"]
    ];
}

// Move a whole subtree twice while a reader is recovering its first move.
// Keep new edits in the intermediate directory private until the final name.
export function interruptedTree(a: string, b: string, root: string): Step[] {
    const src = root + "/inbox";
    const mid = root + "/working";
    const dest = root + "/published";
    const note = "/readme.md";
    const tag = root + "-moving";

    return [
        ["write", b, src + note, root + " note"],
        ["notify", b, src],
        ["delta", 1],
        ["arm", a, tag, "native:unlinked:" + src + note + "->*", "hold"],
        ["move", b, src, mid],
        ["notify", b, mid, src],
        ["hit", tag],
        ["kill", a],
        ["settings", b, { ignorePatterns: [mid + "/drafts"] }],
        ["write", b, mid + "/drafts/new.md", root + " edited during recovery"],
        ["notify", b, mid],
        ["settle", [b]],
        ["status", b, mid + "/drafts/new.md", "EXCLUDED"],
        ["kill", b],
        ["move", b, mid, dest],
        ["start", a],
        ["start", b],
        ["settings", b, { ignorePatterns: [] }],
        ["notify", b, dest, mid],
        ["delta", 2]
    ];
}
