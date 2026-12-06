import { FileRenamer } from "../sync-client/src/file-operations/file-renamer";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, bytes, head } from "./sync-fixture";
import { toHashedSnapshot } from "../sync-client/src/snapshot";
import { LocalChangesDuringReconciliation } from "../sync-client/src/errors/errors";
import {
    applyFilePlan,
    type PlannedContentWrite
} from "../sync-client/src/file-operations/file-apply";
import { localFileManifestEntries } from "../sync-client/src/sync-operations/manifest";
import { LocalScanner } from "../sync-client/src/sync-operations/local-scan";
import type { SyncState } from "../sync-client/src/persistence/store";

function applyHelper(
    f: Awaited<ReturnType<typeof fixture>>,
    target: SyncState,
    writes: Readonly<Partial<Record<string, PlannedContentWrite>>> = {},
    assertRevision: () => void = () => {}
) {
    return applyFilePlan(
        {
            fs: f.disk.session(),
            store: f.store,
            serverConfig: f.serverConfig,
            isProtectedFile: (path, size) =>
                f.settings.isIgnored(path) || f.settings.isOversized(size)
        },
        { target, writes, assertRevision }
    );
}

async function rescan(f: Awaited<ReturnType<typeof fixture>>) {
    const scanner = new LocalScanner(f.disk.session(), f.settings);
    const result = await scanner.scanFull(f.store.state);
    await f.store.commitSync(result.state, result.consumedEventIds);
}

for (const equal of [false, true])
    test(`swaps preserve identities with ${equal ? "equal" : "distinct"} content and save once`, async () => {
        const f = await fixture({ "a.md": "A", "b.md": equal ? "A" : "B" });
        let saves = 0;
        f.persistence.boundary = (label) => {
            if (label === "before:save") saves++;
        };
        const next = f.store.cloneSync();
        next.docs.a.path = "b.md";
        next.docs.b.path = "a.md";
        await applyHelper(f, next);
        assert.deepEqual(localFileManifestEntries(f.store.state), {
            a: "b.md",
            b: "a.md"
        });
        assert.deepEqual(
            f.disk.userFiles(),
            new Map([
                ["a.md", bytes(equal ? "A" : "B")],
                ["b.md", bytes("A")]
            ])
        );
        assert.equal(saves, 1);
        assert.deepEqual(await f.disk.listFilesRecursively(), ["a.md", "b.md"]);
    });

for (const direction of ["file-to-directory", "directory-to-file"])
    test(direction, async () => {
        const f = await fixture(
            direction === "file-to-directory"
                ? { folder: "A", "b.md": "B" }
                : { "a.md": "A", "folder/b.md": "B" }
        );
        const ids = Object.keys(localFileManifestEntries(f.store.state));
        const next = f.store.cloneSync();
        if (direction === "file-to-directory") {
            next.docs[ids[0]].path = "folder/a.md";
            next.docs[ids[1]].path = "b.md";
        } else {
            next.docs[ids[0]].path = "folder";
            next.docs[ids[1]].path = "other.md";
        }
        const expected = localFileManifestEntries(next);
        await applyHelper(f, next);
        assert.deepEqual(localFileManifestEntries(f.store.state), expected);
        assert.deepEqual(
            new Set(f.disk.userFiles().keys()),
            new Set(Object.values(localFileManifestEntries(f.store.state)))
        );
        assert.deepEqual(
            [...f.disk.userFiles().values()]
                .map((value) => Buffer.from(value).toString())
                .sort(),
            ["A", "B"]
        );
    });

test("an unexpected occupant is preserved under a visible conflict name", async () => {
    const f = await fixture();
    await f.disk.userWrite("remote.md", bytes("unexpected"));
    const next = f.store.cloneSync();
    next.docs.a.path = "remote.md";
    await applyHelper(f, next);
    assert.equal(f.store.state.docs.a?.path, "remote.md");
    assert.equal(f.disk.userFiles().size, 2);
    assert.deepEqual(
        [...f.disk.userFiles().values()]
            .map((value) => Buffer.from(value).toString())
            .sort(),
        ["local", "unexpected"]
    );
    assert.equal(
        Object.keys(localFileManifestEntries(f.store.state)).length,
        2
    );
});

test("content edited after planning is merged with the incoming snapshot", async () => {
    const f = await fixture({ "a.md": "base\n" });
    const expected = await toHashedSnapshot((await f.disk.read("a.md"))!);
    await f.disk.userWrite("a.md", bytes("base\nlocal\n"));
    await applyHelper(f, f.store.cloneSync(), {
        a: {
            expected,
            replacement: await toHashedSnapshot({
                content: bytes("remote\nbase\n")
            })
        }
    });
    assert.deepEqual(
        f.disk.userFiles().get("a.md"),
        bytes("remote\nbase\nlocal\n")
    );
});

