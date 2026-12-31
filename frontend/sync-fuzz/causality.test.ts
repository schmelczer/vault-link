import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Expectations } from "./expectations.ts";
import { checkNames } from "./namespace.ts";
import { bytes, digest } from "./oracle.ts";
import { createFaults } from "./faults.ts";
import { locateEdit } from "./observations.ts";
import type { Attempt, Ledger } from "./types.ts";

const path = "note.md";
const hash = digest(bytes("first"));

test("a different writer's offline deletion cannot justify a server deletion", () => {
    const model = new Expectations();
    const ledger: Ledger = { acks: new Map() };
    model.replica("A").started = true;
    model.change("A", path, bytes("first"));
    model.change("B", path, undefined);
    model.recordWindow(ledger, 2);

    const removal = put(null, "A");
    const events = new Map([
        [1, put(path, "A")],
        [2, removal]
    ]);

    assert.throws(() => checkNames(events, ledger), /unexplained deletion/);
    removal.actor = "B";
    checkNames(events, ledger);
});

test("a mover cannot publish another writer's unpublished bytes", () => {
    const model = new Expectations();
    model.replica("B").started = true;
    const offline = bytes("private");
    const dest = "moved.md";

    model.change("A", path, offline);
    model.change("B", dest, offline, { local: bytes("first") });
    model.change("B", path, undefined);
    model.moveObligations(path, dest);

    const submit = (actor: string) =>
        model.checkUpload(dest, digest(offline), actor);
    assert.throws(() => submit("B"), /unseen|unauthored/);

    model.replica("A").started = true;
    model.offer("A");
    submit("A");
    assert.throws(() => submit("B"), /unseen/);
});

test("audit runs even when a mutation changes disk and then fails", async () => {
    const observed: string[] = [];
    let disk = "saved";
    const faults = createFaults(
        () => {},
        async () => {
            observed.push(disk);
        }
    );
    const fs = faults.instrument(
        {
            async write() {
                disk = "partial";
                throw Error("EIO");
            }
        },
        "fs"
    );

    await assert.rejects(fs.write(), /EIO/);

    assert.deepEqual(observed, ["partial"]);
});

test("a revision dispatched before a revert cannot discharge the new save", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "save-generation-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const attempt = put(path, "A");
    attempt.authoredThrough = 1;
    const ledger: Ledger = {
        acks: new Map(),
        attempts: new Map([["id", [attempt]]])
    };

    const server = {
        async get(url: string) {
            if (url === "/vault-snapshot") {
                return Response.json({
                    headEventId: 1,
                    stateTag: "1:tag",
                    documents: []
                });
            }

            if (url.includes("upload-status")) {
                return Response.json({ version: 1, hasHistory: true });
            }

            return new Response("first");
        }
    };

    const verify = () =>
        locateEdit(
            root,
            path,
            hash,
            async () => ({}),
            ledger,
            server,
            0,
            new Set(),
            undefined,
            3
        );

    await assert.rejects(verify(), /no recoverable copy/);
    attempt.authoredThrough = 3;
    assert.equal(await verify(), "server");
});

function put(name: string | null, actor: string): Attempt {
    return {
        actor,
        documentId: "doc",
        request: {
            deviceId: actor,
            requestId: "id",
            baseStateTag: "0:empty",
            parentVersionId: name ? null : 1,
            path: name,
            ...(name && { hash })
        }
    };
}
