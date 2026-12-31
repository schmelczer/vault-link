import { parseRelativePath } from "../../src/domain";
import { testId } from "../values";
import assert from "node:assert/strict";
import { test } from "node:test";
import { transferDetails } from "../../src/presentation";
import {
    TransferTracker,
    type TransferProgress,
    type ReportProgress
} from "../../src/sync-operations/transfer-progress";
import { bytes, createClientFixture, vaultDoc } from "../test-helpers";

test("progress counts file payload bytes, throttles samples and closes every file", async () => {
    let time = 0;
    const tracker = new TransferTracker(() => time);
    const samples: (TransferProgress | undefined)[] = [];
    tracker.changed.add((value) => samples.push(value));
    tracker.plan(2);

    await tracker.track(
        "upload",
        parseRelativePath("one"),
        1000,
        async (report) => {
            report(10);
            time = 250;
            report(500);
            report(40);
            time = 500;
            report(1000);
        }
    );
    await tracker.track(
        "upload",
        parseRelativePath("empty"),
        0,
        async () => undefined
    );

    assert.deepEqual(
        samples.map((value) => value?.transferredBytes),
        [0, 500, 1000, undefined, 0, undefined]
    );
    const [, halfway] = samples;
    assert.ok(halfway);
    assert.equal(halfway.bytesPerSecond, 2000);
    assert.equal(halfway.remainingFiles, 1);
    assert.equal(
        transferDetails(halfway),
        "500 B / 1000 B · 2 KiB/s · 1 more file"
    );
    assert.equal(samples[4]?.remainingFiles, 0);
    assert.equal(tracker.progress, undefined);
});

test("failure clears progress and ignores late transport callbacks", async () => {
    const tracker = new TransferTracker();
    const progress: (TransferProgress | undefined)[] = [];
    tracker.changed.add((value) => progress.push(value));
    let late: ReportProgress = () => assert.fail("missing callback");

    await assert.rejects(
        tracker.track(
            "download",
            parseRelativePath("note"),
            20,
            async (report) => {
                late = report;
                throw new DOMException("Paused", "AbortError");
            }
        ),
        { name: "AbortError" }
    );
    late(20);

    assert.deepEqual(
        progress.map((value) => value?.transferredBytes),
        [0, undefined]
    );
    assert.equal(tracker.progress, undefined);
});

test("the client reports planned content downloads and uploads but skips metadata moves", async (t) => {
    const { client, disk } = await createClientFixture(
        { "local.md": "abc" },
        {
            getVaultSnapshot: async (tag) =>
                tag === '"0:empty"'
                    ? {
                          headEventId: 2,
                          stateTag: "2:h",
                          documents: [
                              vaultDoc("a", "one.md", 1, "one"),
                              vaultDoc("b", "two.md", 2, "two")
                          ]
                      }
                    : undefined,
            getDocumentVersionContent: async ({ documentId }) =>
                bytes(documentId === testId("a") ? "one" : "two")
        }
    );
    t.after(async () => client.destroy());
    const events: TransferProgress[] = [];
    client.onTransferProgress.add((progress) => {
        if (progress) {
            events.push(progress);
        }
    });

    await client.start();
    await disk.userRename("local.md", "renamed.md");
    client.syncLocallyUpdatedFiles(["local.md", "renamed.md"]);
    await client.waitUntilFinished();

    assert.deepEqual(
        events
            .filter((event) => event.transferredBytes > 0)
            .map((event) => [
                event.direction,
                event.path,
                event.transferredBytes,
                event.remainingFiles
            ]),
        [
            ["download", "one.md", 3, 1],
            ["download", "two.md", 3, 0],
            ["upload", "local.md", 3, 0]
        ]
    );
    assert.equal(client.transferProgress, undefined);
});
