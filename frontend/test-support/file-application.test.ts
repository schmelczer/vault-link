import { FileRenamer } from "../sync-client/src/file-operations/file-renamer";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, bytes, head } from "./sync-fixture";
import { toHashedSnapshot } from "../sync-client/src/snapshot";
import { LocalChangesDuringReconciliation } from "../sync-client/src/errors/errors";

for (const equal of [false, true])
    test(`swaps preserve identities with ${equal ? "equal" : "distinct"} content and save once`, async () => {
        const f = await fixture({ "a.md": "A", "b.md": equal ? "A" : "B" });
        const planningLocalEventRevision = f.localEvents.revision;
        let saves = 0;
        f.persistence.boundary = (label) => {
            if (label === "before:save") saves++;
        };
        const next = structuredClone(f.database.state);
        next.actualFileManifest = { a: "b.md", b: "a.md" };
        await f.files.executeFilePlan(
            next,
            {},
            f.localEvents,
            planningLocalEventRevision
        );
        assert.deepEqual(
            f.database.state.actualFileManifest,
            next.actualFileManifest
        );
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
        const planningLocalEventRevision = f.localEvents.revision;
        const ids = Object.keys(f.database.state.actualFileManifest);
        const next = structuredClone(f.database.state);
        next.actualFileManifest =
            direction === "file-to-directory"
                ? { [ids[0]]: "folder/a.md", [ids[1]]: "b.md" }
                : { [ids[0]]: "folder", [ids[1]]: "other.md" };
        const expected = structuredClone(next.actualFileManifest);
        await f.files.executeFilePlan(
            next,
            {},
            f.localEvents,
            planningLocalEventRevision
        );
        assert.deepEqual(f.database.state.actualFileManifest, expected);
        assert.deepEqual(
            new Set(f.disk.userFiles().keys()),
            new Set(Object.values(f.database.state.actualFileManifest))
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
    const planningLocalEventRevision = f.localEvents.revision;
    await f.disk.userWrite("remote.md", bytes("unexpected"));
    const next = structuredClone(f.database.state);
    next.actualFileManifest.a = "remote.md";
    await f.files.executeFilePlan(
        next,
        {},
        f.localEvents,
        planningLocalEventRevision
    );
    assert.equal(f.database.state.actualFileManifest.a, "remote.md");
    assert.equal(f.disk.userFiles().size, 2);
    assert.deepEqual(
        [...f.disk.userFiles().values()]
            .map((value) => Buffer.from(value).toString())
            .sort(),
        ["local", "unexpected"]
    );
    assert.equal(Object.keys(f.database.state.actualFileManifest).length, 2);
});

test("content edited after planning is merged with the incoming snapshot", async () => {
    const f = await fixture({ "a.md": "base\n" });
    const planningLocalEventRevision = f.localEvents.revision;
    const expected = (await f.files.readSnapshot("a.md"))!;
    await f.disk.userWrite("a.md", bytes("base\nlocal\n"));
    await f.files.executeFilePlan(
        structuredClone(f.database.state),
        {
            a: {
                expected,
                replacement: await toHashedSnapshot({
                    content: bytes("remote\nbase\n")
                })
            }
        },
        f.localEvents,
        planningLocalEventRevision
    );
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
            getDocumentMetadata: async () => head("a", 2, remote),
            getDocumentVersionContent: async () => bytes(remote)
        }
    );
    let edited = false;
    f.disk.boundary = async (label) => {
        if (label === "before:write:a.md" && !edited) {
            edited = true;
            await f.disk.userWrite("a.md", bytes("LOCAL BOOTSTRAP CHANGED\n"));
        }
    };

    await f.engine.applyRemoteChanges({
        fileManifestId: 2,
        entries: { a: "a.md" }
    });

    assert(
        edited,
        "The user edit must arrive after planning and before the atomic updater"
    );
    const expected = await toHashedSnapshot({
        content: bytes("LOCAL BOOTSTRAP CHANGED\nREMOTE BOOTSTRAP\n")
    });
    assert.deepEqual(f.disk.userFiles(), new Map([["a.md", expected.content]]));
    assert.equal(f.database.state.documents.a?.observedHash, expected.hash);
    assert.deepEqual(f.database.state.documents.a?.base, {
        vaultUpdateId: 2,
        hash: (await toHashedSnapshot({ content: bytes(remote) })).hash
    });
});

