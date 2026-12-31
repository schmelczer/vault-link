import { interleavings } from "./races.ts";
import type { ClientAction, Step } from "./types.ts";

type PickIndex = (n: number) => number;

// A receipt remains outstanding while the next rounds mutate a second
// replica's private tree. Paths are chosen from the current tree, so the
// next operation can undo, replace or move the result of an earlier round.
export function pendingRounds(
    pick: PickIndex,
    a: string,
    b: string,
    root: string,
    rounds: number,
    peer?: string
): Step[] {
    const held = root + "-receipt";
    const path = root + "/journal.md";
    const original = "Opened " + root;
    const privateDir = root + "/drafts";
    const delayedCommit = pick(3) === 0;
    const boundary = delayedCommit
        ? "deliver http PUT documents/*"
        : "after http PUT documents/* 200";
    const steps: Step[] = [
        ["settings", b, { ignorePatterns: [privateDir] }],
        ["network", b, "offline"],
        ["arm", a, held, boundary, "defer"],
        ["write", a, path, original],
        ["notify", a, path],
        ["hit", held],
        ["prepared", held],
        ["status", a, path, "pending"],
        ["protect", a, path]
    ];

    const paths: string[] = [];
    let previous = original;
    const second = root + "-peer";
    const indexPath = root + "/index.md";
    const index = (revision: number) => root + " index " + revision;

    if (peer) {
        steps.push(
            ["arm", peer, second, "after http PUT documents/* 200", "defer"],
            ["write", peer, indexPath, index(0)],
            ["notify", peer, indexPath],
            ["hit", second],
            ["prepared", second],
            ["status", peer, indexPath, "pending"],
            ["protect", peer, indexPath]
        );
    }

    for (let i = 0; i < rounds; i++) {
        const dir = pick(2) ? privateDir : root + "/public";
        const next = dir + "/day " + i + "/箋.md";
        const slot = paths.length ? pick(paths.length) : 0;
        const existing = paths[slot];
        const body = root + " entry " + i + " 🌿";

        switch (existing ? pick(5) : 0) {
            case 0:
                paths.push(next);
                steps.push(["write", b, next, body], ["notify", b, next]);
                break;

            case 1:
                paths[slot] = next;
                steps.push(
                    ["move", b, existing!, next],
                    ["notify", b, next, existing!]
                );
                break;

            case 2:
                paths.splice(slot, 1);
                steps.push(["remove", b, existing!], ["notify", b, existing!]);
                break;

            default:
                steps.push(
                    ["atomic", b, existing!, body],
                    ["notify", b, existing!]
                );
        }

        const replacement =
            i > 0 && pick(3) === 0 ? original : body + " revised";
        steps.push(
            ["edit", a, path, previous, replacement],
            ["notify", a, path]
        );
        previous = replacement;

        if (peer) {
            steps.push(
                ["atomic", peer, indexPath, index(i + 1)],
                ["notify", peer, indexPath]
            );
        }

        if (pick(2)) {
            steps.push(["cursor", a, { [path]: [{ start: 0, end: 3 }] }]);
        }
    }

    const collision = !delayedCommit && pick(2) === 1;

    if (collision) {
        // B has never seen A's accepted creation. Resolve the independent
        // creation while A still has newer local edits and an open receipt.
        steps.push(
            ["write", b, path, "Independent " + root],
            ["notify", b, path]
        );
    }

    steps.push(["cursor", a, {}], ["network", b, "online"]);

    const restart = pick(2) === 1;

    const finish: Step[] = restart
        ? [
              ["kill", a],
              ["start", a]
          ]
        : [["release", held]];

    if (peer) {
        const recover: Step[] = pick(2)
            ? [
                  ["kill", peer],
                  ["start", peer]
              ]
            : [["release", second]];
        steps.push(["revisions", indexPath, [[index(0), index(rounds)]]]);

        if (pick(2)) {
            finish.unshift(...recover);
        } else {
            finish.push(...recover);
        }
    }

    steps.push(
        ...finish,
        ["settings", b, { ignorePatterns: [] }],
        ["notify", b, root]
    );

    if (!collision) {
        // The worker cannot have observed any of the intervening saves.
        // A late streamed request can abort if its source has been replaced.
        const committed =
            previous === original ? [original] : [original, previous];
        const sequences = delayedCommit
            ? restart
                ? [[previous]]
                : [[previous], committed]
            : [committed];

        steps.push(["revisions", path, sequences]);
    }

    return steps;
}

