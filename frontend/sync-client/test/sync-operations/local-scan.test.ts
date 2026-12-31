import {
    parsePublicationId,
    parseRelativePath,
    parseVaultUpdateId
} from "../../src/domain";
import { testId, testHash } from "../values";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    bytes,
    MemoryDisk,
    MemoryPersistence,
    vaultDoc
} from "../test-helpers";
import { ClientStore } from "../../src/persistence/store";
import { SyncJournal } from "../../src/persistence/journal";
import { scanLocal } from "../../src/sync-operations/local-scan";
import { hash } from "../../src/utils/content-utils";

describe("scanLocal", () => {
    it("uses listed metadata, looks up missing stats and protects blocked aliases", async (context) => {
        const disk = new MemoryDisk();
        await disk.userWrite("listed.md", bytes("one"));
        await disk.userWrite("open.md", bytes("two"));
        const stat = await disk.stat("listed.md");
        assert.ok(stat);

        context.mock.method(disk, "listFilesRecursively", async () => ({
            files: [
                { path: "listed.md", stat },
                { path: "open.md" },
                { path: "PRIVATE/hidden.md" }
            ],
            blocked: ["private"]
        }));
        const lookups = context.mock.method(disk, "stat");
        const store = await ClientStore.load(new MemoryPersistence());
        const journal = new SyncJournal(store);
        journal.setDoc(testId("hidden"), {
            path: parseRelativePath("Private/note.md"),
            observedHash: testHash("old")
        });

        const ignored = await scanLocal(disk, journal);
        await journal.commit();

        assert.deepEqual(
            lookups.mock.calls.map((call) => call.arguments[0]),
            ["open.md"]
        );
        assert.deepEqual(ignored, new Set(["private", "PRIVATE/hidden.md"]));
        assert.equal(
            store.state.docs[testId("hidden")]?.observedHash,
            testHash("old")
        );
        assert.equal(store.documentCount, 3);
    });

    it("rejects conflicting claims to one local file identity", async (context) => {
        const disk = new MemoryDisk();
        const content = bytes("same");
        await disk.userWrite("visible.md", content);
        const stat = await disk.stat("visible.md");
        assert.ok(stat);

        context.mock.method(disk, "listFilesRecursively", async () => ({
            files: [
                { path: "visible.md", stat: { ...stat, localId: "shared" } }
            ],
            blocked: []
        }));

        const store = await ClientStore.load(new MemoryPersistence());
        const journal = new SyncJournal(store);
        const observedHash = await hash(content);

        for (const id of ["hidden", "visible"]) {
            journal.setDoc(testId(id), {
                path: parseRelativePath(id + ".md"),
                localId: "shared",
                observedHash
            });
        }

        await assert.rejects(
            scanLocal(disk, journal),
            /Duplicate local file identity/u
        );
        assert.equal(journal.state.docs[testId("hidden")]?.path, "hidden.md");
        assert.equal(journal.state.docs[testId("visible")]?.path, "visible.md");
    });

    it("records each new file once even when two paths match the same initial server name", async (context) => {
        const disk = new MemoryDisk();
        await disk.userWrite("Note.md", bytes("one"));
        await disk.userWrite("note.md", bytes("two"));
        await disk.userWrite("new.md", bytes("three"));

        const store = await ClientStore.load(new MemoryPersistence());
        const journal = new SyncJournal(store);
        const writes = context.mock.method(journal, "setDoc");

        await scanLocal(disk, journal, {
            remoteDocs: {
                [testId("remote")]: vaultDoc("remote", "NOTE.md", 1, "one")
            }
        });
        await journal.commit();

        assert.equal(writes.mock.callCount(), 3);
        assert.equal(store.documentCount, 3);
        assert.equal(store.state.docs[testId("remote")]?.path, "Note.md");

        for (const [path, content] of disk.userFiles()) {
            const id = store.findDocumentId(parseRelativePath(path));
            assert.ok(id !== undefined);
            assert.equal(
                store.state.docs[id]?.observedHash,
                await hash(content)
            );
        }
    });

    it("leaves an ambiguous server name unclaimed when neither digest matches", async () => {
        const disk = new MemoryDisk();
        await disk.userWrite("Note.md", bytes("one"));
        await disk.userWrite("note.md", bytes("two"));
        const store = await ClientStore.load(new MemoryPersistence());
        const journal = new SyncJournal(store);

        await scanLocal(disk, journal, {
            remoteDocs: {
                [testId("remote")]: vaultDoc(
                    "remote",
                    "NOTE.md",
                    1,
                    "different"
                )
            }
        });
        await journal.commit();

        assert.equal(store.state.docs[testId("remote")], undefined);
        assert.equal(store.documentCount, 2);
        assert.notEqual(
            store.findDocumentId(parseRelativePath("note.md")),
            store.findDocumentId(parseRelativePath("Note.md"))
        );
    });

    it("skips reading unchanged files using stat.fingerprint across scans and restarts", async () => {
        const disk = new MemoryDisk();
        await disk.userWrite("a.md", bytes("alpha"));
        await disk.userWrite("b.md", bytes("beta"));

        const readPaths: string[] = [];

        disk.boundary = (label): void => {
            if (label.startsWith("read:snapshot:")) {
                readPaths.push(label.slice("read:snapshot:".length));
            }
        };

        const persistence = new MemoryPersistence();
        const first = new SyncJournal(await ClientStore.load(persistence));

        await scanLocal(disk, first);
        await first.commit();

        assert.deepEqual(readPaths.sort(), ["a.md", "b.md"]);

        readPaths.length = 0;

        const second = new SyncJournal(await ClientStore.load(persistence));

        await scanLocal(disk, second);

        assert.deepEqual(readPaths, []);

        // Explicitly dirty paths bypass fingerprint cache even if stat didn't change.
        await scanLocal(disk, second, {
            dirtyPaths: new Set([parseRelativePath("a.md")])
        });

        assert.deepEqual(readPaths, ["a.md"]);

        readPaths.length = 0;

        // Modifying only b.md reads only b.md.
        await disk.userWrite("b.md", bytes("beta-v2"));

        await scanLocal(disk, second);

        assert.deepEqual(readPaths, ["b.md"]);
    });

    it("does not reuse a digest after replacement with the same change token", async () => {
        const journal = new SyncJournal(
            await ClientStore.load(new MemoryPersistence())
        );
        const info = {
            fingerprint: "same",
            publicationId: parsePublicationId("original")
        };
        journal.setDoc(testId("one"), {
            ...info,
            path: parseRelativePath("a.bin"),
            observedHash: testHash("before")
        });
        await journal.commit();

        const replacement = journal.cachedHash(parseRelativePath("a.bin"), {
            ...info,
            publicationId: parsePublicationId("replacement")
        });

        assert.equal(replacement, undefined);
        assert.equal(
            journal.cachedHash(parseRelativePath("a.bin"), info),
            testHash("before")
        );
    });

    it("follows stable IDs through a swap even when the files have identical revision tokens", async (context) => {
        const disk = new MemoryDisk();
        const store = await ClientStore.load(new MemoryPersistence());
        const journal = new SyncJournal(store);
        journal.setDoc(testId("one"), {
            path: parseRelativePath("a.md"),
            localId: "1",
            fingerprint: "revision",
            observedHash: testHash("old-a")
        });
        journal.setDoc(testId("two"), {
            path: parseRelativePath("b.md"),
            localId: "2",
            fingerprint: "revision",
            observedHash: testHash("old-b")
        });
        await journal.commit();

        await disk.userWrite("a.md", bytes("edited two"));
        await disk.userWrite("b.md", bytes("edited one"));
        const stat = disk.stat.bind(disk);
        context.mock.method(disk, "stat", async (path: string) => {
            const info = await stat(path);
            return (
                info && {
                    ...info,
                    localId: path === "a.md" ? "2" : "1",
                    fingerprint: "revision"
                }
            );
        });
        const writes = context.mock.method(journal, "setDoc");

        await scanLocal(disk, journal);
        await journal.commit();

        assert.equal(writes.mock.callCount(), 2);
        assert.equal(
            store.findDocumentId(parseRelativePath("a.md")),
            testId("two")
        );
        assert.equal(
            store.findDocumentId(parseRelativePath("b.md")),
            testId("one")
        );
        assert.equal(
            store.state.docs[testId("one")]?.observedHash,
            await hash(bytes("edited one"))
        );
        assert.equal(
            store.state.docs[testId("two")]?.observedHash,
            await hash(bytes("edited two"))
        );
    });

    for (const growsDuringRead of [false, true]) {
        it(`tracks a renamed file that exceeds the size limit ${growsDuringRead ? "during" : "before"} reading`, async (context) => {
            const disk = new MemoryDisk();
            const store = await ClientStore.load(new MemoryPersistence());
            const journal = new SyncJournal(store);
            journal.setDoc(testId("one"), {
                path: parseRelativePath("small.md"),
                observedHash: testHash("old"),
                localId: "1"
            });
            await journal.commit();
            await store.saveSettings({ ...store.settings, maxFileSizeMB: 0 });

            await disk.userWrite("large.md", bytes("oversized"));
            const stat = disk.stat.bind(disk);
            context.mock.method(disk, "stat", async (path: string) => {
                const info = await stat(path);
                return (
                    info && {
                        ...info,
                        localId: "1",
                        size: growsDuringRead ? 0 : info.size
                    }
                );
            });

            const ignored = await scanLocal(disk, journal);
            await journal.commit();

            assert.ok(ignored.has(parseRelativePath("large.md")));
            assert.equal(
                store.findDocumentId(parseRelativePath("large.md")),
                testId("one")
            );
            assert.equal(
                store.state.docs[testId("one")]?.observedHash,
                testHash("old")
            );
            assert.equal(
                store.findDocumentId(parseRelativePath("small.md")),
                undefined
            );
        });
    }

    it("prefers unique moves to initial remote paths and never matches moves by empty content", async () => {
        const disk = new MemoryDisk();
        const store = await ClientStore.load(new MemoryPersistence());
        const journal = new SyncJournal(store);
        journal.setDoc(testId("old"), {
            path: parseRelativePath("old.md"),
            observedHash: await hash(bytes("note"))
        });
        journal.setDoc(testId("empty"), {
            path: parseRelativePath("empty.md"),
            observedHash: await hash(bytes(""))
        });
        await disk.userWrite("moved.md", bytes("note"));
        await disk.userWrite("blank.md", bytes(""));
        await disk.userWrite("new.md", bytes("new"));

        await scanLocal(disk, journal, {
            dirtyPaths: new Set(),
            remoteDocs: {
                [testId("peer")]: vaultDoc("peer", "moved.md", 1, "other"),
                [testId("blank")]: vaultDoc("blank", "Blank.md", 2, "")
            }
        });
        await journal.commit();

        assert.equal(
            store.findDocumentId(parseRelativePath("moved.md")),
            testId("old")
        );
        assert.equal(
            store.findDocumentId(parseRelativePath("blank.md")),
            testId("blank")
        );
        assert.notEqual(
            store.findDocumentId(parseRelativePath("new.md")),
            undefined
        );
        assert.equal(store.documentCount, 3);
    });

    it("keeps a pending write until the scan can verify the file's bytes", async () => {
        const disk = new MemoryDisk();
        const store = await ClientStore.load(new MemoryPersistence());
        const journal = new SyncJournal(store);
        const content = bytes("downloaded");
        const base = {
            version: parseVaultUpdateId(2),
            hash: await hash(content)
        };

        journal.setDoc(testId("a"), {
            path: parseRelativePath("a.md"),
            observedHash: testHash("old")
        });
        await journal.beginFile(testId("a"), {
            kind: "write",
            path: parseRelativePath("a.md"),
            resultHash: base.hash,
            base,
            baseVersion: parseVaultUpdateId(2)
        });
        await disk.userWrite("a.md", content);
        await store.saveSettings({ ...store.settings, maxFileSizeMB: 0 });

        const ignored = await scanLocal(disk, journal);

        assert.ok(ignored.has(parseRelativePath("a.md")));
        assert.equal(journal.state.inFlight?.[testId("a")]?.kind, "write");
        assert.equal(
            journal.state.docs[testId("a")]?.observedHash,
            testHash("old")
        );

        await store.saveSettings({ ...store.settings, maxFileSizeMB: 1 });
        await scanLocal(disk, journal);
        await journal.commit();

        assert.equal(store.state.inFlight, undefined);
        assert.deepEqual(store.state.docs[testId("a")]?.baseContent, base);
        assert.equal(store.state.docs[testId("a")]?.observedHash, base.hash);
    });

    it("does not infer a move when two unclaimed files match the missing content", async () => {
        const disk = new MemoryDisk();
        await disk.userWrite("old.md", bytes("same"));

        const store = await ClientStore.load(new MemoryPersistence());
        const journal = new SyncJournal(store);
        await scanLocal(disk, journal);
        await journal.commit();

        const id = store.findDocumentId(parseRelativePath("old.md"));
        assert.ok(id !== undefined);

        await disk.userRename("old.md", "one.md");
        await disk.userWrite("two.md", bytes("same"));

        await scanLocal(disk, journal);

        assert.equal(Object.keys(journal.state.docs).length, 3);
        assert.ok(journal.state.docs[id]);
        assert.equal(journal.state.docs[id].path, undefined);
        assert.equal(store.state.docs[id]?.path, "old.md");
    });

    it("infers moves by unique content hash to preserve document IDs", async () => {
        const disk = new MemoryDisk();
        await disk.userWrite("folder/a.md", bytes("alpha"));

        const store = await ClientStore.load(new MemoryPersistence());
        const journal = new SyncJournal(store);
        await scanLocal(disk, journal);
        await journal.commit();

        const id = store.findDocumentId(parseRelativePath("folder/a.md"));
        assert.ok(id !== undefined);

        await disk.userRename("folder/a.md", "moved/a.md");

        await scanLocal(disk, journal);

        assert.equal(journal.state.docs[id]?.path, "moved/a.md");
        assert.deepEqual(Object.keys(journal.state.docs), [id]);
    });
});
