import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPrepared } from "./checkpoint.ts";
import { Coverage, observeFeatures } from "./coverage.ts";
import { Downloads } from "./delivery.ts";
import { Expectations } from "./expectations.ts";
import { comparable, metamorphic, variants } from "./metamorphic.ts";
import { checkNames } from "./namespace.ts";
import { bytes, digest } from "./oracle.ts";
import { Progress } from "./progress.ts";
import { documentEdits, lifecycle } from "./properties.ts";
import { shrinkScenario } from "./shrink.ts";
import type { Attempt, Delivery, Ledger, Scenario } from "./types.ts";
import { validate } from "./validate.ts";

test("a durable upload receipt must match every field used during recovery", () => {
    const attempt = events("a.md").get(1)!;
    const row = {
        kind: "upload" as const,
        requestId: "0",
        baseStateTag: "0",
        parentVersionId: null,
        path: "a.md",
        hash: "initial"
    };
    const sync = {
        vaultKey: "test",
        docs: {},
        remoteDocs: {},
        inFlight: { d: row }
    };

    checkPrepared({ sync }, attempt);

    assert.throws(
        () => checkPrepared({ sync }, { ...attempt, documentId: "other" }),
        /not durable/
    );

    for (const wrong of [
        { baseStateTag: "1" },
        { parentVersionId: 1 },
        { path: "b.md" },
        { hash: "other" }
    ]) {
        const stored = {
            sync: { ...sync, inFlight: { d: { ...row, ...wrong } } }
        };

        assert.throws(
            () => checkPrepared(stored, attempt),
            /durable receipt differs/
        );
    }
});

test("a remote save is unavailable to another actor until received for the correct path", () => {
    const model = new Expectations();
    const body = bytes("only A");
    const hash = digest(body);
    model.replica("A").started = true;
    const b = model.replica("B");
    b.started = true;

    model.change("A", "a.md", body);
    model.checkUpload("a.md", hash, "A");
    const upload = () => model.checkUpload("a.md", hash, "B");

    assert.throws(upload, /unseen upload/);
    b.received("elsewhere", hash);
    assert.throws(upload, /unseen upload/);
    b.received("a.md", hash);
    upload();
});

test("only completed transfers count as observed inputs, including split streams", async () => {
    const events: Delivery[] = [];
    const downloads = new Downloads((event) => events.push(event));
    const manifest = downloads.track("vault-snapshot", undefined);
    const path = "documents/d/versions/1/content";
    const data = bytes("hello");
    const download = { id: "d", version: 1, path: "a.md", hash: digest(data) };

    await manifest
        .delivered(
            Response.json({
                headEventId: 1,
                stateTag: "1:first",
                documents: [
                    { documentId: "d", contentVersion: 1, path: "a.md" }
                ]
            })
        )
        .json();
    const chunks: number[] = [];
    const stream = downloads.track(
        path,
        (chunk) => chunks.push(chunk.length),
        2
    );
    stream.consume!(data);

    assert.deepEqual(chunks, [2, 2, 1]);
    assert.equal(events.length, 1);
    assert(
        events[0] &&
            "seenHead" in events[0] &&
            events[0].tag === "1:first" &&
            !events[0].reset
    );
    stream.delivered(new Response());
    assert.deepEqual(events.at(-1), { download });

    const buffered = downloads.track(path, undefined);
    await buffered
        .delivered(new Response("partial", { status: 503 }))
        .arrayBuffer();
    const response = buffered.delivered(new Response("hello"));

    assert.equal(events.length, 2);
    await response.arrayBuffer();
    assert.deepEqual(events.slice(1), [{ download }, { download }]);

    await manifest
        .delivered(
            Response.json({
                headEventId: 1,
                stateTag: "1:second",
                historyReset: true,
                documents: []
            })
        )
        .json();
    await buffered.delivered(new Response("hello")).arrayBuffer();

    const reset = events.at(-2);
    assert(
        reset && "seenHead" in reset && reset.reset && reset.tag === "1:second"
    );
    assert.deepEqual(events.at(-1), {
        download: { id: "d", version: 1, hash: digest(data) }
    });
});

test("coalesced moves are valid but an extra round trip and an unrequested deletion fail", () => {
    const ledger: Ledger = {
        acks: new Map(),
        names: [
            {
                through: 4,
                changes: [
                    {
                        sequence: 1,
                        path: "via",
                        from: "old",
                        deleted: false,
                        since: 1
                    },
                    {
                        sequence: 2,
                        path: "new",
                        from: "via",
                        deleted: false,
                        since: 1
                    }
                ]
            }
        ]
    };

    checkNames(events("old", "new"), ledger);
    checkNames(events("old", "via", "new"), ledger);

    assert.throws(
        () => checkNames(events("old", "new", "old", "new"), ledger),
        /unexplained rename/
    );
    assert.throws(
        () => checkNames(events("old", null), ledger),
        /unexplained deletion/
    );
    assert.throws(
        () => checkNames(events("old", "old"), ledger),
        /redundant rename/
    );
});

