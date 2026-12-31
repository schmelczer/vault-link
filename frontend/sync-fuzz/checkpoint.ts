import assert from "node:assert/strict";
import { copyFile, lstat, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import type { StoredClient } from "sync-client";
import type { Attempt, Ledger } from "./types.ts";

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

            assert(header, "missing CLI checkpoint");

            if (header.counts) {
                for (const [region, table] of Object.entries(tables)) {
                    assert.equal(
                        header.counts[region],
                        Object.keys(table).length,
                        "wrong durable row count for " + region
                    );
                }

                delete header.counts;
            }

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
    ledger: Ledger,
    actor: string,
    root: string,
    excluded: (path: string) => boolean
) {
    assert.equal(
        sync.pendingStateTag,
        undefined,
        actor + ": incomplete pending checkpoint"
    );
    const pending = new Set<string>();

    for (const [id, doc] of Object.entries(sync.docs)) {
        for (const receipt of doc.unconfirmed ?? []) {
            const attempt = ledger.attempts?.get(receipt.requestId)?.[0];
            assert(
                attempt &&
                    attempt.actor === actor &&
                    attempt.documentId === id &&
                    !pending.has(receipt.requestId),
                actor + ": unexplained unconfirmed receipt " + receipt.requestId
            );
            pending.add(receipt.requestId);

            const { request } = attempt;
            assert.deepEqual(
                [
                    receipt.path,
                    receipt.parentVersion,
                    receipt.baseStateTag,
                    receipt.hash
                ],
                [
                    request.path,
                    request.parentVersionId,
                    request.baseStateTag,
                    request.hash
                ],
                "superseded receipt changed"
            );
            assert(
                !receipt.noHistoryAt || receipt.parentVersion === null,
                "non-creation has no-history marker"
            );
        }

        if (!doc.path || excluded(doc.path)) {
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
    cli: boolean,
    expected: StoredClient,
    rollback?: StoredClient
) {
    const actual = await readCheckpoint(metadata, cli);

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

    if (!cli) {
        assert.deepEqual(
            actual.settings,
            JSON.parse(JSON.stringify(expected.settings ?? {})),
            "reloaded different settings"
        );
    }

    return actual;
}
