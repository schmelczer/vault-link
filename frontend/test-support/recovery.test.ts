import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryDisk, MemoryPersistence } from "./storage";
import {
    ClientStore,
    createEmptySyncState,
    type SyncState
} from "../sync-client/src/persistence/store";
import {
    applyFilePlan,
    type PlannedContentWrite
} from "../sync-client/src/file-operations/file-apply";
import { toHashedSnapshot } from "../sync-client/src/snapshot";
import type { ServerConfig } from "../sync-client/src/services/server-config";
import {
    localFileManifestEntries,
    mergeFileManifests
} from "../sync-client/src/sync-operations/manifest";
import {
    LocalEventType,
    LocalScanner,
    type LocalEvent
} from "../sync-client/src/sync-operations/local-scan";
import { assertManifest, pathDecision } from "./oracles";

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
    const initial = createEmptySyncState("recovery-test");
    for (const [id, { path, text }] of Object.entries(contents)) {
        await disk.userWrite(path, bytes(text));
        initial.docs[id] = {
            basePath: path,
            path,
            observedHash: (await toHashedSnapshot((await disk.read(path))!))
                .hash
        };
    }
    const persistence = new MemoryPersistence({ sync: initial });
    const restart = async () => {
        const store = await ClientStore.load(
            persistence,
            () => "recovery-test"
        );
        const fs = disk.session();
        const executePlan = (
            target: SyncState,
            writes: Readonly<Partial<Record<string, PlannedContentWrite>>> = {}
        ) =>
            applyFilePlan(
                {
                    fs,
                    store,
                    serverConfig: config,
                    isProtectedFile: () => false
                },
                {
                    target,
                    writes,
                    assertRevision: () => {}
                }
            );
        return { store, fs, executePlan };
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
    next.docs.a.path = "b.md";
    next.docs.b.path = "a.md";
    next.docs.c = { path: "nested/c.md" };
    const writes: Record<string, PlannedContentWrite> = {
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
    next.docs.a.path = "b";
    next.docs.b.path = "a/deep/child";
    return {
        ...current,
        next,
        writes: {} as Record<string, PlannedContentWrite>,
        expected: new Map([
            ["b", bytes("A")],
            ["a/deep/child", bytes("B")]
        ])
    };
}

async function crossDirectoryFixture() {
    const current = await fixture({
        a: { path: "src/a.md", text: "A" },
        b: { path: "src/keep.md", text: "untouched sibling" }
    });
    const next = structuredClone(current.initial);
    next.docs.a.path = "dst/a.md";
    const expected = new Map([
        ["dst/a.md", bytes("A")],
        ["src/keep.md", bytes("untouched sibling")]
    ]);
    return {
        ...current,
        next,
        writes: {} as Record<string, PlannedContentWrite>,
        expected
    };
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
        } as Record<string, PlannedContentWrite>,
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
    delete next.docs.b.path;
    delete next.docs.b.observedHash;
    return {
        ...current,
        next,
        writes: {
            a: {
                replacement: await toHashedSnapshot({
                    content: bytes("remote binary\0")
                })
            }
        } as Record<string, PlannedContentWrite>,
        expected: new Map([["a.bin", bytes("remote binary\0")]])
    };
}

async function scanChanges(
    runtime: { store: ClientStore; fs: ReturnType<MemoryDisk["session"]> },
    changes: LocalEvent[]
): Promise<void> {
    await runtime.store.reloadIfUncertain();
    for (const event of changes) {
        await runtime.store.appendPendingEvent(event);
    }
    await scanAndCommit(runtime);
}

async function scanAndCommit(runtime: {
    store: ClientStore;
    fs: ReturnType<MemoryDisk["session"]>;
}): Promise<void> {
    const scanner = new LocalScanner(runtime.fs, {
        isIgnored: () => false,
        isOversized: () => false
    });
    const result = await scanner.scanFull(runtime.store.state);
    await runtime.store.commitSync(result.state, result.consumedEventIds);
}

