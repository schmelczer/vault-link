import type { Scenario, Step } from "./types.ts";

export function* adapterCuts(): Generator<[string, Scenario]> {
    const note = "note.bin";
    const setup: Step[] = [
        ["write", "A", note, "base"],
        ["start", "A"],
        ["start", "B"],
        ["settle"]
    ];
    const recover: Step[] = [
        ["hit", "cut"],
        ["kill", "A"],
        ["start", "A"],
        ["start", "Fresh"],
        ["settle"],
        ["events", 2],
        ["quiet"]
    ];

    for (const point of [
        "sqlite-doc",
        "sqlite-before-commit",
        "sqlite-after-commit",
        "log-appended",
        "log-synced"
    ]) {
        for (const nth of [1, 2]) {
            yield [
                point + "-" + nth,
                {
                    version: 1,
                    cli: point.startsWith("sqlite") ? ["A"] : ["B"],
                    steps: [
                        ...setup,
                        ["arm", "A", "cut", "native:" + point, "hold", nth],
                        ["write", "A", note, "new contents"],
                        ["protect", "A", note],
                        ["notify", "A", note],
                        ...recover
                    ]
                }
            ];
        }
    }

    // A settings update switches log generations without first filling 256 KiB.
    for (const point of [
        "log-renamed",
        "log-ready",
        "before-snapshot",
        "after-snapshot"
    ]) {
        yield [
            point,
            {
                version: 1,
                steps: [
                    ...setup,
                    ["arm", "A", "cut", "native:" + point, "hold"],
                    [
                        "begin",
                        "rotate",
                        ["settings", "A", { networkRetryIntervalMs: 213 }]
                    ],
                    ["hit", "cut"],
                    ["kill", "A"],
                    ["end", "rotate", "worker exited"],
                    ["write", "A", note, "after rotation"],
                    ["start", "A"],
                    ["start", "Fresh"],
                    ["delta", 1],
                    ["quiet"]
                ]
            }
        ];
    }

    for (const phase of ["replace", "unlink"]) {
        const edit: Step =
            phase === "replace"
                ? ["write", "B", note, "remote"]
                : ["remove", "B", note];

        yield [
            "held-" + phase,
            {
                version: 1,
                cli: ["A"],
                steps: [
                    ...setup,
                    [
                        "arm",
                        "A",
                        "validated",
                        "native:validated-" + phase + ":" + note,
                        "hold"
                    ],
                    [
                        "arm",
                        "A",
                        "held",
                        "native:held-" + phase + ":" + note,
                        "hold"
                    ],
                    edit,
                    ["notify", "B", note],
                    ["hit", "validated"],
                    ["atomic", "A", note, "editor save"],
                    ["protect", "A", note],
                    ["release", "validated"],
                    ["hit", "held"],
                    ["kill", "A"],
                    ["start", "A"],
                    ["start", "Fresh"],
                    ["settle"],
                    ["quiet"]
                ]
            }
        ];
    }

    const large = "a".repeat(196609);

    for (const nth of [1, 2]) {
        yield [
            "upload-" + nth,
            {
                version: 1,
                cli: ["A"],
                steps: [
                    ...setup,
                    [
                        "arm",
                        "A",
                        "request",
                        "before http PUT documents/*",
                        "defer"
                    ],
                    ["write", "A", note, large],
                    ["notify", "A", note],
                    ["hit", "request"],
                    ["prepared", "request"],
                    [
                        "arm",
                        "A",
                        "chunk",
                        "native:stream-read:" + note,
                        "hold",
                        nth
                    ],
                    ["release", "request"],
                    ["hit", "chunk"],
                    ["kill", "A"],
                    ["atomic", "A", note, "saved after interruption"],
                    ["protect", "A", note],
                    ["start", "A"],
                    ["start", "Fresh"],
                    ["delta", 1],
                    ["quiet"]
                ]
            }
        ];
    }

    // Capture moves the original out of the visible namespace. Installation
    // makes the new bytes visible before the write receipt is acknowledged.
    const downloadCuts: [string, Record<string, string>][] = [
        ["native:download-chunk", { [note]: "base" }],
        ["native:archived:" + note, { [note]: "base" }],
        ["native:validated-replace:" + note, { [note]: "base" }],
        ["native:captured:" + note, {}],
        ["native:installed:" + note, { [note]: large }]
    ];

    for (const [point, visible] of downloadCuts) {
        yield [
            "download-" + point.split(":")[1],
            {
                version: 1,
                cli: ["A"],
                steps: [
                    ...setup,
                    ["arm", "A", "cut", point, "hold"],
                    ["write", "B", note, large],
                    ["notify", "B", note],
                    ["hit", "cut"],
                    ["checkpoint", "A"],
                    ["disk", "A", visible],
                    ...recover.slice(1)
                ]
            }
        ];
    }

    for (const point of ["before metadata save", "after metadata save"]) {
        const arm: Step = ["arm", "A", "cut", point, "hold"];

        yield [
            "ignore-" + point.split(" ")[0],
            {
                version: 1,
                cli: ["A"],
                steps: [
                    ...setup,
                    ["settings", "A", { ignorePatterns: ["hidden"] }],
                    ["write", "A", "hidden/x.md", "private draft"],
                    ["notify", "A", "hidden/x.md"],
                    ["quiet"],
                    ["status", "A", "hidden/x.md", "EXCLUDED"],
                    ["protect", "A", "hidden/x.md"],
                    arm,
                    [
                        "begin",
                        "rules",
                        ["settings", "A", { ignorePatterns: [] }]
                    ],
                    ["hit", "cut"],
                    ["kill", "A"],
                    ["end", "rules", "worker exited"],
                    ["start", "A"],
                    ["idle", "A"],
                    ["settings", "A", { ignorePatterns: [] }],
                    ["notify", "A", "hidden/x.md"],
                    ["start", "Fresh"],
                    ["delta", 1],
                    ["quiet"]
                ]
            }
        ];

        yield [
            "restore-" + point.split(" ")[0],
            {
                version: 1,
                steps: [
                    ["write", "A", note, "base"],
                    ["start", "A"],
                    ["settle"],
                    ["kill", "A"],
                    ["server", "kill"],
                    ["backup", "old"],
                    ["server", "start"],
                    ["start", "A"],
                    ["settle"],
                    [
                        "arm",
                        "A",
                        "receipt",
                        "after http PUT documents/* 200",
                        "hold"
                    ],
                    ["write", "A", note, "saved across restore"],
                    ["notify", "A", note],
                    ["hit", "receipt"],
                    ["kill", "A"],
                    ["server", "kill"],
                    ["restore", "old", "branch"],
                    ["server", "start"],
                    arm,
                    ["start", "A"],
                    ...recover
                ]
            }
        ];

        yield [
            "sibling-" + point.split(" ")[0],
            {
                version: 1,
                cli: ["A"],
                steps: [
                    ...setup,
                    ["kill", "B"],
                    ["write", "A", note, "first"],
                    ["notify", "A", note],
                    ["settle", ["A"]],
                    ["write", "B", note, "second"],
                    ["start", "B"],
                    ["delta", 1],
                    arm,
                    ["discard-sibling", "A", note, "second"],
                    ["hit", "cut"],
                    ["kill", "A"],
                    ["start", "A"],
                    ["start", "Fresh"],
                    ["delta", 1],
                    ["quiet"]
                ]
            }
        ];
    }
}
