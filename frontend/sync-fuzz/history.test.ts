import assert from "node:assert/strict";
import { test } from "node:test";
import { Expectations } from "./expectations.ts";
import { checkHistory, recordAttempt } from "./history.ts";
import { bytes, digest, Tree } from "./oracle.ts";
import type { Ledger } from "./types.ts";

test("intermediate uploads need eligible authored bytes at that path before dispatch", () => {
    const model = new Expectations();
    const actor = model.replica("A");
    actor.started = true;
    actor.configure({ ignorePatterns: ["private"] });

    const check = (path: string, value: string) =>
        model.checkUpload(path, digest(bytes(value)), "A");

    model.change("A", "private/x", bytes("secret"));
    model.change("A", "x", bytes("Hello world"));
    model.change("A", "elsewhere", bytes("Hello"));

    assert.throws(() => check("private/x", "secret"), /excluded upload/);
    assert.throws(() => check("x", "Hello"), /unauthored/);
    check("x", "Hello world");

    actor.configure({ ignorePatterns: [] });
    model.offer("A");
    check("private/x", "secret");
    model.shared(["A"], model.authored).confirm(3);

    model.change("A", "x", bytes("updated"));
    assert.throws(() => check("x", "Hello world"), /unauthored/);
    check("x", "updated");
});

test("a superseded private edit is never made eligible by reconnection", () => {
    const model = new Expectations();
    const initial = bytes("draft");
    const saved = bytes("finished");

    model.change("A", "x", initial);
    model.change("A", "x", saved, { overwrite: true, seen: initial });
    model.replica("A").started = true;
    model.offer("A");

    assert.throws(() => model.checkUpload("x", digest(initial)), /unauthored/);
    model.checkUpload("x", digest(saved));
});

test("both competing values must survive at the right names even if the winning reply was lost", async () => {
    const { ledger, server } = history(2);
    const model = new Expectations();
    const path = "x.bin";
    const sibling = "x (conflict 12345678-0000-0000-0000-000000000001).bin";
    const wrong = new Tree();

    model.change("A", path, bytes("1"));
    model.change("B", path, bytes("2"), { overwrite: true });
    wrong.write(path, bytes("2"));
    wrong.write(sibling, bytes("1"));
    model.shared(["A", "B"], wrong).confirm(2, ledger);

    await assert.rejects(
        checkHistory(server, ledger),
        /first accepted conflict/
    );
});

test("history walks every page after deletion and checks lost replies against immutable content", async () => {
    const { ledger, server, pages, content } = history(10);

    await checkHistory(server, ledger);

    assert.deepEqual(pages, [12, 3]);

    content.set(4, "corrupted");
    await assert.rejects(checkHistory(server, ledger), /history at version 4/);
});

test("historical receipt probes catch a premature result even after successful deletion", async () => {
    const { ledger, server } = history(2);
    const probes: string[] = [];
    let premature = false;
    const observed = {
        async get(path: string) {
            const { pathname, searchParams } = new URL(
                path,
                "http://localhost"
            );
            const tag = searchParams.get("baseStateTag");

            if (!pathname.endsWith("/upload-status") || tag === "final") {
                return server.get(path);
            }

            const id = searchParams.get("requestId");
            const head = Number(tag?.split(":")[0]);
            const version = id === "delete" ? 3 : Number(id);
            probes.push(id + "@" + head);

            return Response.json({
                hasHistory: head >= 1,
                version:
                    head >= version || (premature && id === "delete")
                        ? version
                        : null
            });
        }
    };

    await checkHistory(observed, ledger, true);

    assert.deepEqual(probes.sort(), ["1@0", "1@1", "2@1", "2@2", "delete@2"]);
    premature = true;
    await assert.rejects(
        checkHistory(observed, ledger, true),
        /incorrect upload status for delete through 2/
    );
});

test("one writer's history may coalesce saves but cannot reorder them or invent a revert", async () => {
    // The server committed 1, 2, 3, then deleted the file. No final disk
    // comparison, event count or explicit revisions command can help here.
    for (const [authored, valid] of [
        [["1", "2", "3"], true],
        [["1", "skipped", "2", "3"], true],
        [["2", "1", "3"], false],
        [["2", "1", "2", "3"], true],
        [["1", "3"], false]
    ] as const) {
        const { ledger, server } = history(3);
        const model = new Expectations();
        model.replica("A").started = true;
        model.replica("B").started = true;

        for (const value of authored) {
            model.change("A", "x.bin", bytes(value));
        }

        model.shared(["B"], model.authored).confirm(2, ledger);
        model.change("A", "x.bin", undefined);
        model.shared(["A", "B"], new Tree()).confirm(4, ledger);

        if (valid) {
            await checkHistory(server, ledger);
        } else {
            await assert.rejects(
                checkHistory(server, ledger),
                /out-of-order save/
            );
        }
    }
});

