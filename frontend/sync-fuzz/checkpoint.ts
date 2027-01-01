import assert from "node:assert/strict";
import { copyFile, lstat, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import type { StoredClient } from "sync-client/persistence";
import type { Attempt } from "./types.ts";

// A request ID alone cannot recover a pending edit. Check the exact
// document and all fields needed to resume or supersede the operation.
export function checkPrepared(
    stored: StoredClient,
    { documentId, request }: Attempt
) {
    const row = checkpointEntry(stored.sync?.inFlight, documentId);

    assert(
        row?.kind === "upload" && row.requestId === request.requestId,
        "request was not durable before delivery: " + request.requestId
    );
    assert.deepEqual(
        [row.baseStateTag, row.parentVersionId, row.path, row.hash],
        [
            request.baseStateTag,
            request.parentVersionId,
            request.path,
            request.hash
        ],
        "durable receipt differs from pending upload " + request.requestId
    );
}

export async function readCheckpoint(metadata: string): Promise<StoredClient> {
    // SqlitePersistence holds an exclusive lock and commits directly to the main
    // database. Sample it at idle or a gated PUT, outside the writer process.
    // Never call the writer's load(), which would reset its change tracking.
    const directory = await mkdtemp(join(tmpdir(), "fuzz-checkpoint-"));
    const copy = join(directory, "checkpoint.sqlite");

    try {
        await copyFile(join(metadata, "state.sqlite"), copy);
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

            assert(header, "missing SQLite checkpoint");

            assert(header.counts, "missing durable row counts");

            for (const [region, table] of Object.entries(tables)) {
                assert.equal(
                    header.counts[region],
                    Object.keys(table).length,
                    "wrong durable row count for " + region
                );
            }

            delete header.counts;

            return { sync: { ...header, ...tables } };
        } finally {
            db.close();
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

export function checkpointEntry<T>(
    table: Readonly<Record<string, T>> | undefined,
    id: string
) {
    return table?.[id];
}

export async function checkSettledCheckpoint(
    sync: NonNullable<StoredClient["sync"]>,
    actor: string,
    root: string
) {
    assert.equal(
        sync.pendingStateTag,
        undefined,
        actor + ": incomplete pending checkpoint"
    );
    assert.equal(
        Object.keys(sync.inFlight ?? {}).length,
        0,
        actor + ": unacknowledged work"
    );

    for (const doc of Object.values(sync.docs)) {
        if (!doc.path) {
            continue;
        }

        const stat = await lstat(join(root, doc.path), { bigint: true });
        const label = actor + ": stale native identity for " + doc.path;

        assert.equal(doc.localId, undefined, label);
        if (doc.publicationId !== undefined) {
            assert.equal(
                doc.publicationId,
                `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
                label
            );
        }

        if (doc.fingerprint !== undefined) {
            assert.equal(
                doc.fingerprint,
                `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
                actor + ": stale fingerprint for " + doc.path
            );
        }
    }
}

// An interrupted commit can expose either complete checkpoint. Compare the
// entire old record at once, so a mix of old and new tables cannot pass.
export async function verifySavedCheckpoint(
    metadata: string,
    expected: StoredClient,
    rollback?: StoredClient
) {
    const actual = await readCheckpoint(metadata);

    if (rollback && isDeepStrictEqual(actual, rollback)) {
        return actual;
    }

    const canonical = ({ sync }: StoredClient) =>
        sync && JSON.parse(JSON.stringify({ inFlight: {}, ...sync }));

    assert.deepEqual(
        canonical(actual),
        canonical(expected),
        "reloaded different checkpoint rows"
    );

    return actual;
}
