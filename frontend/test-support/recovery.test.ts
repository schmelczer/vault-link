import {
    LocalEventType,
    type LocalEvent
} from "../sync-client/src/sync-operations/local-events";
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryDisk, MemoryPersistence } from "./storage";
import {
    Database,
    createEmptyDatabase,
    type StoredDatabase
} from "../sync-client/src/persistence/database";
import { FileApplication } from "../sync-client/src/file-operations/file-application";
import { toHashedSnapshot } from "../sync-client/src/snapshot";
import type { ServerConfig } from "../sync-client/src/services/server-config";
import { mergeFileManifests } from "../sync-client/src/sync-operations/file-manifest";
import { assertManifest, pathDecision } from "./oracles";
import { LocalFileScanner } from "../sync-client/src/sync-operations/scan";
import { LocalEventJournal } from "../sync-client/src/sync-operations/local-event-journal";

const bytes = (text: string) => new TextEncoder().encode(text);
const config = {
    getConfig: async () => ({ mergeableFileExtensions: ["md"] })
} as ServerConfig;

async function fixture(
    contents: Record<string, { path: string; text: string }> = {
        a: { path: "a.md", text: "A" },
        b: { path: "b.md", text: "B" }
    }
) {
    const disk = new MemoryDisk();
    const initial = createEmptyDatabase("recovery-test");
    for (const [id, { path, text }] of Object.entries(contents)) {
        await disk.userWrite(path, bytes(text));
        initial.actualFileManifest[id] = path;
    }
    for (const [id, path] of Object.entries(initial.actualFileManifest))
        initial.documents[id] = {
            observedHash: (await toHashedSnapshot((await disk.read(path))!))
                .hash
        };
    const persistence = new MemoryPersistence({ database: initial });
    const restart = () => {
        const database = new Database(
            persistence.snapshot().database,
            "recovery-test",
            async (next) => persistence.save({ database: next }),
            async () => (await persistence.load()).database as StoredDatabase
        );
        const files = new FileApplication(disk.session(), database, config);
        const localEvents = new LocalEventJournal(
            async () => files.readWorkingIdentityState(),
            () => undefined,
            { entries: [], save: async () => undefined }
        );
        return { database, files, localEvents };
    };
    return {
        disk,
        persistence,
        restart,
        initial,
        allowedInterruptedContent: undefined as
            | { path: string; variants: Uint8Array[] }
            | undefined,
        expectedLocal: undefined as Record<string, string> | undefined
    };
}

async function swapFixture() {
    const current = await fixture();
    const next = structuredClone(current.initial);
    next.actualFileManifest = { a: "b.md", b: "a.md", c: "nested/c.md" };
    next.documents.c = {};
    const writes = {
        c: { replacement: await toHashedSnapshot({ content: bytes("C") }) }
    };
    const expected = new Map([
        ["a.md", bytes("B")],
        ["b.md", bytes("A")],
        ["nested/c.md", bytes("C")]
    ]);
    return { ...current, next, writes, expected };
}

async function directoryCycleFixture() {
    const current = await fixture({
        a: { path: "a", text: "A" },
        b: { path: "b/deep/child", text: "B" }
    });
    const next = structuredClone(current.initial);
    next.actualFileManifest = { a: "b", b: "a/deep/child" };
    return {
        ...current,
        next,
        writes: {},
        expected: new Map([
            ["b", bytes("A")],
            ["a/deep/child", bytes("B")]
        ])
    };
}

async function crossDirectoryFixture() {
    const current = await fixture({
        a: { path: "src/a.md", text: "A" },
        // Keep src nonempty: deleting an empty source directory would mask an
        // unflushed source unlink in the staging rename.
        b: { path: "src/keep.md", text: "untouched sibling" }
    });
    const next = structuredClone(current.initial);
    next.actualFileManifest.a = "dst/a.md";
    const expected = new Map([
        ["dst/a.md", bytes("A")],
        ["src/keep.md", bytes("untouched sibling")]
    ]);
    return { ...current, next, writes: {}, expected };
}

