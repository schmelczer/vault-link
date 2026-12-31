import { eventId, type Ledger, type AcceptedWrite } from "./types.ts";
import type { Sandbox } from "./server.ts";
import type { HistoryVersion } from "../sync-client/src/services/types/HistoryVersion.ts";
import type { VaultDocument } from "../sync-client/src/services/types/VaultDocument.ts";
import type { VaultSnapshot } from "../sync-client/src/services/types/VaultSnapshot.ts";
import assert from "node:assert/strict";
import { digest, safePath, Tree, Namespace } from "./oracle.ts";

// Every read here is bounded by the snapshot head or names immutable bytes.
// Other workers can commit while an observation is in progress.
export async function inspect(server: Pick<Sandbox, "get">, ledger: Ledger) {
    const snapshot: VaultSnapshot = await (
        await server.get("/vault-snapshot")
    ).json();
    const { headEventId: head, stateTag, documents } = snapshot;

    assert(
        Number.isSafeInteger(head) &&
            head >= 0 &&
            typeof stateTag === "string" &&
            stateTag.length
    );

    if (ledger.snapshot) {
        assert(
            head >= ledger.snapshot.headEventId,
            "previously observed head rolled back"
        );

        if (head === ledger.snapshot.headEventId) {
            assert.deepEqual(
                snapshot,
                ledger.snapshot,
                "previously observed snapshot changed"
            );
        }
    }

    const immutable = new Map<string, Buffer>();

    async function content(id: string, version: number) {
        const path = `/documents/${id}/versions/${version}/content?baseStateTag=${encodeURIComponent(stateTag)}`;
        if (!immutable.has(path)) {
            const response = await server.get(path);
            immutable.set(path, Buffer.from(await response.arrayBuffer()));
        }

        return immutable.get(path)!;
    }

    const tree = new Tree();
    const live = new Map<string, VaultDocument>();
    const liveVersions = new Set<number>();

    for (const doc of documents) {
        assert(
            !live.has(doc.documentId),
            "duplicate document " + doc.documentId
        );
        assert(!tree.files.has(doc.path), "duplicate path " + doc.path);
        assert(
            Number.isSafeInteger(doc.contentVersion) &&
                Number.isSafeInteger(doc.version) &&
                !liveVersions.has(doc.version) &&
                doc.contentVersion > 0 &&
                doc.contentVersion <= doc.version &&
                doc.version <= head,
            "invalid snapshot document version"
        );

        const data = await content(doc.documentId, doc.contentVersion);
        assert.equal(data.length, doc.contentSize, "snapshot content size");
        assert.equal(doc.contentHash, digest(data), "snapshot content hash");

        tree.write(safePath(doc.path), data);
        live.set(doc.documentId, doc);
        liveVersions.add(doc.version);
    }

    // A killed client can leave a committed request without a captured reply.
    // Within an uninterrupted sequence of receipts, the exact CAS parent and
    // final live document are known. Across a gap the public content history
    // still identifies the bytes that must survive a rename.
    const writes = [...ledger.acks.values()].sort(
        (a, b) => eventId(a) - eventId(b)
    );
    const { latest, lastGap } = await checkReceipts(
        server,
        ledger,
        writes,
        snapshot,
        content
    );

    for (const [id, doc] of latest) {
        const actual = live.get(id);

        if (!doc) {
            assert(!actual, "acknowledged deletion still live");
        } else if (
            doc.version >= lastGap ||
            (actual && actual.version <= doc.version)
        ) {
            assert.deepEqual(
                actual,
                doc,
                "acknowledged document differs from snapshot"
            );
        }
    }

    if (lastGap === 0) {
        for (const id of live.keys()) {
            assert(latest.has(id), "document without a committed write");
        }
    }

    checkNamespaceHistory(
        writes,
        ledger.snapshot ? [ledger.snapshot, snapshot] : [snapshot]
    );

    for (const conflict of ledger.retryConflicts ?? []) {
        assert(conflict.head <= head, "retry conflict reported a future head");

        const original = ledger.acks.get(conflict.id)!;
        const version = eventId(original);
        const subsequent = writes.filter(
            (w) => eventId(w) > version && eventId(w) <= conflict.head
        );

        // A gap may contain a superseding change. In a fully observed interval
        // another document advancing the head cannot supersede this write.
        if (subsequent.length === conflict.head - version) {
            assert(
                subsequent.some((w) => w.documentId === original.documentId),
                "current document version lost its receipt"
            );
        }

        const current = live.get(original.documentId);

        assert(
            !current || current.version > version,
            "current document version lost its receipt"
        );
    }

    const remoteDocs = Object.fromEntries(
        documents.map(
            ({
                documentId,
                path,
                version,
                contentVersion,
                contentSize,
                contentHash,
                userId
            }) => [
                documentId,
                {
                    path,
                    version,
                    contentVersion,
                    contentSize,
                    userId,
                    contentHash
                }
            ]
        )
    );

    return { tree, head, snapshot, remoteDocs, writes };
}