test("merged revisions can repeat a contribution but cannot revive a superseded save", async () => {
    const { ledger, server } = history(3);
    const first = digest(bytes("1"));
    const second = digest(bytes("2"));
    const combined = digest(bytes("3"));
    const peer = digest(bytes("peer"));
    const inputs = new Map([
        ["A", second],
        ["B", peer]
    ]);

    ledger.orderedSaves = [
        {
            path: "x.bin",
            since: 0,
            through: 3,
            moved: false,
            writers: new Map([
                ["A", [first, second]],
                ["B", [peer]]
            ]),
            merges: new Map([[combined, inputs]])
        }
    ];

    for (const attempts of ledger.attempts!.values()) {
        attempts[0]!.actor = "A";
    }

    await checkHistory(server, ledger);

    inputs.set("A", first);

    await assert.rejects(checkHistory(server, ledger), /out-of-order save/);
});

test("a correct final merge cannot conceal a lost contribution in the middle", async () => {
    const { ledger, server } = history(4);
    const revision = (value: string) => digest(bytes(value));
    const window = {
        path: "x.bin",
        since: 1,
        through: 4,
        sequences: [
            ["2", "2+3", "4"].map(revision),
            ["3", "2+3", "4"].map(revision)
        ]
    };
    ledger.revisions = [window];

    await assert.rejects(checkHistory(server, ledger), /unexpected revisions/);

    window.sequences = [["2", "3", "4"].map(revision)];

    await checkHistory(server, ledger);

    window.sequences = [["2", "4"].map(revision)];

    await assert.rejects(checkHistory(server, ledger), /unexpected revisions/);
});

test("interleaved writers each preserve their own order across a device reset", async () => {
    for (const stale of [false, true]) {
        const { ledger, server, rows } = history(4);
        const model = new Expectations();
        model.replica("A").started = true;
        model.replica("B").started = true;

        // Server order is A1, B2, A3, A4. B can publish before A's third
        // revision even though the user saved B's edit last.
        for (const value of stale ? ["3", "1", "4"] : ["1", "3", "4"]) {
            model.change("A", "x.bin", bytes(value));
        }

        model.change("B", "x.bin", bytes("2"));
        model.change("A", "x.bin", undefined);
        model.shared(["A", "B"], new Tree()).confirm(5, ledger);

        for (const row of rows) {
            const id = String(row.vaultUpdateId);
            const attempt = ledger.attempts!.get(id)![0]!;
            attempt.actor = id === "2" ? "B" : "A";
            row.deviceId = id === "1" ? "old-A" : attempt.actor;
            attempt.request.deviceId = row.deviceId;
        }

        if (stale) {
            await assert.rejects(
                checkHistory(server, ledger),
                /out-of-order save at x.bin version 3 by A/
            );
        } else {
            await checkHistory(server, ledger);
        }
    }
});

test("a second device cannot take credit for another writer's saves", async () => {
    const { ledger, server } = history(1);
    const model = new Expectations();
    model.replica("A").started = true;
    model.replica("B").started = true;

    model.change("A", "x.bin", bytes("1"));
    model.change("A", "x.bin", undefined);
    model.shared(["A", "B"], new Tree()).confirm(2, ledger);
    ledger.attempts!.get("1")![0]!.actor = "B";

    await assert.rejects(checkHistory(server, ledger), /unexpected writer B/);
});

test("a lost rename reply must still account for the path at deletion", async () => {
    const { ledger, server, deletion } = history(2);
    ledger.snapshot!.headEventId = 4;
    deletion.deletedVersion = 4;
    deletion.stateTag = "4:tag";
    deletion.path = "moved.bin";

    const remove = ledger.attempts!.get("delete")![0]!.request;
    remove.parentVersionId = 3;
    remove.baseStateTag = "3:tag";

    recordAttempt(ledger, {
        documentId: "d",
        request: {
            requestId: "rename",
            deviceId: "A",
            parentVersionId: 2,
            baseStateTag: "2:tag",
            path: "moved.bin"
        }
    });

    await checkHistory(server, ledger);

    deletion.path = "x.bin";

    await assert.rejects(checkHistory(server, ledger), /wrong path/);
});

test("the deletion record must identify the last live path, content and deleting device", async () => {
    for (const change of [
        { path: "other.bin" },
        { contentVersion: 1 },
        { deviceId: "B" },
        { userId: "other" },
        { deletedVersion: 9 },
        { contentSize: 42 }
    ]) {
        const { ledger, server, deletion } = history(3);
        Object.assign(deletion, change);

        await assert.rejects(
            checkHistory(server, ledger),
            assert.AssertionError
        );
    }
});

test("unexplained mutation gaps and cross-document parents fail even with no live files", async () => {
    const { ledger, server } = history(3);
    ledger.snapshot!.headEventId++;

    await assert.rejects(checkHistory(server, ledger), /unexplained events/);

    ledger.snapshot!.headEventId--;
    ledger.attempts!.get("delete")![0]!.documentId = "other";

    await assert.rejects(checkHistory(server, ledger), /no matching request/);
});