test("a destination failure after a move leaves bytes and identities recoverable by scanning", async () => {
    const current = await fixture();
    const next = structuredClone(current.initial);
    next.docs.a.path = "good.md";
    next.docs.b.path = "unsupported/b.md";
    const failure = Object.assign(new Error("Unsupported destination"), {
        code: "ENAMETOOLONG"
    });
    current.disk.boundary = (label) => {
        if (label === "before:mkdir:unsupported") throw failure;
    };
    const interrupted = await current.restart();
    await assert.rejects(
        interrupted.executePlan(next),
        (error: unknown) => error === failure
    );
    assert.deepEqual(current.persistence.snapshot().sync, current.initial);
    const expected = new Map([
        ["good.md", bytes("A")],
        ["b.md", bytes("B")]
    ]);
    assert.deepEqual(current.disk.userFiles(), expected);
    current.disk.boundary = () => {};
    const runtime = await current.restart();
    await scanChanges(runtime, []);
    assert.deepEqual(current.disk.userFiles(), expected);
    assert.deepEqual(localFileManifestEntries(runtime.store.state), {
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
            const digest = (await toHashedSnapshot({ content })).hash;
            const stored = current.persistence.snapshot();
            stored.sync!.docs.protected = {
                basePath: "untouched.bin",
                path: "untouched.bin",
                observedHash: digest
            };
            await current.persistence.save(stored);
            current.next.docs.protected = {
                basePath: "untouched.bin",
                path: "untouched.bin",
                observedHash: digest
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
        const baselineRuntime = await baseline.restart();
        baseline.disk.boundary = trace;
        baseline.persistence.boundary = trace;
        await baselineRuntime.executePlan(baseline.next, baseline.writes);
        assert.deepEqual(baseline.disk.userFiles(), baseline.expected);
        assert.deepEqual(
            localFileManifestEntries(baseline.persistence.snapshot().sync!),
            baseline.expectedLocal ?? localFileManifestEntries(baseline.next)
        );
        assert(labels.length > 0);
        for (const powerLoss of [false, true])
            for (let cut = 0; cut < labels.length; cut++) {
                await t.test(
                    `${powerLoss ? "power" : "process"} interruption at ${labels[cut]}`,
                    async () => {
                        const current = await protectedFixture();
                        const initialEntries = localFileManifestEntries(
                            current.persistence.snapshot().sync!
                        );
                        const nextEntries = localFileManifestEntries(
                            current.next
                        );
                        const required = Object.entries(initialEntries)
                            .filter(
                                ([id]) =>
                                    id in nextEntries && !(id in current.writes)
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
                        const interrupted = await current.restart();
                        current.disk.boundary = interrupt;
                        current.persistence.boundary = interrupt;
                        await assert.rejects(
                            interrupted.executePlan(
                                current.next,
                                current.writes
                            ),
                            /interrupted/
                        );
                        assert(fired);
                        current.disk.boundary = () => {};
                        current.persistence.boundary = () => {};
                        await current.disk.userWrite(
                            "after-restart.md",
                            bytes("user edit")
                        );
                        preserve();
                        const runtime = await current.restart();
                        const observed = current.disk.userFiles();
                        await scanChanges(runtime, []);
                        assert.deepEqual(
                            current.disk.userFiles(),
                            observed,
                            "A scan must not replay old filesystem intentions"
                        );
                        const actualEntries = localFileManifestEntries(
                            runtime.store.state
                        );
                        assertManifest(actualEntries);
                        preserve();
                        assert.equal(
                            actualEntries.protected,
                            "untouched.bin",
                            "Unrelated durable identity changed"
                        );
                        assert.deepEqual(
                            new Set(Object.values(actualEntries)),
                            new Set(observed.keys())
                        );
                        for (const [id, path] of Object.entries(
                            actualEntries
                        )) {
                            assert(
                                runtime.store.state.docs[id]?.observedHash !==
                                    undefined
                            );
                            const snapshot = await toHashedSnapshot(
                                (await runtime.fs.read(path))!
                            );
                            assert.equal(
                                runtime.store.state.docs[id].observedHash,
                                snapshot.hash
                            );
                        }
                        assert(
                            (await runtime.fs.listFilesRecursively()).every(
                                (path) => !path.startsWith(".vault-link-sync/")
                            )
                        );
                        const state = structuredClone(runtime.store.state);
                        await scanChanges(await current.restart(), []);
                        assert.deepEqual(
                            current.persistence.snapshot().sync,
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
        const runtime = await current.restart();
        const original = structuredClone(runtime.store.state);
        let fired = false;
        current.disk.boundary = (label) => {
            if (label === point) {
                fired = true;
                throw new Error("permission denied");
            }
        };
        await assert.rejects(scanAndCommit(runtime), /permission denied/);
        assert(fired);
        assert.deepEqual(runtime.store.state, original);
        assert.deepEqual(current.persistence.snapshot().sync, original);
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
        const runtime = await current.restart();
        for (const event of changes) {
            await runtime.store.appendPendingEvent(event);
        }
        current.persistence.boundary = (label) => {
            if (label === `${phase}:save`) throw new Error("save failure");
        };
        await assert.rejects(scanAndCommit(runtime), /save failure/);
        current.persistence.boundary = () => {};
        await scanChanges(runtime, []);
        const entries = localFileManifestEntries(runtime.store.state);
        assert.equal(
            entries.a,
            undefined,
            "Retry reused the deleted document's UUID"
        );
        assert.equal(
            Object.values(entries).filter((path) => path === "a.md").length,
            1
        );
    });
}

for (const editedContent of ["new bytes", "B"]) {
    test(`explicit rename then edit to ${JSON.stringify(editedContent)} preserves both UUIDs`, async () => {
        const current = await fixture();
        const runtime = await current.restart();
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
            localFileManifestEntries(runtime.store.state),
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
        assert.equal(runtime.store.hasPendingEvents, false);
    });
}

for (const equalContent of [false, true]) {
    for (const phase of ["before", "durable"]) {
        test(`${equalContent ? "equal" : "different"}-content swap retains UUIDs after ${phase}-save rejection`, async () => {
            const current = await fixture({
                a: { path: "a.md", text: "A" },
                b: { path: "b.md", text: equalContent ? "A" : "B" }
            });
            const runtime = await current.restart();
            for (const [oldPath, relativePath] of [
                ["a.md", "temporary.md"],
                ["b.md", "a.md"],
                ["temporary.md", "b.md"]
            ]) {
                await current.disk.userRename(oldPath, relativePath);
                await runtime.store.appendPendingEvent({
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
            await assert.rejects(scanAndCommit(runtime), /uncertain save/);
            assert(fired, "The requested save failure must be exercised");
            assert.deepEqual(
                localFileManifestEntries(current.persistence.snapshot().sync!),
                phase === "durable"
                    ? expected
                    : localFileManifestEntries(current.initial),
                "The fault must occur on the intended side of the durable save"
            );
            current.persistence.boundary = () => {};
            await scanChanges(runtime, []);
            assert.deepEqual(
                localFileManifestEntries(runtime.store.state),
                expected,
                "Retry replayed an already committed swap and reversed its identities"
            );
            assert.equal(runtime.store.hasPendingEvents, false);
            await scanChanges(runtime, []);
            assert.deepEqual(
                localFileManifestEntries(runtime.store.state),
                expected
            );
            const restarted = await current.restart();
            await scanChanges(restarted, []);
            assert.deepEqual(
                localFileManifestEntries(restarted.store.state),
                expected
            );
            assert.deepEqual(current.disk.userFiles(), expectedFiles);
        });
    }
}

test("normalization-sensitive disk does not lose a distinct decomposed filename", async () => {
    const current = await fixture();
    await current.disk.userWrite("é.md", bytes("composed"));
    const runtime = await current.restart();
    const next = runtime.store.cloneSync();
    next.docs.composed = { path: "é.md", observedHash: "" };
    await runtime.store.commitSync(next);
    await current.disk.userWrite("e\u0301.md", bytes("decomposed"));
    await scanAndCommit(runtime);
    assert.equal(
        Object.keys(localFileManifestEntries(runtime.store.state)).length,
        4,
        "Distinct Unicode file vanished from the scan"
    );
});