async function mergeFixture() {
    const base = "first paragraph\n\nlast paragraph\n";
    const local = "local first paragraph\n\nlast paragraph\n";
    const remote = "first paragraph\n\nremote last paragraph\n";
    const current = await fixture({ a: { path: "note.md", text: local } });
    return {
        ...current,
        allowedInterruptedContent: {
            path: "note.md",
            variants: [
                bytes(local),
                bytes("local first paragraph\n\nremote last paragraph\n")
            ]
        },
        next: structuredClone(current.initial),
        writes: {
            a: {
                expected: await toHashedSnapshot({ content: bytes(base) }),
                replacement: await toHashedSnapshot({ content: bytes(remote) })
            }
        },
        expected: new Map([
            [
                "note.md",
                bytes("local first paragraph\n\nremote last paragraph\n")
            ]
        ])
    };
}

async function deletionFixture() {
    const current = await fixture({
        a: { path: "a.bin", text: "private binary edit\0" },
        b: { path: "deleted.md", text: "unsent deleted bytes" }
    });
    const next = structuredClone(current.initial);
    delete next.actualFileManifest.b;
    return {
        ...current,
        next,
        writes: {
            a: {
                replacement: await toHashedSnapshot({
                    content: bytes("remote binary\0")
                })
            }
        },
        expected: new Map([["a.bin", bytes("remote binary\0")]])
    };
}

test("a destination failure after a move leaves bytes and identities recoverable by scanning", async () => {
    const current = await fixture();
    const next = structuredClone(current.initial);
    next.actualFileManifest = { a: "good.md", b: "unsupported/b.md" };
    const failure = Object.assign(new Error("Unsupported destination"), {
        code: "ENAMETOOLONG"
    });
    current.disk.boundary = (label) => {
        if (label === "before:mkdir:unsupported") throw failure;
    };
    const interrupted = current.restart();
    const planningLocalEventRevision = interrupted.localEvents.revision;
    await assert.rejects(
        interrupted.files.executeFilePlan(
            next,
            {},
            interrupted.localEvents,
            planningLocalEventRevision
        ),
        (error: unknown) => error === failure
    );
    assert.deepEqual(current.persistence.snapshot().database, current.initial);
    const expected = new Map([
        ["good.md", bytes("A")],
        ["b.md", bytes("B")]
    ]);
    assert.deepEqual(current.disk.userFiles(), expected);
    current.disk.boundary = () => {};
    const runtime = current.restart();
    await scanChanges(runtime, []);
    assert.deepEqual(current.disk.userFiles(), expected);
    assert.deepEqual(runtime.database.state.actualFileManifest, {
        a: "good.md",
        b: "b.md"
    });
});

