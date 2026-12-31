import assert from "node:assert/strict";
import { endurance } from "./campaigns.ts";
import type { Scenario, Step } from "./types.ts";

export interface Mutation {
    label: string;
    target?: string;
    layer?: "server response" | "persistence" | "filesystem";
    original: string;
    replacement: string;
    expected: RegExp;
    trace: Scenario;
}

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

const publish = "async putDocument(id, metadata, file, onProgress) {";

export const mutations: Mutation[] = [
    {
        label: "inconsistent-snapshot",
        target: "frontend/sync-fuzz/delivery.ts",
        layer: "server response",
        original: "this.observed(value);",
        replacement:
            'if (value.documents.length) value.documents[0].updatedDate="2000-01-01T00:00:00Z"; this.observed(value);',
        trace: { version: 1, steps: [...start, ["start", "Fresh"], ["quiet"]] },
        expected: /incorrect delivered snapshot/
    },
    {
        label: "lost-checkpoint-row",
        target: "frontend/sync-fuzz/worker.ts",
        layer: "persistence",
        original: "const save = persistence.save.bind(persistence);",
        replacement: `const persist = persistence.save.bind(persistence);
        const save = (data,ids) => {
            const copy=structuredClone(data);
            const id=Object.keys(copy.sync?.docs ?? {})[0];
            if(id) delete copy.sync.docs[id];
            return persist(copy,ids);
        };`,
        trace: { version: 1, audit: true, steps: start },
        expected: /checkpoint replay disagrees with save/
    },
    {
        label: "partial-publication",
        target: "frontend/sync-client/dist/node.js",
        layer: "filesystem",
        original:
            "return this.write(relative, snapshot, { expected, recordPublication });",
        replacement:
            "return this.write(relative, { ...snapshot, content: snapshot.content.slice(1) }, { expected, recordPublication });",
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
        original: "body: { metadata: JSON.stringify(upload), file }",
        replacement:
            'body: { metadata: JSON.stringify(upload), file: file?.content && new TextDecoder().decode(file.content) === "hello world" ? await toHashedSnapshot({content: new TextEncoder().encode("say hello world")}) : file }',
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
        original: "parentVersionId: receipt.parentVersion,",
        replacement: "parentVersionId: null,",
        expected: /durable receipt differs from pending upload/,
        trace: pending
    },
    {
        label: "wrong-identity",
        original: publish,
        replacement:
            publish +
            " if (metadata.parentVersionId !== null) id = crypto.randomUUID();",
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
        expected: /unauthored or excluded upload/,
        trace: merge
    },
    {
        label: "delete-as-rename",
        original: "const upload = { ...metadata, deviceId: this.deviceId };",
        replacement:
            'const upload = { ...metadata, path: metadata.path ?? "resurrected.md", deviceId: this.deviceId };',
        expected: /unauthored or excluded rename to resurrected.md/,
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
        original: "const upload = { ...metadata, deviceId: this.deviceId };",
        replacement:
            'const upload = { ...metadata, deviceId: "previous-session" };',
        expected: /wrong session device for upload/,
        trace: { version: 1, steps: start }
    },
    {
        label: "foreign-save",
        original: "body: { metadata: JSON.stringify(upload), file }",
        replacement:
            'body: { metadata: JSON.stringify(upload), file: file?.content && new TextDecoder().decode(file.content) === "local" ? await toHashedSnapshot({content: new TextEncoder().encode("elsewhere")}) : file }',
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
        original: publish,
        replacement:
            publish +
            `
            if (metadata.path === "new.md" && !file && !this.bounced) {
                this.bounced = true;
                const result = await this.putDocument(id, metadata);
                let current = result;
                for (const path of ["old.md", "new.md"]) {
                    current = await this.putDocument(id, {
                        path, parentVersionId: current.document.version,
                        requestId: crypto.randomUUID(), baseStateTag: current.stateTag
                    });
                }
                return result;
            }`,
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
        original:
            "const content = await service.getDocumentVersionContent(version, {",
        replacement:
            "for (let i = 0; i < 8; i++) await service.getDocumentVersionContent(version); const content = await service.getDocumentVersionContent(version, {",
        expected: /repeated download without progress/,
        trace: { version: 1, steps: start }
    },
    {
        label: "ignored-upload",
        original: "return this.matches(path);",
        replacement: 'return path !== "ignored.md" && this.matches(path);',
        expected: /unauthored or excluded upload at ignored.md/,
        trace: {
            version: 1,
            steps: [
                ...start,
                ["settings", "A", { ignorePatterns: ["ignored.md"] }],
                ["write", "A", "ignored.md", "excluded"],
                ["notify", "A", "ignored.md"],
                ["settle"]
            ]
        }
    },
    {
        label: "restore-ancestor",
        original: "const text = mergeChanges(original, localText, remoteText);",
        replacement: "const text = original;",
        expected: /unauthored or excluded upload/,
        trace: merge
    },
    {
        label: "early-checkpoint",
        original: "let paths = reconcileManifest(journal.state, manifest);",
        replacement:
            "let paths = reconcileManifest(journal.state, manifest); journal.advance(manifest.headEventId, stateTag); await journal.commit();",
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
        original: 'kind: clean ? "replace" : "preserve",',
        replacement: 'kind: "replace",',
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
        original: "return DocumentSyncStatus.SYNCING;",
        replacement: "return DocumentSyncStatus.UP_TO_DATE;",
        expected: /unresolved upload reported UP_TO_DATE/,
        trace: pending
    },
    {
        label: "missing-receipt",
        original: "...(operation && { operation })",
        replacement:
            '...(operation && (operation.kind !== "upload" || operation.parentVersion === null) && { operation })',
        expected: /request was not durable before delivery/,
        trace: pending
    },
    {
        label: "wrong-receipt-path",
        original: "...(operation && { operation })",
        replacement:
            '...(operation && { operation: { ...operation, path: "wrong.bin" } })',
        expected: /durable receipt differs from pending upload/,
        trace: pending
    },
    {
        label: "duplicate-paragraph",
        original: "const text = mergeChanges(original, localText, remoteText);",
        replacement:
            "const text = mergeChanges(original, localText, remoteText) + original;",
        expected: /unauthored or excluded upload/,
        trace: merge
    },
    {
        label: "truncated-upload",
        original: "body: { metadata: JSON.stringify(upload), file }",
        replacement:
            "body: { metadata: JSON.stringify(upload), file: file?.content ? await toHashedSnapshot({ content: file.content.slice(1) }) : file }",
        expected: /unauthored or excluded upload/,
        trace: merge
    },
    {
        label: "cursor-offset",
        original: "end: Math.max(start, end) };",
        replacement: "end: Math.max(start, end) + 1 };",
        expected: /wrong cursor selection/,
        trace: cursor
    }
];