// Snapshots attest to ownership from a document's last change through the
// snapshot head. A later exact CAS parent attests to the same interval, even
// if an unrelated writer's receipt was lost.
function checkNamespaceHistory(
    writes: AcceptedWrite[],
    snapshots: VaultSnapshot[]
) {
    const events = new Map<
        number,
        { id: string; path: string | null; until: number }
    >();

    function add(
        version: number,
        id: string,
        path: string | null,
        until: number
    ) {
        const old = events.get(version);

        if (old) {
            assert(
                old.id === id && old.path === path,
                "inconsistent path or owner at version " + version
            );

            old.until = Math.max(old.until, until);
        } else {
            events.set(version, { id, path, until });
        }
    }

    for (const w of writes) {
        add(eventId(w), w.documentId, w.request.path, eventId(w));
    }

    for (const snapshot of snapshots) {
        for (const doc of snapshot.documents) {
            add(doc.version, doc.documentId, doc.path, snapshot.headEventId);
        }
    }

    for (const w of writes) {
        const prior = events.get(w.request.parentVersionId ?? 0);

        if (prior) {
            assert.equal(
                prior.id,
                w.documentId,
                "CAS parent belongs to another document"
            );

            prior.until = Math.max(prior.until, eventId(w) - 1);
        }
    }

    const namespace = new Namespace();
    const knownUntil = new Map<string, number>();
    let previous = 0;

    for (const [version, event] of [...events].sort(([a], [b]) => a - b)) {
        if (version > previous + 1) {
            for (const [id, until] of knownUntil) {
                if (until >= version - 1) {
                    continue;
                }

                namespace.remove(id);
                knownUntil.delete(id);
            }
        }

        assert(
            (knownUntil.get(event.id) ?? 0) < version,
            "document changed inside a confirmed ownership interval"
        );

        if (event.path === null) {
            namespace.remove(event.id);
            knownUntil.delete(event.id);
        } else {
            namespace.put(event.id, event.path);
            knownUntil.set(event.id, event.until);
        }

        previous = version;
    }
}

async function checkReceipts(
    server: Pick<Sandbox, "get">,
    ledger: Ledger,
    writes: AcceptedWrite[],
    snapshot: VaultSnapshot,
    content: (id: string, version: number) => Promise<Buffer>
) {
    const { headEventId: head, stateTag } = snapshot;
    const latest = new Map<string, VaultDocument | null>();
    const observedVersions = new Set<number>();
    let previous = 0,
        lastGap = 0;

    for (const write of writes) {
        const { ack, request, documentId } = write;
        const version = eventId(write);

        assert(
            Number.isSafeInteger(version) && version > previous,
            "duplicate or invalid acknowledged version"
        );
        assert(version <= head, "acknowledged request missing");

        if (version > previous + 1) {
            lastGap = version - 1;
        }

        previous = version;

        if (version === head) {
            assert.equal(ack.stateTag, stateTag, "acknowledged state tag");
        }

        const prior = latest.get(documentId);
        const parent = request.parentVersionId;

        assert(prior !== null, "deleted identity reused");
        assert(
            parent === null || (parent > 0 && parent < version),
            "invalid CAS parent"
        );

        if (parent !== (prior?.version ?? null)) {
            assert(
                parent !== null &&
                    parent > (prior?.version ?? 0) &&
                    parent <= lastGap &&
                    !observedVersions.has(parent),
                "accepted against the wrong parent"
            );
        }

        observedVersions.add(version);

        if (ack.type === "Deleted") {
            assert.equal(ack.documentId, documentId);
            assert(
                parent !== null &&
                    request.path === null &&
                    request.hash === undefined
            );

            latest.set(documentId, null);
            continue;
        }

        const doc = ack.document;

        assert.equal(doc.documentId, documentId);
        assert.equal(doc.path, request.path, "acknowledged path");

        const data = await content(documentId, doc.contentVersion);
        assert.equal(data.length, doc.contentSize);
        assert.equal(
            doc.contentHash,
            digest(data),
            "immutable acknowledged bytes"
        );

        const { hash } = request;

        if (hash !== undefined) {
            assert.equal(doc.contentVersion, version, "content write version");
            assert.equal(doc.userId, "test", "wrong upload author");

            const attempts = ledger.attempts?.get(request.requestId);
            assert(
                attempts
                    ? attempts.some((a) => a.request.deviceId === doc.deviceId)
                    : doc.deviceId === request.deviceId,
                "wrong upload device"
            );

            assert.equal(doc.contentHash, hash, "acknowledged upload hash");
        } else {
            assert(parent !== null, "rename without a parent");

            let base = prior?.contentVersion;

            if (prior?.version !== parent) {
                const history: HistoryVersion[] = await (
                    await server.get(
                        `/documents/${documentId}/history?before=${version}&page_size=1`
                    )
                ).json();

                const row = history[0];

                assert(
                    row?.documentId === documentId &&
                        row.vaultUpdateId <= parent,
                    "missing parent content"
                );

                base = row.vaultUpdateId;
            }

            assert(base !== undefined);
            assert.equal(
                doc.contentVersion,
                base,
                "rename changed content version"
            );

            if (prior?.version === parent) {
                assert.equal(
                    doc.deviceId,
                    prior.deviceId,
                    "rename changed device"
                );
                assert.equal(doc.userId, prior.userId, "rename changed author");
                assert.equal(
                    doc.updatedDate,
                    prior.updatedDate,
                    "rename changed timestamp"
                );
            }
        }

        latest.set(documentId, doc);
    }

    return { latest, lastGap: head > previous ? head : lastGap };
}
