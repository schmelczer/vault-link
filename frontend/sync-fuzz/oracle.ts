import {
    eventId,
    type Ledger,
    type AcceptedWrite,
    type RejectedWrite
} from "./types.ts";
import type { Sandbox } from "./server.ts";
import type { DocumentVersionWithoutContent } from "../../frontend/sync-client/src/services/types/DocumentVersionWithoutContent.ts";
import type { VaultDocument } from "../../frontend/sync-client/src/services/types/VaultDocument.ts";
import type { VaultSnapshot } from "../../frontend/sync-client/src/services/types/VaultSnapshot.ts";
import type { StoredClient } from "sync-client";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, posix } from "node:path";

export function bytes(value: unknown) {
    if (typeof value === "string") {
        return Buffer.from(value);
    }
    assert(
        value !== null &&
            typeof value === "object" &&
            "base64" in value &&
            typeof value.base64 === "string" &&
            Object.keys(value).length === 1,
        "expected text or {base64}"
    );
    const data = Buffer.from(value.base64, "base64");
    assert.equal(data.toString("base64"), value.base64, "noncanonical base64");
    return data;
}

export function safePath(path: unknown) {
    assert(
        typeof path === "string" &&
            path
                .split("/")
                .every(
                    (s) => s && s !== "." && s !== ".." && !/[\\\0]/.test(s)
                ),
        "invalid vault-relative path"
    );
    return path;
}

export function replaceOnce(
    data: Buffer | undefined,
    from: string,
    to: string
) {
    assert(typeof from === "string" && from.length && typeof to === "string");
    assert(data, "missing file for edit");
    const text = new TextDecoder("utf8", {
        fatal: true,
        ignoreBOM: true
    }).decode(data);
    assert(
        text.includes(from) && text.indexOf(from) === text.lastIndexOf(from),
        "edit requires a unique source substring: " + from
    );
    return Buffer.from(text.replace(from, () => to));
}

export class Tree {
    files = new Map<string, Buffer>();
    dirs = new Set<string>();
    mkdir(path: string) {
        while (path !== ".") {
            this.dirs.add(path);
            path = posix.dirname(path);
        }
    }
    write(path: string, data: Buffer) {
        this.mkdir(posix.dirname(path));
        this.files.set(path, data);
    }
    compare(other: Tree, where: string) {
        assert.deepEqual(
            [...other.dirs].sort(),
            [...this.dirs].sort(),
            where + ": directories"
        );
        this.compareFiles(other, where);
    }
    compareFiles(other: Tree, where: string) {
        assert.deepEqual(
            [...other.files.keys()].sort(),
            [...this.files.keys()].sort(),
            where + ": file inventory"
        );
        for (const [path, expected] of this.files) {
            assert.deepEqual(
                other.files.get(path),
                expected,
                where + ": bytes of " + path
            );
        }
    }
}

export async function readDisk(root: string) {
    const tree = new Tree();
    async function visit(dir: string) {
        for (const e of await readdir(join(root, dir), {
            withFileTypes: true
        })) {
            // A killed atomic replacement can leave a private same-directory staging file.
            if (
                /^\.vaultlink-(?:write|move|edit)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/iu.test(
                    e.name
                )
            ) {
                continue;
            }
            const path = posix.join(dir, e.name);
            if (e.isDirectory()) {
                tree.mkdir(path);
                await visit(path);
            } else {
                assert(e.isFile());
                tree.write(path, await readFile(join(root, path)));
            }
        }
    }
    await visit("");
    return tree;
}

// Check the file namespace at each known commit, including aliases of directory
// components. A lost response breaks knowledge of the preceding occupants.
class Namespace {
    private paths = new Map<string, string>();
    private prefixes = new Map<
        string,
        { spelling: string; count: number; file: boolean }
    >();