for (const [name, create] of [
    ["swap and create", swapFixture],
    ["file/directory cycle", directoryCycleFixture],
    ["cross-directory move", crossDirectoryFixture],
    ["content merge", mergeFixture],
    ["binary replacement and deletion", deletionFixture]
] as const) {
    test(`${name}: interrupted operations leave metadata usable by ordinary scans`, async (t) => {
        const protectedFixture = async () => {
            const current = await create();
            const content = bytes("UNTOUCHED DURABLE BYTES\0\xff");
            await current.disk.userWrite("untouched.bin", content);
            const stored = current.persistence.snapshot();
            stored.database!.actualFileManifest!.protected = "untouched.bin";
            stored.database!.documents!.protected = {
                observedHash: (await toHashedSnapshot({ content })).hash
            };
            await current.persistence.save(stored);
            current.next.actualFileManifest.protected = "untouched.bin";
            current.next.documents.protected = {
                observedHash: (await toHashedSnapshot({ content })).hash
            };
            if (current.expectedLocal)
                (current.expectedLocal as Record<string, string>).protected =
                    "untouched.bin";
            current.expected.set("untouched.bin", content);
            return current;
        };
        const baseline = await protectedFixture();
        const labels: string[] = [];
        const trace = (label: string) => {
            if (!label.startsWith("read:")) labels.push(label);
        };
        baseline.disk.boundary = (label) => {
            trace(label);
        };
        baseline.persistence.boundary = trace;
        const baselineRuntime = baseline.restart();
        const planningLocalEventRevision = baselineRuntime.localEvents.revision;
        await baselineRuntime.files.executeFilePlan(
            baseline.next,
            baseline.writes,
            baselineRuntime.localEvents,
            planningLocalEventRevision
        );
        assert.deepEqual(baseline.disk.userFiles(), baseline.expected);
        assert.deepEqual(
            baseline.persistence.snapshot().database!.actualFileManifest,
            baseline.expectedLocal ?? baseline.next.actualFileManifest
        );
        assert(labels.length > 0);
        for (const powerLoss of [false, true])
            for (let cut = 0; cut < labels.length; cut++) {
                await t.test(
                    `${powerLoss ? "power" : "process"} interruption at ${labels[cut]}`,
                    async () => {
                        const current = await protectedFixture();
                        // Moving a file does not authorize losing its bytes. Writes
                        // and explicit deletions have separate replacement policies.
                        const required = Object.entries(
                            current.persistence.snapshot().database!
                                .actualFileManifest!
                        )
                            .filter(
                                ([id]) =>
                                    id in current.next.actualFileManifest &&
                                    !(id in current.writes)
                            )
                            .map(
                                ([, path]) =>
                                    current.disk.userFiles().get(path)!
                            );
                        const preserve = () => {
                            const allowed = current.allowedInterruptedContent;
                            if (allowed) {
                                const content = current.disk
                                    .userFiles()
                                    .get(allowed.path);
                                assert(
                                    content &&
                                        allowed.variants.some((variant) =>
                                            Buffer.from(variant).equals(
                                                Buffer.from(content)
                                            )
                                        ),
                                    "Interrupted merge lost or corrupted the user's pre-existing edit"
                                );
                            }
                            const files = [
                                ...current.disk.userFiles().values()
                            ].map((value) => Buffer.from(value));
                            for (const content of required)
                                assert.equal(
                                    files.filter((value) =>
                                        value.equals(Buffer.from(content))
                                    ).length,
                                    1,
                                    `Interrupted ${name} lost or duplicated existing bytes at ${labels[cut]}`
                                );
                            assert.deepEqual(
                                current.disk
                                    .userFiles()
                                    .get("after-restart.md"),
                                bytes("user edit")
                            );
                        };
                        let seen = 0;
                        let fired = false;
                        const interrupt = (label: string) => {
                            if (label.startsWith("read:")) return;
                            if (seen++ === cut) {
                                fired = true;
                                current.disk.crash(powerLoss);
                                throw new Error("interrupted");
                            }
                        };
                        current.disk.boundary = (label) => {
                            interrupt(label);
                        };
                        current.persistence.boundary = interrupt;
                        const interrupted = current.restart();
                        const planningLocalEventRevision =
                            interrupted.localEvents.revision;
                        await assert.rejects(
                            interrupted.files.executeFilePlan(
                                current.next,
                                current.writes,
                                interrupted.localEvents,
                                planningLocalEventRevision
                            ),
                            /interrupted/
                        );
                        assert(fired);
                        current.disk.boundary = () => {};
                        current.persistence.boundary = () => {};
                        // The user may edit after the interruption, including a partial
                        // write or a file whose metadata was never saved.
                        await current.disk.userWrite(
                            "after-restart.md",
                            bytes("user edit")
                        );
                        preserve();
                        const runtime = current.restart();
                        const observed = current.disk.userFiles();
                        await scanChanges(runtime, []);
                        assert.deepEqual(
                            current.disk.userFiles(),
                            observed,
                            "A scan must not replay old filesystem intentions"
                        );
                        assertManifest(
                            runtime.database.state.actualFileManifest
                        );
                        preserve();
                        assert.equal(
                            runtime.database.state.actualFileManifest.protected,
                            "untouched.bin",
                            "Unrelated durable identity changed"
                        );
                        assert.deepEqual(
                            new Set(
                                Object.values(
                                    runtime.database.state.actualFileManifest
                                )
                            ),
                            new Set(observed.keys())
                        );
                        for (const [id, path] of Object.entries(
                            runtime.database.state.actualFileManifest
                        )) {
                            assert(
                                runtime.database.state.documents[id]
                                    .observedHash !== undefined
                            );
                            assert.equal(
                                runtime.database.state.documents[id]
                                    .observedHash,
                                (await runtime.files.readSnapshot(path))!.hash
                            );
                        }
                        assert(
                            (await runtime.files.listFilesRecursively()).every(
                                (path) => !path.startsWith(".vault-link-sync/")
                            )
                        );
                        const state = structuredClone(runtime.database.state);
                        await scanChanges(current.restart(), []);
                        assert.deepEqual(
                            current.persistence.snapshot().database,
                            state,
                            "Second startup must be stable"
                        );
                        preserve();
                    }
                );
            }
    });
}

