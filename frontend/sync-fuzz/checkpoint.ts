import assert from "node:assert/strict";
import { copyFile, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { StoredClient } from "sync-client";
import type { Attempt } from "./types.ts";

// A request ID alone cannot recover a pending edit. Check the exact
// document and all fields needed to resume or supersede the operation.
export function checkPrepared(
    stored: StoredClient,
    { documentId, request }: Attempt
) {
    const row = stored.sync?.inFlight?.[documentId];

    assert(
        row?.kind === "upload" && row.requestId === request.requestId,
        "request was not durable before delivery: " + request.requestId
    );
    assert.deepEqual(
        [row.baseStateTag, row.parentVersion, row.path, row.hash],
        [
            request.baseStateTag,
            request.parentVersionId,
            request.path,
            request.hash
        ],
        "durable receipt differs from pending upload " + request.requestId
    );
}

export async function readCheckpoint(
    metadata: string,
    cli: boolean
): Promise<StoredClient> {
    if (!cli) {
        const { ClientPersistence }: typeof import("sync-client/node") =
            createRequire(import.meta.url)("sync-client/node");
        const stored = await new ClientPersistence(metadata).load();

        assert(stored, "missing JSON checkpoint");
        return stored;
    }

    // VaultState holds an exclusive lock and commits directly to the main
    // database. Sample it at idle or a gated PUT, outside the writer process.
    // Never call the writer's load(), which would reset its change tracking.
    const copy = metadata + "-" + randomUUID() + ".sqlite";
    await copyFile(join(metadata, "state.sqlite"), copy);

    try {
        const db = new DatabaseSync(copy, { readOnly: true });

        try {
            const rows = db
                .prepare("SELECT region, id, value FROM state")
                .iterate();
            const tables = { docs: {}, remoteDocs: {}, inFlight: {} };
            let header;

            for (const { region, id, value } of rows) {
                assert(typeof id === "string" && typeof value === "string");

                if (region === "checkpoint") {
                    assert.equal(id, "");
                    header = JSON.parse(value);
                    continue;
                }

                assert(
                    region === "docs" ||
                        region === "remoteDocs" ||
                        region === "inFlight"
                );
                Object.assign(tables[region], { [id]: JSON.parse(value) });
            }

            assert(header, "missing CLI checkpoint");

            return { sync: { ...header, ...tables } };
        } finally {
            db.close();
        }
    } finally {
        await unlink(copy);
    }
}
