import assert from "node:assert/strict";
import { endurance } from "./campaigns.ts";
import type { Scenario, Step } from "./types.ts";

export type Mutation = {
    label: string;
    expected: RegExp;
    trace: Scenario;
} & (
    | { layer?: never; original: string; replacement: string }
    | { layer: "network" | "server response" | "persistence" | "filesystem" }
);

export const adapterVariant = "frontend/sync-fuzz/variant.json";

const path = "note.md";
const start: Step[] = [
    ["write", "A", path, "hello"],
    ["start", "A"],
    ["start", "B"],
    ["settle"]
];

const pending: Scenario = {
    version: 1,
    cli: ["A"],
    steps: [
        ...start,
        ["arm", "A", "put", "before http PUT documents/*", "defer"],
        ["write", "A", path, "hello again"],
        ["notify", "A", path],
        ["hit", "put"],
        ["prepared", "put"],
        ["status", "A", path, "pending"],
        ["release", "put"],
        ["delta", 1],
        ["quiet"]
    ]
};

const merge: Scenario = {
    version: 1,
    steps: [
        ...start,
        ["kill", "A"],
        ["edit", "B", path, "hello", "hello world"],
        ["notify", "B", path],
        ["settle", ["B"]],
        ["edit", "A", path, "hello", "say hello"],
        ["start", "A"],
        ["settle"]
    ]
};

const cursor: Scenario = {
    version: 1,
    steps: [
        ...start,
        ["cursor", "A", { [path]: [{ start: 0, end: 4 }] }],
        ["presence", "B", path, [0, 4]],
        ["quiet"]
    ]
};