test("first-contact application keeps a live edit on its original local line", async () => {
    const remote = "REMOTE BOOTSTRAP\n";
    const f = await fixture(
        { "a.md": "LOCAL BOOTSTRAP\n" },
        {
            getEvents: async () => ({
                headEventId: 2,
                endEventId: 2,
                events: [
                    {
                        eventId: 1,
                        requestId: "remote-content",
                        type: "content",
                        document: head("a", 1, remote)
                    },
                    {
                        eventId: 2,
                        requestId: "remote-manifest",
                        type: "fileManifest",
                        fileManifest: {
                            fileManifestId: 2,
                            parentFileManifestId: 1,
                            userId: "user",
                            deviceId: "device",
                            changes: { a: "a.md" }
                        }
                    }
                ]
            }),
            getDocumentMetadata: async () => head("a", 1, remote),
            getDocumentVersionContent: async () => bytes(remote),
            putFileContent: async () => ({
                type: "Accepted",
                ...head("a", 3, "LOCAL BOOTSTRAP CHANGED\nREMOTE BOOTSTRAP\n")
            })
        }
    );
    let edited = false;
    f.disk.boundary = async (label) => {
        if (label === "before:write:a.md" && !edited) {
            edited = true;
            await f.disk.userWrite("a.md", bytes("LOCAL BOOTSTRAP CHANGED\n"));
        }
    };

    f.loop.start();
    await f.loop.waitUntilFinished();
    await f.loop.stop();

    assert(
        edited,
        "The user edit must arrive after planning and before the atomic updater"
    );
    const expected = await toHashedSnapshot({
        content: bytes("LOCAL BOOTSTRAP CHANGED\nREMOTE BOOTSTRAP\n")
    });
    assert.deepEqual(f.disk.userFiles(), new Map([["a.md", expected.content]]));
    assert.equal(f.store.state.docs.a?.observedHash, expected.hash);
});

test("repeated large text replacements reuse WebAssembly memory", async () => {
    const original = (
        " مرحباéשלום\t日本語\ncaféalphaalphaनमस्ते🦊🌍café\n" +
        "🌍مرحبامرحباनमस्तेשלום\talphaalphacaféمرحبا🌍\r\n日本語مرحبا"
    ).repeat(128);
    const replacement = await toHashedSnapshot({
        content: bytes(
            (
                "alpha🌍éनमस्ते日本語שלום\uFEFFשלום\t\r\n" +
                "\uFEFF🦊 🦊🌍नमस्ते\uFEFFéمرحبا\r\ncafé🌍é🌍"
            ).repeat(128)
        )
    });
    const f = await fixture({ "a.md": original });
    const expected = await toHashedSnapshot((await f.disk.read("a.md"))!);
    const apply = async () => {
        await f.disk.userWrite("a.md", bytes(original));
        await applyHelper(f, f.store.cloneSync(), {
            a: { expected, replacement }
        });
        assert.deepEqual(f.disk.userFiles().get("a.md"), replacement.content);
        assert.equal(f.store.state.docs.a.observedHash, replacement.hash);
    };

    await apply();
    const warmedMemory = process.memoryUsage.rss();
    for (let repeat = 0; repeat < 4; repeat++) {
        await apply();
        const growth = process.memoryUsage.rss() - warmedMemory;
        assert(
            growth < 64 * 1024 * 1024,
            `Resident memory grew by ${growth} bytes`
        );
    }
});

test("deleting the source after planning does not resurrect it", async () => {
    const f = await fixture();
    const next = f.store.cloneSync();
    next.docs.a.path = "remote.md";
    await f.disk.userDelete("a.md");
    await applyHelper(f, next, {
        a: {
            replacement: await toHashedSnapshot({
                content: bytes("remote")
            })
        }
    });
    assert.deepEqual(f.disk.userFiles(), new Map());
    assert.deepEqual(localFileManifestEntries(f.store.state), {});
});

for (const protect of ["ignore", "size"] as const)
    test(`protect ${protect} at application time`, async () => {
        const f = await fixture();
        const next = f.store.cloneSync();
        next.docs.a.path = "remote.md";
        if (protect === "ignore")
            await f.settings.setSetting("ignorePatterns", ["a.md"]);
        else await f.settings.setSetting("maxFileSizeMB", 0);
        await applyHelper(f, next, {
            a: {
                replacement: await toHashedSnapshot({
                    content: bytes("remote")
                })
            }
        });
        assert.deepEqual(
            f.disk.userFiles(),
            new Map([["a.md", bytes("local")]])
        );
        assert.equal(f.store.state.docs.a?.path, "a.md");
        assert.equal(f.store.state.docs.a?.basePath, "a.md");
    });

