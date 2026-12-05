/* eslint-disable @typescript-eslint/no-unsafe-type-assertion */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryDisk } from "../../../test-support/storage";
import { Database, createEmptyDatabase } from "../../src/persistence/database";
import type { ServerConfig } from "../../src/services/server-config";
import { LocalChangesDuringReconciliation } from "../../src/errors/errors";
import { LocalEventJournal } from "../../src/sync-operations/local-event-journal";
import { LocalEventType } from "../../src/sync-operations/local-events";
import { hash } from "../../src/utils/hash";
import { FilePlanExecutor } from "../../src/file-operations/file-plan-executor";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

test("an event arriving during planning invalidates a session created afterward", async () => {
    const f = await fixture({ "a.md": "A" });
    const planningLocalEventRevision = f.localEvents.revision;
    const planned = f.database.cloneState();
    planned.actualFileManifest.a = "remote.md";
    await f.disk.userRename("a.md", "user.md");
    await f.localEvents.record({
        type: LocalEventType.Move,
        oldPath: "a.md",
        relativePath: "user.md",
        changeId: "user-rename"
    });

    await assert.rejects(
        f.files.executeFilePlan(
            planned,
            {},
            f.localEvents,
            planningLocalEventRevision
        ),
        LocalChangesDuringReconciliation
    );
    assert.deepEqual(f.disk.userFiles(), new Map([["user.md", bytes("A")]]));
    assert.equal(f.database.state.actualFileManifest.a, "a.md");
});

test("a host rename during source inspection prevents the library rename", async () => {
    const f = await fixture({ "a.md": "A" });
    const planningLocalEventRevision = f.localEvents.revision;
    const planned = f.database.cloneState();
    planned.actualFileManifest.a = "remote.md";
    let notified = false;
    f.disk.boundary = async (label): Promise<void> => {
        if (notified || label !== "read:stat:a.md") {
            return;
        }

        notified = true;
        await f.disk.userRename("a.md", "user.md");
        await f.localEvents.record({
            type: LocalEventType.Move,
            oldPath: "a.md",
            relativePath: "user.md",
            changeId: "user-rename"
        });
    };

    await assert.rejects(
        f.files.executeFilePlan(
            planned,
            {},
            f.localEvents,
            planningLocalEventRevision
        ),
        LocalChangesDuringReconciliation
    );
    assert(notified);
    assert.deepEqual(f.disk.userFiles(), new Map([["user.md", bytes("A")]]));
});

test("an interrupted swap saves completed moves and replays host events with the old server cursor", async () => {
    const f = await fixture({ "a.md": "A", "b.md": "B" });
    const planningLocalEventRevision = f.localEvents.revision;
    const planned = f.database.cloneState();
    planned.actualFileManifest = { a: "b.md", b: "a.md" };
    planned.lastSeenUpdateId = 1;
    let notified = false;
    f.disk.boundary = async (label): Promise<void> => {
        if (notified || label !== "visible:rename:b.md->b (conflict b).md") {
            return;
        }

        notified = true;
        await f.disk.userRename("b (conflict b).md", "user.md");
        await f.localEvents.record({
            type: LocalEventType.Move,
            oldPath: "b (conflict b).md",
            relativePath: "user.md",
            changeId: "user-rename"
        });
    };

    await assert.rejects(
        f.files.executeFilePlan(
            planned,
            {},
            f.localEvents,
            planningLocalEventRevision
        ),
        LocalChangesDuringReconciliation
    );
    assert(notified);
    assert.deepEqual(f.database.state.actualFileManifest, {
        a: "a.md",
        b: "user.md"
    });
    assert.equal(f.database.state.lastSeenUpdateId, 0);
    assert.equal(f.database.state.lastAppliedLocalChangeId, "user-rename");
    assert.deepEqual(
        f.disk.userFiles(),
        new Map([
            ["a.md", bytes("A")],
            ["user.md", bytes("B")]
        ])
    );
});

test("events between documents advance the checkpoint without repurposing a replacement file", async () => {
    const f = await fixture({ "a.md": "A", "b.md": "B" });
    const planningLocalEventRevision = f.localEvents.revision;
    const planned = f.database.cloneState();
    planned.actualFileManifest = { a: "remote-a.md", b: "remote-b.md" };
    let notified = false;
    f.disk.boundary = async (label): Promise<void> => {
        if (notified || label !== "visible:rename:a.md->remote-a.md") {
            return;
        }

        notified = true;
        await f.disk.userRename("b.md", "user.md");
        await f.localEvents.record({
            type: LocalEventType.Move,
            oldPath: "b.md",
            relativePath: "user.md",
            changeId: "user-rename"
        });
        await f.disk.userWrite("b.md", bytes("replacement"));
        await f.localEvents.record({
            type: LocalEventType.Create,
            path: "b.md",
            changeId: "user-create"
        });
    };

    await f.files.executeFilePlan(
        planned,
        {},
        f.localEvents,
        planningLocalEventRevision
    );
    assert(notified);
    assert.equal(f.database.state.actualFileManifest.b, "user.md");
    assert.equal(f.database.state.lastAppliedLocalChangeId, "user-create");
    assert.deepEqual(
        f.disk.userFiles(),
        new Map([
            ["remote-a.md", bytes("A")],
            ["user.md", bytes("B")],
            ["b.md", bytes("replacement")]
        ])
    );
    assert.equal(
        new Set(Object.values(f.database.state.actualFileManifest)).size,
        3
    );
});

test("a destination created after collision checks remains intact without a notification", async () => {
    const f = await fixture({ "a.md": "A" });
    const planningLocalEventRevision = f.localEvents.revision;
    const planned = f.database.cloneState();
    planned.actualFileManifest.a = "b.md";
    let created = false;
    f.disk.boundary = async (label): Promise<void> => {
        if (created || label !== "before:rename:a.md->b.md") {
            return;
        }

        created = true;
        await f.disk.userWrite("b.md", bytes("user file"));
    };

    await assert.rejects(
        f.files.executeFilePlan(
            planned,
            {},
            f.localEvents,
            planningLocalEventRevision
        ),
        /Destination exists/
    );
    assert(created);
    assert.deepEqual(
        f.disk.userFiles(),
        new Map([
            ["a.md", bytes("A")],
            ["b.md", bytes("user file")]
        ])
    );
    assert.equal(f.database.state.actualFileManifest.a, "a.md");
});

async function fixture(contents: Record<string, string>): Promise<{
    disk: MemoryDisk;
    database: Database;
    files: FilePlanExecutor;
    localEvents: LocalEventJournal;
}> {
    const disk = new MemoryDisk();
    const initial = createEmptyDatabase("test");
    initial.lastSeenUpdateId = 0;
    for (const [path, text] of Object.entries(contents)) {
        await disk.userWrite(path, bytes(text));
        const id = path.slice(0, -3);
        initial.actualFileManifest[id] = path;
        initial.documents[id] = { observedHash: await hash(bytes(text)) };
    }

    let saved = structuredClone(initial);
    const database = new Database(
        initial,
        "test",
        async (state): Promise<void> => {
            saved = structuredClone(state);
        },
        async () => structuredClone(saved)
    );
    const config = {
        getConfig: async () => ({ mergeableFileExtensions: ["md"] })
    } as ServerConfig;
    const files = new FilePlanExecutor(disk, database, config);
    const localEvents = new LocalEventJournal(
        async () => files.readWorkingIdentityState(),
        () => undefined,
        { entries: [], save: async (): Promise<void> => undefined }
    );
    return { disk, database, files, localEvents };
}
