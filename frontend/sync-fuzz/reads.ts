import assert from "node:assert/strict";
import type { HistoryVersion } from "../sync-client/src/services/types/HistoryVersion.ts";
import type { VaultDocument } from "../sync-client/src/services/types/VaultDocument.ts";
import type { DeletedDocument } from "../sync-client/src/services/types/DeletedDocument.ts";
import { manifestDigest } from "./delivery.ts";
import {
    eventId,
    type Ledger,
    type Attempt,
    type SnapshotRead
} from "./types.ts";

// Knowledge survives restarts because a checkpoint can already be on disk.
// A different device's observations can never authorize this dispatch.
export class ObservedTags {
    private readonly tags = new Map<string, Set<string>>();

    received(actor: string, tag: string) {
        const known = this.tags.get(actor) ?? new Set<string>();
        known.add(tag);
        this.tags.set(actor, known);
    }

    check(
        actor: string,
        { baseStateTag, parentVersionId }: Attempt["request"]
    ) {
        assert(
            this.tags.get(actor)?.has(baseStateTag),
            "unobserved upload checkpoint for " + actor + " at " + baseStateTag
        );
        assert(
            (parentVersionId ?? 0) <= Number(baseStateTag.split(":")[0]),
            "parent newer than upload checkpoint for " + actor
        );
    }
}

// Check what the client actually received, even when it subsequently
// discarded the response or repaired its cache. Replay only this branch.
export function checkReads(
    events: ReadonlyMap<number, Attempt>,
    ledger: Ledger,
    rows: ReadonlyMap<number, HistoryVersion>,
    trash: ReadonlyMap<number, DeletedDocument>
) {
    if (!ledger.reads?.length) {
        return;
    }

    const snapshots = new Map<number, SnapshotRead[]>();
    const tags = new Map<number, string>([[0, "0:empty"]]);
    const head = ledger.snapshot!.headEventId;

    function bind(version: number, tag: string) {
        assert(
            tag?.startsWith(version + ":"),
            "incorrect snapshot tag at " + version
        );
        assert.equal(
            tags.get(version) ?? tag,
            tag,
            "different tags at head " + version
        );
        tags.set(version, tag);
    }

    bind(head, ledger.snapshot!.stateTag);

    for (const write of ledger.acks.values()) {
        bind(eventId(write), write.ack.stateTag);
    }

    for (const [version, row] of rows) {
        bind(version, row.stateTag);
    }

    for (const [version, row] of trash) {
        bind(version, row.stateTag);
    }

    for (const [version, { request }] of events) {
        const tag = request.baseStateTag;
        const base = Number(tag.split(":")[0]);

        assert(
            base < version && base >= (request.parentVersionId ?? 0),
            "unreachable upload base at version " + version
        );
        bind(base, tag);
    }

    for (const read of ledger.reads) {
        if ("download" in read) {
            const { id, version, hash } = read.download;
            const row = rows.get(version);

            assert(
                row && row.documentId === id && row.contentHash === hash,
                "incorrect delivered content at version " +
                    version +
                    " for " +
                    read.actor
            );
            continue;
        }

        checkSnapshotRead(read, head);

        const version = read.seenHead;
        bind(version, read.tag);
        const group = snapshots.get(version) ?? [];
        group.push(read);
        snapshots.set(version, group);
    }

    const live = new Map<string, VaultDocument>();

    for (let version = 0; version <= head; version++) {
        if (version) {
            const { documentId, request } = events.get(version)!;
            const row = rows.get(version);

            if (request.path === null) {
                live.delete(documentId);
            } else if (row) {
                live.set(documentId, {
                    ...row,
                    path: request.path,
                    version,
                    contentVersion: version
                });
            } else {
                const previous = live.get(documentId);
                assert(previous, "missing rename source");
                live.set(documentId, {
                    ...previous,
                    path: request.path,
                    version
                });
            }
        }

        const reads = snapshots.get(version);
        if (!reads) {
            continue;
        }

        const manifest = manifestDigest(live.values());

        for (const { base, reset, manifest: actual } of reads) {
            if (actual !== undefined) {
                assert.equal(
                    actual,
                    manifest,
                    "incorrect delivered snapshot at head " + version
                );
            }

            const prior = base ? Number(base.split(":")[0]) : 0;
            if (!base || prior > version || tags.has(prior)) {
                assert.equal(
                    reset,
                    !!base && (prior > version || tags.get(prior) !== base),
                    "incorrect history reset at head " + version
                );
            }
        }
    }
}

function checkSnapshotRead(read: SnapshotRead, head: number) {
    const version = read.seenHead;

    assert(
        Number.isSafeInteger(version) &&
            version >= 0 &&
            version <= head &&
            (read.reset || version >= read.floor),
        "unreachable snapshot head " + version
    );

    if (read.manifest === undefined) {
        assert(
            read.cached &&
                read.cached === read.base &&
                read.tag === read.cached,
            "304 without matching cache"
        );
    } else {
        assert.notEqual(
            read.cached,
            read.tag,
            "unchanged snapshot returned as new"
        );
    }
}