// Compute the whole document directly from the chosen fields. A missing or
// duplicated paragraph, broken delimiter or changed untouched byte must fail
// even if both the client and the generic merge model use the same library.
export function concurrentEdits(
    pick: PickIndex,
    writers: string[],
    root: string
): Step[] {
    const kind = pick(5);
    const binary = kind < 2;
    const extension = kind === 0 ? ".bin" : kind === 1 ? ".md" : ".markdown";
    const path = root + "/project/notes" + extension;
    const eol = pick(2) ? "\n" : "\r\n";
    const fields = ["draft", "home", "pending"];
    const replacements = [
        pick(2) ? "ready" : "review",
        pick(2) ? "資料" : "🧭",
        pick(2) ? "complete" : "done"
    ];
    const overlap = kind === 4;

    if (overlap) {
        // Competing single replacements have no interior shared scalars.
        fields[0] = "old";
        replacements[0] = "amber";
        replacements[1] = "green";
    }

    const render = (values: string[]) =>
        [
            "---",
            "status: " + values[0],
            "---",
            "",
            "## " + root,
            "",
            "Repeated paragraph 🌱",
            "",
            "[Details](" + values[1] + ".md)",
            "",
            "Repeated paragraph 🌱",
            "",
            "| item | state |",
            "| --- | --- |",
            "| tea | " + values[2] + " |",
            "",
            "```ts",
            "const count = 3",
            "```",
            ""
        ].join(eol);

    const padding = kind === 1 ? "é".repeat(8192) : "";
    const base = binary ? padding + root : render(fields);
    const steps: Step[] = [
        ["write", writers[0]!, path, base],
        ["notify", writers[0]!, path],
        ["settle"]
    ];

    // Stop discovery before editing to pin every author to this base.
    for (const writer of writers) {
        steps.push(["kill", writer]);
    }

    const merged = (mask: number) => {
        const result = fields.slice();

        for (const i of writers.keys()) {
            if (mask & (1 << i)) {
                if (overlap && i === 1) {
                    result[0] = mask & 1 ? "amber green" : "green";
                } else {
                    result[i] = replacements[i]!;
                }
            }
        }

        return render(result);
    };

    for (const [i, actor] of writers.entries()) {
        if (binary) {
            steps.push(["write", actor, path, base + "/" + actor]);
        } else {
            steps.push([
                "edit",
                actor,
                path,
                fields[overlap && i === 1 ? 0 : i]!,
                replacements[i]!
            ]);
        }
    }

    if (!binary) {
        const all = (1 << writers.length) - 1;

        // The first two accepted authors need not be the first two in the trace.
        for (let mask = 1; mask < all; mask++) {
            if (mask & (mask - 1)) {
                steps.push([
                    "allow",
                    path,
                    merged(mask),
                    writers.filter((_, i) => mask & (1 << i))
                ]);
            }
        }

        const orders =
            overlap && writers.length === 3
                ? [
                      [1, 2, 4],
                      [2, 1, 4]
                  ]
                : interleavings(writers.map((_, i) => [1 << i]));
        const sequences = Array.from(orders, (order) => {
            let mask = 0;

            return order.map((bit) => {
                mask |= bit;
                return merged(mask);
            });
        });

        steps.push(
            ["revisions", path, sequences],
            ["expect", path, merged(all)]
        );
    }

    if (overlap && writers.length === 3) {
        // Keep the third author on the initial base while the two competing
        // replacements resolve. An already merged pair is a single range.
        steps.push(
            [
                "parallel",
                writers
                    .slice(0, 2)
                    .map((actor): ClientAction => ["start", actor])
            ],
            ["idle", writers[0]!],
            ["idle", writers[1]!],
            ["start", writers[2]!]
        );
    } else {
        steps.push([
            "parallel",
            writers.map((actor): ClientAction => ["start", actor])
        ]);
    }

    return steps;
}

export function moveTree(
    a: string,
    b: string,
    root: string,
    replaceFiles: boolean
): Step[] {
    const dir = root + "/old";
    const dest = root + "/archive/新";
    const steps: Step[] = [["kill", a]];

    const files = [
        ["index.md", root],
        ["nested/empty.md", ""],
        ["a.bin", root + " duplicate"],
        ["nested/b.bin", root + " duplicate"]
    ] as const;

    for (const [name, value] of files) {
        steps.push(["write", a, dir + "/" + name, value]);
    }

    steps.push(["start", a], ["settle"], ["kill", b]);

    if (replaceFiles) {
        // Keep the bytes identical but remove all native identity evidence.
        for (const [name, value] of files) {
            steps.push(["atomic", b, dir + "/" + name, value]);
        }
    }

    steps.push(
        ["move", b, dir, dest],
        ["write", a, root + "/new.md", "while moving"],
        ["notify", a, root + "/new.md"],
        ["start", b]
    );

    return steps;
}