    remove(id: string) {
        const old = this.paths.get(id);
        if (!old) {
            return;
        }
        for (const prefix of this.components(old)) {
            const key = this.key(prefix);
            if (--this.prefixes.get(key)!.count === 0) {
                this.prefixes.delete(key);
            }
        }
        this.paths.delete(id);
    }
    private key(prefix: string) {
        return prefix
            .normalize("NFD")
            .toLowerCase()
            .toUpperCase()
            .normalize("NFC");
    }
    private *components(path: string) {
        const parts: string[] = [];
        for (const part of safePath(path).split("/")) {
            parts.push(part);
            yield parts.join("/");
        }
    }
    put(id: string, path: string) {
        this.remove(id);
        for (const prefix of this.components(path)) {
            const key = this.key(prefix);
            const existing = this.prefixes.get(key);
            const file = prefix === path;
            if (existing) {
                assert(
                    !file && !existing.file && existing.spelling === prefix,
                    "conflicting live path at commit: " + path
                );
                existing.count++;
            } else {
                this.prefixes.set(key, { spelling: prefix, count: 1, file });
            }
        }
        this.paths.set(id, path);
    }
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

export function recordPutReply(
    ledger: Ledger,
    reply: AcceptedWrite | RejectedWrite
) {
    const id = reply.request.requestId;
    const previous = ledger.acks.get(id);
    if ("ack" in reply) {
        if (previous) {
            assert.deepEqual(
                reply,
                previous,
                "same request produced different acceptance"
            );
        }
        ledger.acks.set(id, reply);
    } else if (previous) {
        assert.deepEqual(
            reply.request,
            previous.request,
            "retry changed its payload"
        );
        assert.equal(
            reply.documentId,
            previous.documentId,
            "retry changed its document"
        );
        assert(
            previous.ack.type === "Accepted" &&
                previous.request.content === undefined &&
                reply.conflictHead !== undefined &&
                reply.conflictHead > eventId(previous),
            "retry lost its acknowledgement: " + id
        );
        (ledger.renameConflicts ??= []).push({ id, head: reply.conflictHead });
    }
}

export function checkIdentities(
    prior: Map<string, string>,
    documents: VaultDocument[],
    recoveryPaths: Map<string, Set<string>>
) {
    const byId = new Map(documents.map((doc) => [doc.documentId, doc.path]));
    for (const { path, documentId } of documents) {
        const old = prior.get(path);
        if (!old || old === documentId) {
            continue;
        }
        const movedTo = byId.get(old);
        // Recovery may park the original identity at a newly allocated sibling.
        // Once both names have settled, both bindings are stable again.
        assert(
            movedTo &&
                !prior.has(movedTo) &&
                recoveryPaths.get(path)?.has(movedTo),
            "document identity changed at " + path
        );
    }
    for (const { path, documentId } of documents) {
        prior.set(path, documentId);
    }
}

type DurableSync = NonNullable<StoredClient["sync"]>;
export function checkRecoveryMetadata(
    sync: DurableSync,
    server: Tree,
    disk: Tree,
    protectedPath: (path: string) => boolean,
    where: string
) {
    for (const [id, remote] of Object.entries(sync.remoteDocs)) {
        if (protectedPath(remote.path)) {
            continue;
        }
        const doc = sync.docs[id];
        assert(doc, where + ": missing recovery document " + id);
        const hash = createHash("sha256")
            .update(server.files.get(remote.path)!)
            .digest("hex");
        const label = where + ": recovery metadata for " + remote.path;
        assert.equal(doc.path, remote.path, label);
        assert.equal(doc.basePath, remote.path, label);
        assert.equal(doc.baseVersion, remote.version, label);
        assert.deepEqual(
            doc.baseContent,
            { version: remote.contentVersion, hash },
            label
        );
        assert.equal(doc.observedHash, hash, label);
        assert.equal(doc.pendingMerge, undefined, label);
    }
    for (const [id, doc] of Object.entries(sync.docs)) {
        if (Object.hasOwn(sync.remoteDocs, id)) {
            continue;
        }
        assert(
            doc.path && disk.files.has(doc.path) && protectedPath(doc.path),
            where + ": stale recovery document " + id
        );
    }
}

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
        tree.write(safePath(doc.path), data);
        live.set(doc.documentId, doc);
        liveVersions.add(doc.version);
    }

    // A killed client can leave a committed request without a captured reply.
    // Within an uninterrupted sequence of receipts, the exact CAS parent and
    // final live document are known. Across a gap the public content history
    // still supplies the immutable diff base, even when the parent was a rename.
    const writes = [...ledger.acks.values()].sort(
        (a, b) => eventId(a) - eventId(b)
    );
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
                    request.content === undefined
            );
            latest.set(documentId, null);
            continue;
        }
        const doc = ack.document;
        assert.equal(doc.documentId, documentId);
        assert.equal(doc.path, request.path, "acknowledged path");
        const data = await content(documentId, doc.contentVersion);
        assert.equal(data.length, doc.contentSize);
        if (request.content) {
            assert.equal(doc.contentVersion, version, "content write version");
        }
        if (request.content?.type === "Snapshot") {
            assert.deepEqual(
                data,
                bytes({ base64: request.content.value }),
                "immutable acknowledged bytes"
            );
        } else {
            assert(parent !== null, "diff or rename without a parent");
            let base = prior?.contentVersion;
            if (prior?.version !== parent) {
                const history: DocumentVersionWithoutContent[] = await (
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
            if (request.content) {
                assert.deepEqual(
                    data,
                    applyDiff(
                        await content(documentId, base),
                        request.content.value
                    ),
                    "immutable acknowledged bytes"
                );
            } else {
                assert.equal(
                    doc.contentVersion,
                    base,
                    "rename changed content version"
                );
            }
        }
        latest.set(documentId, doc);
    }
    if (head > previous) {
        lastGap = head;
    }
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
    for (const conflict of ledger.renameConflicts ?? []) {
        assert(conflict.head <= head, "rename conflict reported a future head");
        const rename = ledger.acks.get(conflict.id)!;
        const version = eventId(rename);
        const subsequent = writes.filter(
            (w) => eventId(w) > version && eventId(w) <= conflict.head
        );
        // A gap may contain a superseding change. In a fully observed interval
        // another document advancing the head cannot supersede this rename.
        if (subsequent.length === conflict.head - version) {
            assert(
                subsequent.some((w) => w.documentId === rename.documentId),
                "unsuperseded rename lost its receipt"
            );
        }
        const current = live.get(rename.documentId);
        assert(
            !current || current.version > version,
            "unsuperseded rename lost its receipt"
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
                userId
            }) => [
                documentId,
                { path, version, contentVersion, contentSize, userId }
            ]
        )
    );
    return { tree, head, snapshot, remoteDocs };
}

// Wire diff counts are Unicode scalar values. An omitted suffix is discarded.
export function applyDiff(parent: Buffer, operations: (string | number)[]) {
    const original = Array.from(
        new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(parent)
    );
    const pieces = [];
    let offset = 0;
    for (const op of operations) {
        if (typeof op === "string") {
            pieces.push(op);
        } else {
            assert(
                Number.isSafeInteger(op) &&
                    offset + Math.abs(op) <= original.length
            );
            if (op > 0) {
                pieces.push(original.slice(offset, offset + op).join(""));
            }
            offset += Math.abs(op);
        }
    }
    return Buffer.from(pieces.join(""));
}