test("a notified move after planning rejects the batch before applying files", async () => {
    const f = await fixture({ "a.md": "A", "b.md": "B" });
    const original = f.store.cloneSync();
    const next = f.store.cloneSync();
    next.docs.a.path = "b.md";
    next.docs.b.path = "a.md";

    let revision = 0;
    const expectedRevision = revision;
    await f.disk.userRename("a.md", "editor.md");
    revision++;
    await f.loop.syncLocallyUpdatedFile({
        oldPath: "a.md",
        relativePath: "editor.md"
    });

    await assert.rejects(
        applyHelper(f, next, {}, () => {
            if (revision !== expectedRevision)
                throw new LocalChangesDuringReconciliation();
        }),
        LocalChangesDuringReconciliation
    );
    assert.equal(f.store.state.docs.a?.path, original.docs.a.path);
    assert.equal(f.store.state.docs.b?.path, original.docs.b.path);
    assert.deepEqual(
        f.disk.userFiles(),
        new Map([
            ["editor.md", bytes("A")],
            ["b.md", bytes("B")]
        ])
    );
});

for (const when of ["planning", "installed"])
    test(`notified move during ${when} is attributed to the right identity on rescan`, async () => {
        const f = await fixture({ "a.md": "A", "b.md": "B" });
        let revision = 0;
        const expectedRevision = revision;
        let changed = false;
        f.disk.boundary = async (label) => {
            if (
                changed ||
                label !==
                    (when === "planning"
                        ? "read:stat:a.md"
                        : "visible:rename:a.md->b.md")
            )
                return;
            changed = true;
            const oldPath = when === "planning" ? "a.md" : "b.md";
            await f.disk.userRename(oldPath, "editor.md");
            revision++;
            await f.loop.syncLocallyUpdatedFile({
                oldPath,
                relativePath: "editor.md"
            });
        };
        const next = f.store.cloneSync();
        next.docs.a.path = "b.md";
        next.docs.b.path = "a.md";
        await assert.rejects(
            applyHelper(f, next, {}, () => {
                if (revision !== expectedRevision)
                    throw new LocalChangesDuringReconciliation();
            }),
            LocalChangesDuringReconciliation
        );
        assert(changed);
        f.disk.boundary = () => {};
        await rescan(f);
        assert.equal(f.store.state.docs.a?.path, "editor.md");
        assert.deepEqual(
            f.disk.userFiles().get(f.store.state.docs.a!.path!),
            bytes("A")
        );
        assert.deepEqual(
            f.disk.userFiles().get(f.store.state.docs.b!.path!),
            bytes("B")
        );
    });

for (const action of ["move", "delete"] as const)
    test(`notified ${action}/recreate between file operations does not repurpose the replacement file`, async () => {
        const f = await fixture({ "a.md": "A", "b.md": "B" });
        await f.settings.setSetting("ignorePatterns", ["private.md"]);
        let revision = 0;
        const expectedRevision = revision;
        let changed = false;
        f.disk.boundary = async (label) => {
            if (changed || label !== "visible:rename:a.md->remote-a.md") return;
            changed = true;
            revision++;
            if (action === "move") {
                await f.disk.userRename("b.md", "private.md");
                await f.loop.syncLocallyUpdatedFile({
                    oldPath: "b.md",
                    relativePath: "private.md"
                });
            } else {
                await f.disk.userDelete("b.md");
                await f.loop.syncLocallyDeletedFile("b.md");
            }
            await f.disk.userWrite("b.md", bytes("replacement"));
            await f.loop.syncLocallyCreatedFile("b.md");
        };
        const next = f.store.cloneSync();
        next.docs.a.path = "remote-a.md";
        next.docs.b.path = "remote-b.md";
        await assert.rejects(
            applyHelper(f, next, {}, () => {
                if (revision !== expectedRevision)
                    throw new LocalChangesDuringReconciliation();
            }),
            LocalChangesDuringReconciliation
        );
        assert(changed);
        f.disk.boundary = () => {};
        await rescan(f);
        assert.deepEqual(f.disk.userFiles().get("b.md"), bytes("replacement"));
        assert.equal(f.disk.userFiles().has("remote-b.md"), false);
        assert.equal(
            f.store.state.docs.b?.path,
            action === "move" ? "private.md" : undefined
        );
        if (action === "move")
            assert.deepEqual(f.disk.userFiles().get("private.md"), bytes("B"));
    });

test("a file and nested directory exchange their exact paths", async () => {
    const f = await fixture({ a: "A", "b/deep/child": "B" });
    const [a, b] = Object.keys(localFileManifestEntries(f.store.state));
    const next = f.store.cloneSync();
    next.docs[a].path = "b";
    next.docs[b].path = "a/deep/child";
    await applyHelper(f, next);
    assert.deepEqual(localFileManifestEntries(f.store.state), {
        [a]: "b",
        [b]: "a/deep/child"
    });
    assert.deepEqual(
        f.disk.userFiles(),
        new Map([
            ["b", bytes("A")],
            ["a/deep/child", bytes("B")]
        ])
    );
});