test("reordered or truncated history, false status reads and wrong attribution cannot self-confirm", async () => {
    for (const defect of [
        "order",
        "truncate",
        "status",
        "device",
        "user",
        "date",
        "tag"
    ]) {
        const { ledger, server, rows } = history(10);
        const row = rows[4]!;

        switch (defect) {
            case "order":
                rows.splice(3, 2, rows[4]!, rows[3]!);
                break;

            case "truncate":
                rows.pop();
                break;

            case "status":
                ledger.statusReads = [
                    {
                        documentId: "d",
                        requestId: "5",
                        through: 4,
                        result: { version: 5, hasHistory: true }
                    }
                ];
                break;

            case "device":
                row.deviceId = "unrelated";
                break;

            case "user":
                row.userId = "other";
                break;

            case "date":
                row.updatedDate = "invalid";
                break;

            case "tag":
                row.stateTag = "1:stale";
                break;
        }

        await assert.rejects(
            checkHistory(server, ledger),
            assert.AssertionError,
            defect
        );
    }
});

test("a receipt can cover a retry by a new device only for the identical payload", () => {
    const { ledger } = history(1);
    const first = ledger.attempts!.get("1")![0]!;
    const request = { ...first.request, deviceId: "B" };

    recordAttempt(ledger, { ...first, request });

    for (const change of [
        { hash: "other" },
        { path: "other" },
        { parentVersionId: 1 }
    ]) {
        assert.throws(
            () =>
                recordAttempt(ledger, {
                    ...first,
                    request: { ...request, ...change }
                }),
            /request changed/
        );
    }
});

// The last event deleted the document. No live snapshot bytes or captured
// responses are available to help the checker reconstruct this history.
function history(count: number) {
    const ledger: Ledger = {
        acks: new Map(),
        snapshot: { headEventId: count + 1, stateTag: "final", documents: [] }
    };
    const pages: number[] = [];
    const content = new Map<number, string>();
    const rows = Array.from({ length: count }, (_, i) => {
        const version = count - i;
        const value = String(version);
        content.set(version, value);

        recordAttempt(ledger, {
            documentId: "d",
            request: {
                requestId: value,
                parentVersionId: version === 1 ? null : version - 1,
                baseStateTag: "previous",
                deviceId: "A",
                path: "x.bin",
                hash: digest(bytes(value))
            }
        });

        return {
            vaultUpdateId: version,
            documentId: "d",
            deviceId: "A",
            userId: "test",
            stateTag: version + ":tag",
            updatedDate: "2026-01-01T00:00:00Z",
            contentHash: digest(bytes(value)),
            contentSize: value.length
        };
    });

    const deletion = {
        documentId: "d",
        path: "x.bin",
        deletedVersion: count + 1,
        stateTag: count + 1 + ":tag",
        contentVersion: count,
        contentSize: String(count).length,
        userId: "test",
        deviceId: "A",
        deletedDate: "2026-01-01T00:00:01Z"
    };

    recordAttempt(ledger, {
        documentId: "d",
        request: {
            requestId: "delete",
            parentVersionId: count,
            baseStateTag: count + ":tag",
            deviceId: "A",
            path: null
        }
    });

    const server = {
        async get(path: string) {
            const { pathname, searchParams } = new URL(
                path,
                "http://localhost"
            );

            if (pathname === "/trash") {
                return Response.json({
                    documents: [deletion],
                    totalCount: 1,
                    totalBytes: deletion.contentSize,
                    nextBefore: null,
                    retentionDays: 30
                });
            }

            if (pathname.endsWith("/upload-status")) {
                if (pathname !== "/documents/d/upload-status") {
                    return Response.json({ hasHistory: false, version: null });
                }

                const id = searchParams.get("requestId");
                const parent = searchParams.get("parentVersionId");
                const path = searchParams.get("renamePath");
                let version: number | null;

                if (id === "delete") {
                    version =
                        parent === String(deletion.deletedVersion - 1) &&
                        path === null
                            ? deletion.deletedVersion
                            : null;
                } else if (id === "rename") {
                    version = parent === "2" && path === "moved.bin" ? 3 : null;
                } else {
                    version = Number(id);
                }

                return Response.json({ hasHistory: true, version });
            }

            if (pathname.endsWith("/history")) {
                const before = Number(searchParams.get("before"));
                pages.push(before);

                return Response.json(
                    rows
                        .filter((row) => row.vaultUpdateId < before)
                        .slice(0, Number(searchParams.get("page_size")))
                );
            }

            const version = Number(pathname.split("/").at(-2));

            return new Response(content.get(version));
        }
    };

    return { ledger, server, rows, pages, content, deletion };
}
