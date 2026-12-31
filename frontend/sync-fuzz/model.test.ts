import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { endurance, interruptedUpgrade, watchedVault } from "./campaigns.ts";
import { Expectations } from "./expectations.ts";
import { createFaults } from "./faults.ts";
import { selectMutations, verdict } from "./mutation-matrix.ts";
import { mutations } from "./mutations.ts";
import { locateEdit } from "./observations.ts";
import { bytes, digest } from "./oracle.ts";
import {
    checkReference,
    choices,
    commitOrders,
    referenceScenario
} from "./reference.ts";
import type { Attempt, Ledger } from "./types.ts";
import { validate } from "./validate.ts";

const path = "note.md";
const title = bytes("one\n\nbody\n\nend");
const a = bytes("ONE\n\nbody\n\nend");
const b = bytes("one\n\nBODY\n\nend");
const ab = bytes("ONE\n\nBODY\n\nend");

test("neither the last writer nor a stranger can publish a merge before learning its inputs", () => {
    const model = pendingMerge();
    const reader = model.replica("C");
    const send = (actor: string) => model.checkUpload(path, digest(ab), actor);

    assert.throws(() => send("B"), /unseen upload/);
    assert.throws(() => send("A"), /unseen upload/);

    reader.received(path, digest(b));
    reader.received("elsewhere", digest(a));

    assert.throws(() => send("C"), /unseen upload/);

    model.replica("B").received(path, digest(a));
    reader.received(path, digest(a));

    send("B");
    send("C");
});

test("an explicit rendering does not grant knowledge and a completed partial merge carries both inputs", () => {
    const model = pendingMerge();
    const c = bytes("one\n\nbody\n\nEND");
    const abc = bytes("ONE\n\nBODY\n\nEND");

    model.change("C", path, c, { overwrite: true, seen: title });
    model.allow(path, ab, undefined, ["A", "B"]);
    model.change(undefined, path, abc);
    const send = () => model.checkUpload(path, digest(abc), "C");

    assert.throws(send, /unseen upload/);
    model.replica("C").received(path, digest(a));
    assert.throws(send, /unseen upload/);
    model.replica("C").received(path, digest(ab));
    send();

    const ledger: Ledger = { acks: new Map() };
    model.recordWindow(ledger, 4);

    assert.equal(ledger.orderedSaves?.[0]?.writers.size, 3);
    assert.equal(ledger.orderedSaves?.[0]?.merges?.get(digest(ab))?.size, 2);
    assert.equal(ledger.orderedSaves?.[0]?.merges?.get(digest(abc))?.size, 3);
});

test("preservation accepts a verified contribution but fails at the first missing copy", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "preservation-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const model = pendingMerge();
    const ledger: Ledger = { acks: new Map() };
    const server = {
        get: async (): Promise<Response> =>
            assert.fail("unexpected server request")
    };
    const verify = () =>
        locateEdit(
            root,
            path,
            digest(a),
            async () => ({}),
            ledger,
            server,
            0,
            new Set(),
            (hash) => model.preserves(path, digest(a), hash)
        );

    await writeFile(join(root, path), ab);

    assert.equal(await verify(), "file");

    const disk = createFaults(
        () => {},
        async () => {
            await verify();
        }
    ).instrument(
        {
            write: async (data: Buffer) => writeFile(join(root, path), data)
        },
        "fs"
    );

    await assert.rejects(disk.write(b), /no recoverable copy/);
    await disk.write(ab);
});

test("the reference model rejects an unreachable intermediate commit even after a correct final result", () => {
    const events = new Map<number, Attempt>();
    const fields = ["A-old", "B-old", "C-old"];
    const send = (id: number, actor: string, parent: number | null) => {
        const documentId = String(id);
        const value =
            "Document " +
            id +
            "\n\n" +
            fields.join("\n\nStable paragraph.\n\n") +
            "\n";

        events.set(events.size + 1, {
            actor,
            documentId,
            request: {
                requestId: String(events.size),
                deviceId: actor,
                path: id === 0 ? "one.md" : "two.md",
                parentVersionId: parent,
                hash: digest(bytes(value)),
                baseStateTag: "tag"
            }
        });
    };

    send(0, "A", null);
    send(1, "A", null);
    fields[1] = "B-new";
    send(0, "B", 1);
    fields[0] = "A-new";
    send(0, "A", 3);
    fields[2] = "C-new";
    send(0, "C", 4);

    checkReference("xxx", events, "BAC");
    assert.throws(
        () => checkReference("xxx", events, "ABC"),
        /divergent commit/
    );

    const middle = events.get(4)!;
    middle.documentId = "1";
    assert.throws(
        () => checkReference("xxx", events),
        /logical document changed/
    );
    middle.documentId = "0";
    middle.request.parentVersionId = 1;
    assert.throws(
        () => checkReference("xxx", events),
        /incorrect causal parent/
    );
    middle.request.parentVersionId = 3;
    middle.request.hash = digest(bytes("A only"));
    assert.throws(
        () => checkReference("xxx", events),
        /unreachable merged revision/
    );
});

test("bounded histories cover all assignments, crash recovery and writer orders", () => {
    assert.equal(new Set(choices).size, 12);
    assert.equal(new Set(commitOrders).size, 6);

    for (const choice of choices) {
        validate(referenceScenario(choice, 0));
        validate(referenceScenario(choice, 42, 3));

        for (const order of commitOrders) {
            const trace = referenceScenario(choice, 42, 0, order);

            validate(trace);
            assert.equal(trace.referenceOrder, order);
        }
    }

    assert.throws(() =>
        validate({ ...referenceScenario("xxx", 42), referenceOrder: "AAB" })
    );
    assert.throws(() => referenceScenario("xdd", 42));
});

test("adapter campaigns use real discovery, interrupted checkpoints and empty-vault checks", () => {
    const watch = watchedVault(1, 4);
    const reuse = endurance(1, 4);

    for (const scenario of [
        watch,
        reuse,
        interruptedUpgrade(1, true),
        interruptedUpgrade(1, false)
    ]) {
        validate(scenario);
    }

    assert(!watch.steps.some(([op]) => op === "notify"));
    assert.equal(watch.steps.filter(([op]) => op === "watched").length, 16);
    assert.equal(reuse.steps.filter(([op]) => op === "monitor").length, 5);
});

test("defect scores distinguish survivors from unexpected failures", () => {
    const [defect] = selectMutations("unseen-merge");
    assert(defect);
    const failure = Error("unseen upload by B");

    assert.equal(selectMutations("all").length, mutations.length);
    assert.throws(() => selectMutations("unknown"));
    assert.equal(verdict(defect), "survived");
    assert.equal(verdict(defect, failure), "detected");
    assert.equal(
        verdict(defect, Error("unrelated timeout")),
        "unexpected failure"
    );
    assert.equal(
        verdict(defect, new AggregateError([failure], failure.message)),
        "unexpected failure"
    );
});

function pendingMerge() {
    const model = new Expectations();

    for (const name of ["A", "B", "C"]) {
        const replica = model.replica(name);
        replica.started = true;
        replica.local.write(path, title);
    }

    model.change("A", path, title);
    model.shared(["A", "B", "C"], model.authored).confirm(1);
    model.change("A", path, a, { overwrite: true, seen: title });
    model.change("B", path, b, { overwrite: true, seen: title });

    return model;
}