test("a staged child requires the original writer, document ID and a real blocker", () => {
    const id = "582e93d0-6b5b-40d5-b253-14b154233fb5";
    const path = "old.md/child.txt";
    const temporary = `old.md (conflict ${id})/child.txt`;
    const hash = digest(bytes("replacement"));
    const model = new Expectations();
    model.replica("A").started = true;
    model.change("A", "old.md", undefined);
    model.change("A", path, bytes("replacement"));

    model.checkUpload(temporary, hash, "A", id);

    assert.throws(() => model.checkUpload(temporary, hash, "A", "wrong"));
    assert.throws(() => model.checkUpload(temporary, hash, "B", id));
    assert.throws(() => model.checkUpload(temporary, "wrong", "A", id));

    const ledger: Ledger = { acks: new Map() };
    model.recordWindow(ledger, 4);
    const original = events("old.md", null);
    const replacement = events(temporary, path);
    const upload = replacement.get(1)!;
    const rename = replacement.get(2)!;

    for (const attempt of [upload, rename]) {
        attempt.documentId = id;
        attempt.actor = "A";
        attempt.authoredThrough = model.authoredThrough;
    }

    const commits = new Map([
        [1, original.get(1)!],
        [2, upload],
        [3, original.get(2)!],
        [4, rename]
    ]);
    checkNames(commits, ledger);

    const premature = new Map(commits);
    premature.delete(3);
    assert.throws(() => checkNames(premature, ledger), /unexplained rename/);

    rename.actor = "B";
    assert.throws(() => checkNames(commits, ledger), /unexplained rename/);

    rename.actor = "A";
    upload.authoredThrough = 1;
    assert.throws(() => checkNames(commits, ledger), /unexplained rename/);
});

test("a future edit cannot explain an earlier dispatch with a late commit", () => {
    const model = new Expectations();
    const ledger: Ledger = { acks: new Map() };
    const commits = events("a.md", null);
    const deletion = commits.get(2)!;

    model.replica("A").started = true;
    model.change("A", "a.md", bytes("initial"));
    deletion.authoredThrough = model.authoredThrough;
    model.change("A", "a.md", undefined);
    model.recordWindow(ledger, 2);

    assert.throws(() => checkNames(commits, ledger), /unexplained deletion/);

    deletion.authoredThrough = model.authoredThrough;
    checkNames(commits, ledger);
});

test("a single replacement authorizes removal of its target and movement of its source", () => {
    const ledger: Ledger = {
        acks: new Map(),
        names: [
            {
                through: 4,
                changes: [
                    {
                        sequence: 1,
                        path: "target",
                        from: "source",
                        replace: true,
                        deleted: false,
                        since: 2
                    }
                ]
            }
        ]
    };
    const commits = events("source", "target", null, "target");
    commits.get(2)!.documentId = "occupied";
    commits.get(2)!.request.hash = "prior";
    commits.get(3)!.documentId = "occupied";

    checkNames(commits, ledger);

    ledger.names![0]!.changes[0]!.replace = false;
    assert.throws(() => checkNames(commits, ledger), /unexplained deletion/);
});

test("progress bounds cannot be reset by unrelated writes, commits or gate changes", () => {
    const progress = new Progress();
    const request = events("x").get(1)!.request;
    const read = (actor: string) => progress.downloaded(actor, "d", 1, "x");
    const conflict = () => progress.conflict("A", "d", request);

    for (let i = 0; i < 6; i++) {
        read("A");
        conflict();
    }

    read("B");
    progress.action(["write", "B", "unrelated.txt", "value"]);
    progress.action(["atomic", "A", "y", "other"]);
    progress.action(["arm", "B", "test", "*", "hold"]);
    progress.accepted("other", 2);
    assert.throws(() => read("A"), /repeated download/);
    assert.throws(conflict, /repeated conflict/);

    progress.accepted("d", 2);
    read("A");
    conflict();
    progress.action(["atomic", "A", "x", "changed"]);
    read("A");
    progress.accepted("d", 3);
    conflict();
});