test("production manifest merge obeys independently specified per-document policy", () => {
    const paths = [undefined, "a.md", "b.md", "nested/c.md"];
    const map = (path: string | undefined): Record<string, string> =>
        path === undefined
            ? {}
            : { "00000000-0000-4000-8000-000000000001": path };
    for (const base of paths)
        for (const local of paths)
            for (const remote of paths) {
                assert.deepEqual(
                    mergeFileManifests(map(base), map(local), map(remote)),
                    map(pathDecision(base, local, remote))
                );
            }
    const conflicts = mergeFileManifests(
        {},
        { a: "folder" },
        { b: "folder/note.md" }
    );
    assertManifest(conflicts);
    assert.equal(
        conflicts.b,
        "folder/note.md",
        "Canonical path must win collision"
    );
    assert.equal(
        Object.keys(conflicts).length,
        2,
        "Collision must not discard an ID"
    );
});

test("exhaustive two-document manifest states preserve IDs and canonical collision priority", () => {
    const ids = [
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000002"
    ];
    const states: Record<string, string>[] = [];
    for (const a of [undefined, "a.md", "b.md"])
        for (const b of [undefined, "a.md", "b.md"]) {
            if (a && a === b) continue;
            states.push({
                ...(a ? { [ids[0]]: a } : {}),
                ...(b ? { [ids[1]]: b } : {})
            });
        }
    for (const base of states)
        for (const local of states)
            for (const remote of states) {
                const expected = Object.fromEntries(
                    ids
                        .map((id) => [
                            id,
                            pathDecision(base[id], local[id], remote[id])
                        ])
                        .filter(([, value]) => value !== undefined)
                );
                const merged = mergeFileManifests(base, local, remote);
                assertManifest(merged);
                assert.deepEqual(
                    Object.keys(merged).sort(),
                    Object.keys(expected).sort(),
                    "Merge discarded or invented an identity"
                );
                for (const id of ids)
                    if (
                        expected[id] !== undefined &&
                        remote[id] === expected[id]
                    )
                        assert.equal(
                            merged[id],
                            remote[id],
                            "Canonical claimant lost its path"
                        );
                assert.deepEqual(
                    mergeFileManifests(remote, merged, remote),
                    merged,
                    "Manifest merge is not idempotent"
                );
            }
});

test("scan failures cannot masquerade as deletions", async () => {
    for (const point of ["read:list:", "read:snapshot:a.md"]) {
        const current = await fixture();
        const runtime = current.restart();
        const original = structuredClone(runtime.database.state);
        let fired = false;
        current.disk.boundary = (label) => {
            if (label === point) {
                fired = true;
                throw new Error("permission denied");
            }
        };
        await assert.rejects(scanAndCommit(runtime, []), /permission denied/);
        assert(fired);
        assert.deepEqual(runtime.database.state, original);
        assert.deepEqual(current.persistence.snapshot().database, original);
    }
});

for (const phase of ["before", "durable"]) {
    test(`delete/recreate identity survives ${phase}-save failure and retry`, async () => {
        const current = await fixture();
        await current.disk.userDelete("a.md");
        await current.disk.userWrite("a.md", bytes("new incarnation"));
        const changes: LocalEvent[] = [
            { type: LocalEventType.Delete, path: "a.md", changeId: "delete" },
            { type: LocalEventType.Create, path: "a.md", changeId: "recreate" }
        ];
        const scan = async () => {
            const runtime = current.restart();
            await scanAndCommit(runtime, changes);
            return runtime.database.state;
        };
        current.persistence.boundary = (label) => {
            if (label === `${phase}:save`) throw new Error("save failure");
        };
        await assert.rejects(scan(), /save failure/);
        current.persistence.boundary = () => {};
        const state = await scan();
        assert.equal(
            state.actualFileManifest.a,
            undefined,
            "Retry reused the deleted document's UUID"
        );
        assert.equal(
            Object.values(state.actualFileManifest).filter(
                (path) => path === "a.md"
            ).length,
            1
        );
    });
}

async function scanChanges(
    runtime: { database: Database; files: FileApplication },
    changes: LocalEvent[]
): Promise<void> {
    await runtime.database.reloadFromSave();
    await scanAndCommit(runtime, changes);
}

async function scanAndCommit(
    runtime: { database: Database; files: FileApplication },
    changes: LocalEvent[]
): Promise<void> {
    const scanner = createScanner(runtime, changes);
    const result = await scanner.scan();
    await runtime.database.commit({
        ...runtime.database.state,
        ...result.files
    });
    scanner.acknowledgeScan(result);
}