// Both devices already joined the vault before creating colliding names.
// Keep the winner's receipt outstanding until the other device rejoins.
export function namespaceRace(
    pick: PickIndex,
    a: string,
    b: string,
    root: string
): Step[] {
    const directory = root + "/Notes";
    const pairs = [
        [directory, directory + "/nested/one.md"],
        [directory + "/nested/two.md", directory],
        [directory + "/three.md", root + "/notes/four.md"],
        [directory + "/Readme.md", directory + "/README.md"]
    ] as const;
    const [winner, local] = pairs[pick(pairs.length)]!;
    const held = root + "-first";
    const finish: Step[] = pick(2)
        ? [
              ["kill", a],
              ["start", a]
          ]
        : [["release", held]];

    return [
        ["kill", b],
        ["write", b, local, root + " draft"],
        ["arm", a, held, "after http PUT documents/* 200", "defer"],
        ["write", a, winner, root + " accepted"],
        ["notify", a, winner],
        ["hit", held],
        ["prepared", held],
        ["atomic", b, local, root + " local"],
        ["displaced", local, winner],
        ["start", b],
        ...finish
    ];
}

// The CLI has already started streaming the first buffer. A second user save
// and a peer's publication race the remaining reads and the upload retry.
export function streamingEdit(
    pick: PickIndex,
    writer: string,
    peer: string,
    root: string
): Step[] {
    const path = root + "/assets/image.bin";
    const note = root + "/caption.md";
    const size = 65537 + pick(65536);
    const put = root + "-stream";
    const chunk = root + "-chunk";
    const replacement = "b".repeat(size);

    return [
        ["arm", writer, put, "before http PUT documents/*", "defer"],
        ["write", writer, path, "a".repeat(size)],
        ["notify", writer, path],
        ["hit", put],
        ["prepared", put],
        ["arm", writer, chunk, "native:stream-read:" + path, "hold"],
        ["release", put],
        ["hit", chunk],
        ["atomic", peer, note, root + " caption"],
        ["notify", peer, note],
        [pick(2) ? "atomic" : "write", writer, path, replacement],
        ["protect", writer, path],
        ["release", chunk],
        ["notify", writer, path],
        ["revisions", path, [[replacement]]]
    ];
}

// A save before staging can still merge against the shared base. A save
// after validation must survive even if the destructive operation resumes.
export function editDuringApply(
    pick: PickIndex,
    a: string,
    b: string,
    root: string
): Step[] {
    if (pick(3) === 0) {
        const note = root + "/title.md";
        const tag = root + "-read";
        const base = pick(2) ? "paper" : "draft";
        const prefix = pick(2) ? "pre" : "new";
        const suffix = pick(2) ? "book" : "s";
        const remote = base + suffix;
        const merged = prefix + base + suffix;

        // The two additions touch opposite ends of one word. A word-level
        // diff can duplicate the base, so spell out both committed versions.
        return [
            ["write", a, note, base],
            ["notify", a, note],
            ["settle"],
            ["arm", a, tag, "native:text-read:" + note, "hold"],
            ["edit", b, note, base, remote],
            ["notify", b, note],
            ["hit", tag],
            ["edit", a, note, base, prefix + base],
            ["expect", note, merged],
            ["revisions", note, [[remote, merged]]],
            ["release", tag],
            ["notify", a, note]
        ];
    }

    const path = root + "/image.bin";
    const replace = pick(2) === 1;
    const tag = root + "-validated";
    const phase = replace ? "replace" : "unlink";
    const remote: Step = replace
        ? ["write", b, path, root + " remote"]
        : ["remove", b, path];

    return [
        ["write", a, path, root + " initial"],
        ["notify", a, path],
        ["settle"],
        ["arm", a, tag, "native:validated-" + phase + ":" + path, "hold"],
        remote,
        ["notify", b, path],
        ["hit", tag],
        [
            pick(2) ? "write" : "atomic",
            a,
            path,
            root + " saved during " + phase
        ],
        ["protect", a, path],
        ["release", tag],
        ["notify", a, path]
    ];
}

// The two files are indistinguishable by content. One editor keeps working
// under the old directory name while its peer moves both native objects and
// changes the other one. Each edit must follow the correct identity.
export function partitionedMove(
    pick: PickIndex,
    a: string,
    b: string,
    root: string
): Step[] {
    const dir = root + "/incoming";
    const target = root + "/archive/箱";
    const files = ["/first.bin", "/nested/last.bin"];
    const first = pick(2);
    const left = files[first]!;
    const right = files[1 - first]!;
    const body = root + " copy";
    const writers = pick(2) ? [a, b] : [b, a];

    return [
        ["kill", a],
        ["write", a, dir + left, body],
        ["write", a, dir + right, body],
        ["start", a],
        ["settle"],
        ["kill", a],
        ["kill", b],
        ["write", a, dir + left, body + " edited offline"],
        ["move", b, dir, target],
        ["write", b, target + right, body + " edited after move"],
        ["parallel", writers.map((actor): ClientAction => ["start", actor])]
    ];
}