test("repeated large text replacements reuse WebAssembly memory", async () => {
    // The replacement from fuzz-193329 exhausted reconcile-text 0.8.0's
    // allocator over repeated merges, eventually stalling sync and trapping.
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
    const planningLocalEventRevision = f.localEvents.revision;
    const expected = (await f.files.readSnapshot("a.md"))!;
    const apply = async () => {
        await f.disk.userWrite("a.md", bytes(original));
        await f.files.executeFilePlan(
            structuredClone(f.database.state),
            {
                a: { expected, replacement }
            },
            f.localEvents,
            planningLocalEventRevision
        );
        assert.deepEqual(f.disk.userFiles().get("a.md"), replacement.content);
        assert.equal(
            f.database.state.documents.a.observedHash,
            replacement.hash
        );
    };

    await apply(); // Warm up the module and its allocator before measuring.
    const warmedMemory = process.memoryUsage.rss();
    for (let repeat = 0; repeat < 4; repeat++) {
        await apply();
        // Measure resident memory because V8's external counter can omit WASM
        // memory after GC. The old allocator grew ~150 MiB on every call.
        const growth = process.memoryUsage.rss() - warmedMemory;
        assert(
            growth < 64 * 1024 * 1024,
            `Resident memory grew by ${growth} bytes`
        );
    }
});

test("deleting the source after planning does not resurrect it", async () => {
    const f = await fixture();
    const planningLocalEventRevision = f.localEvents.revision;
    const next = structuredClone(f.database.state);
    next.actualFileManifest.a = "remote.md";
    await f.disk.userDelete("a.md");
    await f.files.executeFilePlan(
        next,
        {
            a: {
                replacement: await toHashedSnapshot({
                    content: bytes("remote")
                })
            }
        },
        f.localEvents,
        planningLocalEventRevision
    );
    assert.deepEqual(f.disk.userFiles(), new Map());
    assert.deepEqual(f.database.state.actualFileManifest, {});
});

for (const protect of ["ignore", "size"] as const)
    test(`protect ${protect} at application time`, async () => {
        const f = await fixture();
        const planningLocalEventRevision = f.localEvents.revision;
        const next = structuredClone(f.database.state);
        next.actualFileManifest.a = "remote.md";
        if (protect === "ignore")
            await f.settings.setSetting("ignorePatterns", ["a.md"]);
        else await f.settings.setSetting("maxFileSizeMB", 0);
        await f.files.executeFilePlan(
            next,
            {
                a: {
                    replacement: await toHashedSnapshot({
                        content: bytes("remote")
                    })
                }
            },
            f.localEvents,
            planningLocalEventRevision
        );
        assert.deepEqual(
            f.disk.userFiles(),
            new Map([["a.md", bytes("local")]])
        );
        assert.equal(f.database.state.actualFileManifest.a, "a.md");
        assert.equal(f.database.state.excluded?.a, "a.md");
    });

test("a notified move after planning rejects the batch before applying files", async () => {
    const f = await fixture({ "a.md": "A", "b.md": "B" });
    const planningLocalEventRevision = f.localEvents.revision;
    const original = structuredClone(f.database.state);
    const next = structuredClone(original);
    next.actualFileManifest = { a: "b.md", b: "a.md" };

    await f.disk.userRename("a.md", "editor.md");
    await f.syncer.syncLocallyUpdatedFile({
        oldPath: "a.md",
        relativePath: "editor.md"
    });

    await assert.rejects(
        f.files.executeFilePlan(
            next,
            {},
            f.localEvents,
            planningLocalEventRevision
        ),
        LocalChangesDuringReconciliation
    );
    assert.deepEqual(f.database.state, original);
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
        const planningLocalEventRevision = f.localEvents.revision;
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
            await f.syncer.syncLocallyUpdatedFile({
                oldPath,
                relativePath: "editor.md"
            });
        };
        const next = structuredClone(f.database.state);
        next.actualFileManifest = { a: "b.md", b: "a.md" };
        if (when === "planning") {
            await assert.rejects(
                f.files.executeFilePlan(
                    next,
                    {},
                    f.localEvents,
                    planningLocalEventRevision
                ),
                LocalChangesDuringReconciliation
            );
        } else {
            await f.files.executeFilePlan(
                next,
                {},
                f.localEvents,
                planningLocalEventRevision
            );
        }
        assert(changed);
        await f.engine.refreshLocalFiles();
        assert.equal(f.database.state.actualFileManifest.a, "editor.md");
        assert.deepEqual(
            f.disk.userFiles().get(f.database.state.actualFileManifest.a),
            bytes("A")
        );
        assert.deepEqual(
            f.disk.userFiles().get(f.database.state.actualFileManifest.b),
            bytes("B")
        );
    });

