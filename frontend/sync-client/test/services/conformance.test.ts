import assert from "node:assert/strict";
import { test } from "node:test";
import updates from "../../../../sync-server/src/protocol/update-cases.json" with { type: "json" };
import messages from "../../../../sync-server/src/protocol/websocket-cases.json" with { type: "json" };
import { parseDocumentId, parseRelativePath } from "../../src/domain";
import { documentUpdate } from "../../src/services/http-response";
import {
    isClientMessage,
    isServerMessage
} from "../../src/services/websocket-message";

const id = parseDocumentId("ab123456-7890-1234-5678-0123456789ab");

test("Rust and TypeScript accept the same document update examples", () => {
    for (const { name, message, valid } of updates) {
        const path =
            message.type === "Deleted" ? null : parseRelativePath("note.md");
        const decode = (): ReturnType<typeof documentUpdate> =>
            documentUpdate(message, id, path);

        if (valid) {
            assert.deepEqual(decode(), message, name);
        } else {
            assert.throws(
                decode,
                {
                    failure: {
                        kind: "protocol",
                        action: "checkServer",
                        retry: "automatic"
                    }
                },
                name
            );
        }
    }
});

test("Rust and TypeScript accept the same WebSocket examples", () => {
    for (const { name, message, valid } of messages) {
        assert.equal(isClientMessage(message), valid, name);

        const { type, ...payload } = message;
        if (type === "cursorPositions") {
            const client = {
                userName: "user",
                deviceId: "desktop",
                ...payload
            };

            assert.equal(
                isServerMessage({ type, clients: [client] }),
                valid,
                name
            );
        }
    }
});

test("presence budgets are enforced per sender", () => {
    const type = "cursorPositions";
    const span = { start: 0, end: 1 };
    const doc = {
        documentId: id,
        vaultUpdateId: null,
        cursors: [span]
    };
    const full = { ...doc, cursors: Array.from({ length: 1024 }, () => span) };
    const client = {
        userName: "user",
        deviceId: "desktop",
        documentsWithCursors: [full]
    };

    assert.ok(
        isServerMessage({
            type,
            clients: [client, { ...client, deviceId: "mobile" }]
        })
    );
    assert.ok(isClientMessage({ type, documentsWithCursors: [full] }));

    for (const documentsWithCursors of [
        [{ ...doc, relativePath: "obsolete.md" }],
        Array.from({ length: 129 }, () => doc),
        [full, doc]
    ]) {
        assert.equal(isClientMessage({ type, documentsWithCursors }), false);
        assert.equal(
            isServerMessage({
                type,
                clients: [{ ...client, documentsWithCursors }]
            }),
            false
        );
    }

    assert.equal(isServerMessage({ type: "pong", extra: true }), false);
    assert.equal(
        isServerMessage({ type: "vaultChanged", headEventId: 2, extra: true }),
        false
    );
    assert.equal(isServerMessage({ type, clients: [], extra: true }), false);
});