function createScanner(
    runtime: { database: Database; files: FileApplication },
    changes: LocalEvent[]
): LocalFileScanner {
    const localEvents = new LocalEventJournal(
        async () => runtime.files.readWorkingIdentityState(),
        () => undefined,
        { entries: changes, save: async () => undefined }
    );

    return new LocalFileScanner(runtime.database, localEvents, runtime.files, {
        isIgnored: () => false,
        isOversized: () => false
    });
}

for (const editedContent of ["new bytes", "B"]) {
    test(`explicit rename then edit to ${JSON.stringify(editedContent)} preserves both UUIDs`, async () => {
        const current = await fixture();
        const runtime = current.restart();
        await current.disk.userRename("a.md", "moved.md");
        await current.disk.userWrite("moved.md", bytes(editedContent));
        const changes: LocalEvent[] = [
            {
                type: LocalEventType.Move,
                oldPath: "a.md",
                relativePath: "moved.md",
                changeId: "move"
            }
        ];
        await scanChanges(runtime, changes);
        assert.deepEqual(
            runtime.database.state.actualFileManifest,
            { a: "moved.md", b: "b.md" },
            "Matching another live document's bytes must not steal its UUID"
        );
        assert.deepEqual(
            current.disk.userFiles(),
            new Map([
                ["moved.md", bytes(editedContent)],
                ["b.md", bytes("B")]
            ])
        );
        assert.equal(changes.length, 0);
    });
}

for (const equalContent of [false, true]) {
    for (const phase of ["before", "durable"]) {
        test(`${equalContent ? "equal" : "different"}-content swap retains UUIDs after ${phase}-save rejection`, async () => {
            const current = await fixture({
                a: { path: "a.md", text: "A" },
                b: { path: "b.md", text: equalContent ? "A" : "B" }
            });
            const runtime = current.restart();
            const changes: LocalEvent[] = [];
            for (const [oldPath, relativePath] of [
                ["a.md", "temporary.md"],
                ["b.md", "a.md"],
                ["temporary.md", "b.md"]
            ]) {
                await current.disk.userRename(oldPath, relativePath);
                changes.push({
                    type: LocalEventType.Move,
                    oldPath,
                    relativePath,
                    changeId: oldPath
                });
            }
            const expected = { a: "b.md", b: "a.md" };
            const expectedFiles = new Map([
                ["a.md", bytes(equalContent ? "A" : "B")],
                ["b.md", bytes("A")]
            ]);
            let fired = false;
            current.persistence.boundary = (label) => {
                if (!fired && label === `${phase}:save`) {
                    fired = true;
                    throw new Error("uncertain save");
                }
            };
            await assert.rejects(
                scanChanges(runtime, changes),
                /uncertain save/
            );
            assert(fired, "The requested save failure must be exercised");
            assert.deepEqual(
                current.persistence.snapshot().database!.actualFileManifest,
                phase === "durable"
                    ? expected
                    : current.initial.actualFileManifest,
                "The fault must occur on the intended side of the durable save"
            );
            current.persistence.boundary = () => {};
            // Model an uncertain save in a live client: durable state reloads,
            // but the original editor notifications remain in memory. Do not
            // clear, reconstruct or deduplicate that queue in the harness.
            await scanChanges(runtime, changes);
            assert.deepEqual(
                runtime.database.state.actualFileManifest,
                expected,
                "Retry replayed an already committed swap and reversed its identities"
            );
            assert.equal(changes.length, 0);
            await scanChanges(runtime, changes);
            assert.deepEqual(
                runtime.database.state.actualFileManifest,
                expected
            );
            const restarted = current.restart();
            await scanChanges(restarted, []);
            assert.deepEqual(
                restarted.database.state.actualFileManifest,
                expected
            );
            assert.deepEqual(current.disk.userFiles(), expectedFiles);
        });
    }
}

test("normalization-sensitive disk does not lose a distinct decomposed filename", async () => {
    const current = await fixture();
    await current.disk.userWrite("é.md", bytes("composed"));
    const runtime = current.restart();
    const next = structuredClone(runtime.database.state);
    next.actualFileManifest.composed = "é.md";
    next.documents.composed = { observedHash: "" };
    await runtime.database.commit(next);
    await current.disk.userWrite("e\u0301.md", bytes("decomposed"));
    await scanAndCommit(runtime, []);
    assert.equal(
        Object.keys(runtime.database.state.actualFileManifest).length,
        4,
        "Distinct Unicode file vanished from the scan"
    );
});