test("guided runs learn from observed transitions and retain replayable neighbors", (t) => {
    const root = mkdtempSync(join(tmpdir(), "coverage-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, "trace.json");
    const coverage = new Coverage();
    const observed = new Set<string>();
    const a: Scenario = {
        version: 1,
        idSeed: 1,
        steps: [["start", "A"], ["pause", "A"], ["settle"]]
    };
    const b: Scenario = {
        ...a,
        steps: [["start", "A"], ["resume", "A"], ["settle"]]
    };
    writeFileSync(file, JSON.stringify(a));

    observeFeatures({ actor: "A", transition: "recovery" }, observed);
    coverage.accept(a, file, observed);
    coverage.accept(b, file, new Set());
    const neighbor = coverage.neighbor(42);

    assert(coverage.score(a) > coverage.score(b));
    assert(neighbor);
    validate(neighbor);
    assert.deepEqual(neighbor.steps, a.steps);
    assert.equal(neighbor.idSeed, 42);
    assert(neighbor.chunkBytes);
});

test("equivalent histories preserve content, path and parent order within each identity", () => {
    for (const variant of variants) {
        validate(metamorphic(42, variant));
    }

    const baseline = comparable(
        [
            [1, null, "a", false, "x"],
            [2, null, "b", false, "y"],
            [1, 1, "c", false, null]
        ],
        "control"
    );
    const relocated = comparable(
        [
            [1, null, "mirror/b", false, "y"],
            [2, null, "mirror/a", false, "x"],
            [2, 2, "mirror/c", false, null]
        ],
        "relocate"
    );

    assert.deepEqual(relocated, baseline);
    assert.notDeepEqual(
        comparable(
            [
                [1, null, "a", false, "x"],
                [2, null, "b", false, "y"]
            ],
            "control"
        ),
        baseline
    );
    assert.throws(
        () =>
            comparable(
                [
                    [1, null, "a", false, "x"],
                    [1, null, "b", false, null]
                ],
                "control"
            ),
        /lost its parent/
    );
});

test("structured edits enumerate all independent orders and agree on one final rendering", () => {
    const steps = documentEdits(() => 0, ["A", "B", "C"], "notes");
    const revisions = steps.find((step) => step[0] === "revisions")!;
    const final = steps.find((step) => step[0] === "expect")!;

    assert.equal(
        new Set(revisions[2].map((order) => JSON.stringify(order))).size,
        6
    );

    for (const order of revisions[2]) {
        assert.equal(order.length, 3);
        assert.equal(order.at(-1), final[2]);
    }

    const paired = documentEdits((n) => n - 1, ["A", "B", "C"], "notes");
    const saves = paired.filter((step) => step[0] === "atomic");
    const finished = paired.find((step) => step[0] === "expect")!;

    assert.equal(saves.length, 3);

    for (const [i, save] of saves.entries()) {
        const marker = "revised-" + i;
        assert.equal(String(save[3]).split(marker).length, 3);
        assert.equal(String(finished[2]).split(marker).length, 3);
    }

    assert(!String(finished[2]).includes("base-"));

    const long = lifecycle(42, 1024);
    validate(long);
    assert.equal(long.steps.filter(([op]) => op === "atomic").length, 1024);
});

test("semantic shrinking preserves references without rewriting matching contents", async () => {
    const trace: Scenario = {
        version: 1,
        cli: ["B"],
        latency: "wan",
        steps: [
            ["start", "A"],
            ["start", "B"],
            ["atomic", "A", "notes/file.md", "notes/file.md"],
            ["notify", "A", "notes/file.md"],
            ["elapse", 100],
            ["settle"]
        ]
    };
    const attempts = new Map<string, number>();

    const reduced = await shrinkScenario(trace, async (candidate) => {
        const key = JSON.stringify(candidate);
        attempts.set(key, (attempts.get(key) ?? 0) + 1);
        const save = candidate.steps.find((step) => step[0] === "atomic");

        return (
            save?.[3] === "notes/file.md" &&
            candidate.steps.some(
                (step) => step[0] === "notify" && step[2] === save[2]
            )
        );
    });

    assert.equal(attempts.get(JSON.stringify(reduced)), 2);
    assert.equal(reduced.latency, undefined);
    assert.deepEqual(reduced.cli, []);
    assert.deepEqual(reduced.steps, [
        ["atomic", "A", "x.md", "notes/file.md"],
        ["notify", "A", "x.md"],
        ["settle"]
    ]);
    assert.equal(trace.steps[2]![2], "notes/file.md");
});

function events(...names: (string | null)[]) {
    const commits = new Map<number, Attempt>();

    for (const [i, path] of names.entries()) {
        commits.set(i + 1, {
            documentId: "d",
            request: {
                requestId: String(i),
                deviceId: "A",
                path,
                parentVersionId: i || null,
                baseStateTag: String(i),
                ...(i === 0 && { hash: "initial" })
            }
        });
    }

    return commits;
}
