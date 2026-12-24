import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    createClientFixture as fixture,
    bytes,
    vaultDoc
} from "../test-helpers";

describe("Server history resets", () => {
    it("requests a full snapshot when only the cached state tag is present", async (context) => {
        const f = await fixture(
            {},
            {
                getVaultSnapshot: async (etag) => {
                    assert.equal(etag, null);
                    return { headEventId: 0, stateTag: "0:new", documents: [] };
                }
            },
            (state) => {
                delete state.headEventId;
            }
        );
        context.after(async () => f.client.destroy());

        await f.client.start();

        const state = f.persistence.snapshot().sync;
        assert.equal(state?.headEventId, 0);
        assert.equal(state.stateTag, "0:new");
    });

    it("never pairs a new state tag with the previous snapshot's event ID", async (context) => {
        const f = await fixture(
            {},
            {
                getVaultSnapshot: async () =>
                    Response.json({
                        stateTag: "1:incomplete",
                        documents: []
                    })
            }
        );
        context.after(async () => f.client.destroy());
        const before = f.persistence.snapshot();

        await assert.rejects(
            f.client.start(),
            /Missing vault snapshot checkpoint/u
        );

        assert.deepEqual(f.persistence.snapshot(), before);
    });

    it("rejects a 304 during recovery before changing the saved checkpoint", async (context) => {
        const f = await fixture(
            {},
            { getVaultSnapshot: async () => undefined },
            (state) => {
                state.pendingStateTag = "1:pending";
            }
        );
        context.after(async () => f.client.destroy());

        await assert.rejects(
            f.client.start(),
            /Missing vault snapshot checkpoint/u
        );

        assert.equal(
            f.persistence.snapshot().sync?.pendingStateTag,
            "1:pending"
        );
    });

    it("resets sync metadata and re-bootstraps when server snapshot headEventId regresses (backup restore)", async (context) => {
        let snapshotCalls = 0;

        const f = await fixture(
            { "a.md": { id: "a", text: "hello" } },
            {
                getVaultSnapshot: async (ifNoneMatch) => {
                    snapshotCalls++;

                    if (ifNoneMatch === '"1:restored"') {
                        return undefined;
                    }

                    return {
                        headEventId: 1,
                        stateTag: "1:restored",
                        documents: [vaultDoc("a", "a.md", 1, "hello")]
                    };
                },
                getDocumentVersionContent: async () => bytes("hello")
            },
            (initial) => {
                initial.headEventId = 10;
                initial.stateTag = "10:old";

                initial.remoteDocs.a = {
                    path: "a.md",
                    version: 10,
                    contentVersion: 10,
                    userId: "u",
                    contentSize: 5
                };

                assert.ok(initial.docs.a?.observedHash !== undefined);

                initial.docs.a.basePath = "a.md";
                initial.docs.a.baseVersion = 10;

                initial.docs.a.baseContent = {
                    version: 10,
                    hash: initial.docs.a.observedHash
                };
            }
        );
        context.after(async () => f.client.destroy());

        await f.client.start();

        assert.equal(snapshotCalls, 1);
        assert.equal(f.persistence.snapshot().sync?.headEventId, 1);
        assert.equal(f.persistence.snapshot().sync?.stateTag, "1:restored");
        assert.deepEqual(f.disk.userFiles().get("a.md"), bytes("hello"));
    });

    for (const saved of ["complete snapshot", "pending acknowledgement"]) {
        it(`reconciles reused versions after a fork with a higher head and a ${saved}`, async (context) => {
            const restored = "restored";

            const f = await fixture(
                { "a.bin": { id: "a", text: "discarded" } },
                {
                    getVaultSnapshot: async (etag, checkpoint) => {
                        if (checkpoint === "3:new") {
                            return undefined;
                        }

                        assert.equal(
                            etag,
                            saved === "complete snapshot"
                                ? '"2:discarded"'
                                : null
                        );
                        assert.equal(checkpoint, "2:discarded");

                        return {
                            headEventId: 3,
                            stateTag: "3:new",
                            historyReset: true,
                            documents: [vaultDoc("a", "a.bin", 2, restored)]
                        };
                    },
                    getDocumentVersionContent: async () => bytes(restored),
                    putDocument: async () =>
                        assert.fail("Stale bytes must never be uploaded")
                },
                (state) => {
                    state.headEventId = saved === "complete snapshot" ? 2 : 1;
                    state.stateTag =
                        saved === "complete snapshot"
                            ? "2:discarded"
                            : "1:common";

                    if (saved === "pending acknowledgement") {
                        state.pendingStateTag = "2:discarded";
                    }

                    state.remoteDocs.a = {
                        path: "a.bin",
                        version: 2,
                        contentVersion: 2,
                        contentSize: 9,
                        userId: "test"
                    };

                    const doc = state.docs.a;

                    assert.ok(
                        doc?.observedHash !== undefined &&
                            doc.observedHash.length > 0
                    );

                    doc.baseVersion = 2;
                    doc.baseContent = { version: 2, hash: doc.observedHash };
                    doc.basePath = "a.bin";
                }
            );
            context.after(async () => f.client.destroy());

            await f.client.start();

            assert.deepEqual(f.disk.userFiles().get("a.bin"), bytes(restored));
            assert.equal(f.persistence.snapshot().sync?.stateTag, "3:new");
            assert.equal(
                f.persistence.snapshot().sync?.pendingStateTag,
                undefined
            );
        });
    }
});