// Only modify the bytes entering a new runtime archive. A build change
// invalidating a mutation is a harness failure, never a successful detection.
export function mutate(source: Buffer, defect: Mutation) {
    const text = source.toString();
    const parts = text.split(defect.original);

    assert.equal(
        parts.length,
        2,
        "expected one mutation site for " + defect.label
    );
    const guards: Record<string, string> = {
        "wrong-parent": "receipt.parentVersion !== null",
        "wrong-identity": "metadata.parentVersionId !== null",
        "delete-as-rename": "metadata.path === null",
        "rename-bounce": 'metadata.path === "new.md" && !file && !this.bounced',
        "unseen-merge":
            'file?.content && new TextDecoder().decode(file.content) === "hello world"',
        "foreign-save":
            'file?.content && new TextDecoder().decode(file.content) === "local"',
        "truncated-upload": "file?.content?.length",
        "ignored-upload": 'path === "ignored.md" && this.matches(path)',
        "overwrite-binary": "!clean",
        "missing-receipt":
            'operation?.kind === "upload" && operation.parentVersion !== null',
        "wrong-receipt-path": "operation",
        "inconsistent-snapshot": "value.documents.length",
        "partial-publication": "snapshot.content.length",
        "lost-checkpoint-row": "id"
    };
    const signal =
        "process.send({mutation:Boolean(" +
        (guards[defect.label] ?? "true") +
        ")})";
    const replacement = defect.replacement;
    let site = signal + "; " + replacement;

    // The variants include complete statements, methods and object properties.
    // Keep each marker inside its original evaluation context.
    if (defect.label === "lost-checkpoint-row") {
        site = replacement.replace("if(id)", signal + "; if(id)");
    } else if (replacement.startsWith(publish)) {
        site = replacement.replace(publish, publish + " " + signal + ";");
    } else if (replacement.startsWith("...")) {
        site = "...(" + signal + ", " + replacement.slice(3) + ")";
    } else if (defect.original.startsWith("body:")) {
        site = "body: (" + signal + ", " + replacement.slice(6) + ")";
    } else if (defect.label === "cursor-offset") {
        site = "end: (" + signal + ", Math.max(start, end) + 1) };";
    } else if (
        defect.label === "overwrite-binary" ||
        defect.label === "wrong-parent"
    ) {
        site = replacement
            .replace(": ", ": (" + signal + ", ")
            .replace(/,$/u, "),");
    }

    return Buffer.from(parts.join(site));
}
