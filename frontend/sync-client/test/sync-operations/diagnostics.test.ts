import { testId } from "../values";
import assert from "node:assert/strict";
import { test } from "node:test";
import { SUPPORTED_API_VERSION } from "../../src/consts";
import { createClientFixture } from "../test-helpers";

test("an oversized observation never owns a path or creates duplicate diagnostics", async (t) => {
    const { client, disk } = await createClientFixture({});
    t.after(async () => client.destroy());
    await client.setSettings({ maxFileSizeMB: 4 / (1024 * 1024) });
    await disk.userWrite("large.bin", new Uint8Array(8));

    await client.start();
    const report = await client.checkIntegrity();

    assert.equal(client.documentCount, 0);
    assert.deepEqual(report.warnings, [{ code: "snapshotUnavailable" }]);
    assert.deepEqual(
        report.files.map((file) => file.reason),
        [{ code: "sizeLimit", side: "local", sizeBytes: 8, limitBytes: 4 }]
    );

    await client.setSettings({ maxFileSizeMB: 1 });
    const synced = await client.checkIntegrity();

    assert.equal(client.documentCount, 1);
    assert.equal(synced.files.length, 1);
    assert.deepEqual(synced.warnings, [{ code: "snapshotUnavailable" }]);
});

test("diagnostics describe local size limits and interrupted writes as data", async (t) => {
    const { client, persistence } = await createClientFixture(
        { "video.bin": "large", "a.md": { id: "note", text: "a" } },
        {},
        (state) => {
            state.inFlight = { [testId("note")]: { kind: "delete" } };
        }
    );
    t.after(async () => client.destroy());
    await client.setSettings({ maxFileSizeMB: 4 / (1024 * 1024) });
    const initial = persistence.snapshot();

    const report = await client.checkIntegrity();

    assert.deepEqual(
        report.files.map((row) => row.reason),
        [
            { code: "interruptedOperation", operation: "delete" },
            { code: "sizeLimit", side: "local", sizeBytes: 5, limitBytes: 4 }
        ]
    );
    assert.deepEqual(report.warnings, [{ code: "snapshotUnavailable" }]);
    assert.deepEqual(persistence.snapshot(), initial);
});

test("diagnostics skip snapshots from an older API and preserve local state", async (t) => {
    const server = SUPPORTED_API_VERSION - 1;
    const getVaultSnapshot = t.mock.fn(async () => undefined);
    const { client, persistence } = await createClientFixture(
        { "a.md": "saved" },
        {
            getConfig: async () =>
                Response.json({ supportedApiVersion: server }),
            getVaultSnapshot
        }
    );
    t.after(async () => client.destroy());
    await client.setSettings({ token: "secret" });
    const initial = persistence.snapshot();

    const report = await client.checkIntegrity();

    assert.equal(getVaultSnapshot.mock.callCount(), 0);
    assert.equal(report.files[0]?.status, "unverified");
    assert.deepEqual(report.warnings, [
        {
            code: "snapshotUnavailable",
            failure: {
                kind: "protocol",
                action: "matchVersions",
                retry: "manual",
                versions: { client: SUPPORTED_API_VERSION, server }
            }
        }
    ]);
    assert.deepEqual(persistence.snapshot(), initial);
});

test("malformed server data reports a protocol issue and keeps the checkpoint", async (t) => {
    const { client, persistence } = await createClientFixture(
        {},
        {
            getVaultSnapshot: async () => Response.json({ documents: null })
        }
    );
    t.after(async () => client.destroy());
    await client.setSettings({ token: "secret" });
    const initial = persistence.snapshot();

    const report = await client.checkIntegrity();

    assert.deepEqual(report.warnings, [
        {
            code: "snapshotUnavailable",
            failure: {
                kind: "protocol",
                action: "checkServer",
                retry: "automatic"
            }
        }
    ]);
    assert.deepEqual(persistence.snapshot(), initial);
});

test("a failed live check exposes the recovery action without leaking response text", async (t) => {
    const { client } = await createClientFixture(
        { "a.md": "saved" },
        {
            getVaultSnapshot: async () =>
                new Response("private server response", { status: 403 })
        }
    );
    t.after(async () => client.destroy());
    await client.setSettings({ token: "secret" });

    const report = await client.checkIntegrity();

    assert.equal(report.files[0]?.status, "unverified");
    assert.deepEqual(report.files[0].reason, { code: "noComparison" });
    assert.deepEqual(report.warnings, [
        {
            code: "snapshotUnavailable",
            failure: {
                kind: "authentication",
                action: "checkCredentials",
                status: 403,
                retry: "manual"
            }
        }
    ]);
    assert.doesNotMatch(
        JSON.stringify(report),
        /secret|private server response/u
    );
    assert.equal(client.lastFailure, undefined);
});