for (const phase of ["before", "durable"])
    test(`retrying after a ${phase}-save failure does not merge text twice`, async () => {
        const f = await fixture({ "a.md": "base\n" });
        const original = f.store.cloneSync();
        const write: PlannedContentWrite = {
            expected: await toHashedSnapshot((await f.disk.read("a.md"))!),
            replacement: await toHashedSnapshot({
                content: bytes("remote\nbase\n")
            })
        };
        await f.disk.userWrite("a.md", bytes("base\nlocal\n"));
        f.persistence.boundary = (label) => {
            if (label === `${phase}:save`) {
                assert.deepEqual(
                    f.disk.userFiles().get("a.md"),
                    bytes("remote\nbase\nlocal\n")
                );
                throw new Error("save failed");
            }
        };
        await assert.rejects(
            applyHelper(f, structuredClone(original), { a: write }),
            /save failed/
        );
        f.persistence.boundary = () => {};
        await f.store.reloadIfUncertain();
        await applyHelper(f, structuredClone(original), { a: write });
        assert.deepEqual(
            f.disk.userFiles().get("a.md"),
            bytes("remote\nbase\nlocal\n")
        );
        assert.equal(
            f.store.state.docs.a.observedHash,
            (await toHashedSnapshot((await f.disk.read("a.md"))!)).hash
        );
    });

test("atomic updater includes an edit made after the last snapshot without unlinking the file", async () => {
    const f = await fixture({ "a.md": "base\n" });
    const expected = await toHashedSnapshot((await f.disk.read("a.md"))!);
    let edited = false;
    f.disk.boundary = async (label) => {
        assert(
            !label.includes("unlink:"),
            "Updating text must not delete the file"
        );
        if (label === "before:write:a.md" && !edited) {
            edited = true;
            await f.disk.userWrite("a.md", bytes("base\nlatest edit\n"));
        }
    };
    await applyHelper(f, f.store.cloneSync(), {
        a: {
            expected,
            replacement: await toHashedSnapshot({
                content: bytes("remote\nbase\n")
            })
        }
    });
    assert(edited);
    assert.deepEqual(
        f.disk.userFiles().get("a.md"),
        bytes("remote\nbase\nlatest edit\n")
    );
    assert.equal(
        f.store.state.docs.a.observedHash,
        (await toHashedSnapshot((await f.disk.read("a.md"))!)).hash
    );
});

test("a failed atomic update leaves database metadata unchanged", async () => {
    const f = await fixture();
    const original = f.store.cloneSync();
    f.disk.boundary = (label) => {
        if (label === "before:write:a.md") throw new Error("update failed");
    };
    await assert.rejects(
        applyHelper(f, structuredClone(original), {
            a: {
                expected: await toHashedSnapshot((await f.disk.read("a.md"))!),
                replacement: await toHashedSnapshot({
                    content: bytes("remote")
                })
            }
        }),
        /update failed/
    );
    assert.deepEqual(f.store.state, original);
    assert.deepEqual(f.persistence.snapshot().sync, original);
    assert.deepEqual(f.disk.userFiles().get("a.md"), bytes("local"));
});

for (const code of [
    "ENAMETOOLONG",
    "EINVAL",
    "ENOTSUP",
    "EOPNOTSUPP",
    "EACCES",
    "EPERM"
]) {
    test(`destination preparation fails with ${code} without inventing a recovered path`, async () => {
        const f = await fixture();
        const original = f.store.cloneSync();
        const next = f.store.cloneSync();
        next.docs.a.path = "folder/remote.md";
        const failure = Object.assign(
            new Error(`Cannot create directory: ${code}`),
            { code }
        );
        const fs = f.disk.session();
        fs.createDirectory = async () => {
            throw failure;
        };
        await assert.rejects(
            applyFilePlan(
                {
                    fs,
                    store: f.store,
                    serverConfig: f.serverConfig,
                    isProtectedFile: () => false
                },
                {
                    target: next,
                    writes: {},
                    assertRevision: () => {}
                }
            ),
            (error: unknown) => error === failure
        );
        assert.deepEqual(f.store.state, original);
        assert.deepEqual(
            f.disk.userFiles(),
            new Map([["a.md", bytes("local")]])
        );
    });
}

test("POSIX parent traversal treats a backslash as part of the filename", async () => {
    const f = await fixture();
    const visited: string[] = [];
    f.disk.boundary = (label) => {
        visited.push(label);
    };
    const renamer = new FileRenamer(f.disk.session(), () => false);
    await renamer.removeEmptyParents("notes\\local.md");
    assert.deepEqual(visited, []);
});