for (const action of ["move", "delete"] as const)
    test(`notified ${action}/recreate between file operations does not repurpose the replacement file`, async () => {
        const f = await fixture({ "a.md": "A", "b.md": "B" });
        const planningLocalEventRevision = f.localEvents.revision;
        await f.settings.setSetting("ignorePatterns", ["private.md"]);
        let changed = false;
        f.disk.boundary = async (label) => {
            if (changed || label !== "visible:rename:a.md->remote-a.md") return;
            changed = true;
            if (action === "move") {
                await f.disk.userRename("b.md", "private.md");
                await f.syncer.syncLocallyUpdatedFile({
                    oldPath: "b.md",
                    relativePath: "private.md"
                });
            } else {
                await f.disk.userDelete("b.md");
                await f.syncer.syncLocallyDeletedFile("b.md");
            }
            await f.disk.userWrite("b.md", bytes("replacement"));
            await f.syncer.syncLocallyCreatedFile("b.md");
        };
        const next = structuredClone(f.database.state);
        next.actualFileManifest = { a: "remote-a.md", b: "remote-b.md" };
        await f.files.executeFilePlan(
            next,
            {},
            f.localEvents,
            planningLocalEventRevision
        );
        assert(changed);
        await f.engine.refreshLocalFiles();
        assert.deepEqual(f.disk.userFiles().get("b.md"), bytes("replacement"));
        assert.equal(f.disk.userFiles().has("remote-b.md"), false);
        assert.equal(
            f.database.state.actualFileManifest.b,
            action === "move" ? "private.md" : undefined
        );
        if (action === "move")
            assert.deepEqual(f.disk.userFiles().get("private.md"), bytes("B"));
    });

test("a file and nested directory exchange their exact paths", async () => {
    const f = await fixture({ a: "A", "b/deep/child": "B" });
    const planningLocalEventRevision = f.localEvents.revision;
    const [a, b] = Object.keys(f.database.state.actualFileManifest);
    const next = structuredClone(f.database.state);
    next.actualFileManifest = { [a]: "b", [b]: "a/deep/child" };
    await f.files.executeFilePlan(
        next,
        {},
        f.localEvents,
        planningLocalEventRevision
    );
    assert.deepEqual(f.database.state.actualFileManifest, {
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
        const planningLocalEventRevision = f.localEvents.revision;
        const original = structuredClone(f.database.state);
        const write = {
            expected: (await f.files.readSnapshot("a.md"))!,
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
            f.files.executeFilePlan(
                structuredClone(original),
                {
                    a: write
                },
                f.localEvents,
                planningLocalEventRevision
            ),
            /save failed/
        );
        f.persistence.boundary = () => {};
        await f.database.reloadFromSave();
        await f.files.executeFilePlan(
            structuredClone(original),
            {
                a: write
            },
            f.localEvents,
            planningLocalEventRevision
        );
        assert.deepEqual(
            f.disk.userFiles().get("a.md"),
            bytes("remote\nbase\nlocal\n")
        );
        assert.equal(
            f.database.state.documents.a.observedHash,
            (await f.files.readSnapshot("a.md"))!.hash
        );
    });

test("atomic updater includes an edit made after the last snapshot without unlinking the file", async () => {
    const f = await fixture({ "a.md": "base\n" });
    const planningLocalEventRevision = f.localEvents.revision;
    const expected = (await f.files.readSnapshot("a.md"))!;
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
    await f.files.executeFilePlan(
        structuredClone(f.database.state),
        {
            a: {
                expected,
                replacement: await toHashedSnapshot({
                    content: bytes("remote\nbase\n")
                })
            }
        },
        f.localEvents,
        planningLocalEventRevision
    );
    assert(edited);
    assert.deepEqual(
        f.disk.userFiles().get("a.md"),
        bytes("remote\nbase\nlatest edit\n")
    );
    assert.equal(
        f.database.state.documents.a.observedHash,
        (await f.files.readSnapshot("a.md"))!.hash
    );
});

test("a failed atomic update leaves database metadata unchanged", async () => {
    const f = await fixture();
    const planningLocalEventRevision = f.localEvents.revision;
    const original = structuredClone(f.database.state);
    f.disk.boundary = (label) => {
        if (label === "before:write:a.md") throw new Error("update failed");
    };
    await assert.rejects(
        f.files.executeFilePlan(
            structuredClone(original),
            {
                a: {
                    expected: (await f.files.readSnapshot("a.md"))!,
                    replacement: await toHashedSnapshot({
                        content: bytes("remote")
                    })
                }
            },
            f.localEvents,
            planningLocalEventRevision
        ),
        /update failed/
    );
    assert.deepEqual(f.database.state, original);
    assert.deepEqual(f.persistence.snapshot().database, original);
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
        const planningLocalEventRevision = f.localEvents.revision;
        const original = structuredClone(f.database.state);
        const next = structuredClone(original);
        next.actualFileManifest.a = "folder/remote.md";
        const failure = Object.assign(
            new Error(`Cannot create directory: ${code}`),
            { code }
        );
        f.files.fs.createDirectory = async () => {
            throw failure;
        };
        await assert.rejects(
            f.files.executeFilePlan(
                next,
                {},
                f.localEvents,
                planningLocalEventRevision
            ),
            (error: unknown) => error === failure
        );
        assert.deepEqual(f.database.state, original);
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
    const renamer = new FileRenamer(f.files.fs, () => false);
    await renamer.removeEmptyParents("notes\\local.md");
    assert.deepEqual(visited, []);
});