export const mutations: Mutation[] = [
    {
        label: "inconsistent-snapshot",
        layer: "server response",
        trace: { version: 1, steps: [...start, ["start", "Fresh"], ["quiet"]] },
        expected: /incorrect delivered snapshot/
    },
    {
        label: "lost-checkpoint-row",
        layer: "persistence",
        trace: { version: 1, audit: true, steps: start },
        expected: /checkpoint replay disagrees with save/
    },
    {
        label: "partial-publication",
        layer: "filesystem",
        trace: {
            version: 1,
            steps: [
                ["write", "A", path, "hello"],
                ["start", "A"],
                ["settle"],
                [
                    "arm",
                    "B",
                    "published",
                    "after fs writeIfUnchanged note.md",
                    "hold"
                ],
                ["start", "B"],
                ["hit", "published"],
                ["disk", "B", { "note.md": "hello" }],
                ["release", "published"],
                ["quiet"]
            ]
        },
        expected: /B: bytes of note.md/
    },
    {
        label: "unseen-merge",
        layer: "network",
        expected: /unseen upload by B/,
        trace: {
            version: 1,
            steps: [
                ...start,
                ["arm", "A", "private", "before http PUT documents/*", "defer"],
                ["edit", "A", path, "hello", "say hello"],
                ["notify", "A", path],
                ["hit", "private"],
                ["edit", "B", path, "hello", "hello world"],
                ["expect", path, "say hello world"],
                ["notify", "B", path],
                ["idle", "B"],
                ["release", "private"],
                ["delta", 2],
                ["quiet"]
            ]
        }
    },
    {
        label: "wrong-parent",
        layer: "network",
        expected: /durable receipt differs from pending upload/,
        trace: pending
    },
    {
        label: "wrong-identity",
        layer: "network",
        expected: /request was not durable before delivery/,
        trace: pending
    },
    {
        label: "forget-before-send",
        original: "journal.setOperation(id, receipt);",
        replacement: "journal.setOperation(id, undefined);",
        expected: /request was not durable before delivery/,
        trace: pending
    },
    {
        label: "stale-base",
        original: "const text = mergeChanges(original, localText, remoteText);",
        replacement: 'const text = mergeChanges("", localText, remoteText);',
        expected: /unauthored upload/,
        trace: merge
    },
    {
        label: "delete-as-rename",
        layer: "network",
        expected: /unauthored rename to resurrected.md/,
        trace: endurance(42, 1)
    },
    {
        label: "cursor-owner",
        original: "visible.push({ userName, deviceId, documentsWithCursors });",
        replacement:
            'visible.push({ userName, deviceId: "wrong", documentsWithCursors });',
        expected: /wrong cursor owner/,
        trace: cursor
    },
    {
        label: "wrong-session",
        layer: "network",
        expected: /wrong session device for upload/,
        trace: { version: 1, steps: start }
    },
    {
        label: "foreign-save",
        layer: "network",
        expected: /unseen upload by B/,
        trace: {
            version: 1,
            steps: [
                ["start", "A"],
                ["start", "B"],
                ["settle"],
                ["arm", "A", "unsent", "before http PUT documents/*", "defer"],
                ["write", "A", "file.bin", "elsewhere"],
                ["notify", "A", "file.bin"],
                ["hit", "unsent"],
                ["write", "B", "file.bin", "local"],
                ["notify", "B", "file.bin"],
                ["idle", "B"],
                ["release", "unsent"],
                ["settle"]
            ]
        }
    },
    {
        label: "rename-bounce",
        layer: "network",
        expected: /unexplained rename new.md -> old.md/,
        trace: {
            version: 1,
            steps: [
                ["start", "A"],
                ["settle"],
                ["write", "A", "old.md", "saved"],
                ["notify", "A", "old.md"],
                ["idle", "A"],
                ["move", "A", "old.md", "new.md"],
                ["notify", "A", "new.md", "old.md"],
                ["settle"]
            ]
        }
    },
    {
        label: "repeat-read",
        layer: "network",
        expected: /repeated download without progress/,
        trace: { version: 1, steps: start }
    },
    {
        label: "restore-ancestor",
        original: "const text = mergeChanges(original, localText, remoteText);",
        replacement: "const text = original;",
        expected: /unauthored upload/,
        trace: merge
    },
    {
        label: "early-checkpoint",
        original:
            "const paths = await reconcileManifest(journal.state, manifest);",
        replacement:
            "const paths = await reconcileManifest(journal.state, manifest); journal.advance(manifest.headEventId, manifest.stateTag); await journal.commit();",
        expected: /durable head advanced before download/,
        trace: {
            version: 1,
            cli: ["B"],
            steps: [
                ...start,
                [
                    "arm",
                    "B",
                    "apply",
                    "native:validated-replace:" + path,
                    "hold"
                ],
                ["write", "A", path, "remote"],
                ["notify", "A", path],
                ["hit", "apply"],
                ["checkpoint", "B"],
                ["disk", "B", { [path]: "hello" }],
                ["release", "apply"],
                ["delta", 1],
                ["quiet"]
            ]
        }
    },
    {
        label: "overwrite-binary",
        original: 'return { kind: "preserve", expected: local };',
        replacement:
            'return { kind: "replace", expected: local, replacement: await remote.read() };',
        expected: /no recoverable copy of protected edit/,
        trace: {
            version: 1,
            steps: [
                ["write", "A", "x.bin", "base"],
                ["start", "A"],
                ["start", "B"],
                ["settle"],
                ["kill", "A"],
                ["write", "B", "x.bin", "accepted"],
                ["notify", "B", "x.bin"],
                ["settle", ["B"]],
                ["write", "A", "x.bin", "local"],
                ["start", "A"],
                ["idle", "A"],
                ["delta", 1],
                ["quiet"]
            ]
        }
    },
    {
        label: "premature-success",
        original: 'return "SYNCING" /* SYNCING */;',
        replacement: 'return "UP_TO_DATE";',
        expected: /unresolved upload reported UP_TO_DATE/,
        trace: pending
    },
    {
        label: "missing-receipt",
        layer: "persistence",
        expected: /request was not durable before delivery/,
        trace: pending
    },
    {
        label: "wrong-receipt-path",
        layer: "persistence",
        expected: /durable receipt differs from pending upload/,
        trace: pending
    },
    {
        label: "duplicate-paragraph",
        original: "const text = mergeChanges(original, localText, remoteText);",
        replacement:
            "const text = mergeChanges(original, localText, remoteText) + original;",
        expected: /unauthored upload/,
        trace: merge
    },
    {
        label: "truncated-upload",
        layer: "network",
        expected: /unauthored upload/,
        trace: merge
    },
    {
        label: "cursor-offset",
        original:
            "return { start: Math.min(start, end), end: Math.max(start, end) };",
        replacement:
            "return { start: Math.min(start, end), end: Math.max(start, end) + 1 };",
        expected: /wrong cursor selection/,
        trace: cursor
    }
];

// Adapter faults select a behavior in the archived worker. Only internal
// algorithm defects require changing a statement in the replay bundle.
export function mutate(source: Buffer, defect: Mutation) {
    if (defect.layer) {
        assert.equal(
            JSON.parse(source.toString()).label,
            "",
            "expected control variant"
        );

        return Buffer.from(JSON.stringify({ label: defect.label }));
    }

    const text = source.toString();
    const parts = text.split(defect.original);

    assert.equal(
        parts.length,
        2,
        "expected one mutation site for " + defect.label
    );

    return Buffer.from(
        parts.join("process.send({mutation:true}); " + defect.replacement)
    );
}
