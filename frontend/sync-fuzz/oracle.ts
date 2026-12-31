import {
    eventId,
    type Ledger,
    type AcceptedWrite,
    type RejectedWrite
} from "./types.ts";
import { checkpointEntry } from "./checkpoint.ts";
import { createHash } from "node:crypto";
import type { VaultDocument } from "../sync-client/src/services/types/VaultDocument.ts";
import type { StoredClient } from "sync-client";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, posix } from "node:path";

export function digest(data: Uint8Array) {
    return createHash("sha256").update(data).digest("hex");
}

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
            // Transient mismatches during a transfer are common. Building a
            // line diff of a large byte array can exhaust the settle timeout.
            const actual = other.files.get(path)!;

            if (!actual.equals(expected)) {
                assert.fail(
                    `${where}: bytes of ${path} (${actual.length} bytes, expected ${expected.length})`
                );
            }
        }
    }
}

export async function readDisk(root: string, requireCleanup = false) {
    const tree = new Tree();

    async function visit(dir: string) {
        for (const e of await readdir(join(root, dir), {
            withFileTypes: true
        })) {
            // A killed atomic replacement can leave a private same-directory staging file.
            if (
                /^\.vaultlink-[a-z]+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/iu.test(
                    e.name
                )
            ) {
                assert(
                    !requireCleanup,
                    "abandoned staging file " + posix.join(dir, e.name)
                );
                continue;
            }

            const path = posix.join(dir, e.name);

            if (path === ".vault-link-sync" && e.isDirectory()) {
                // Offline recovery copies are not part of the shared tree.
                continue;
            }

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
export class Namespace {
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

export function recordPutReply(
    ledger: Ledger,
    reply: AcceptedWrite | RejectedWrite
) {
    const id = reply.request.requestId;
    const previous = ledger.acks.get(id);

    if (!previous) {
        if ("ack" in reply) {
            ledger.acks.set(id, reply);
        }

        return;
    }

    // A restarted worker has a new device ID. The original receipt must
    // still attribute the write to the device that committed it.
    assert.deepEqual(
        reply.request,
        { ...previous.request, deviceId: reply.request.deviceId },
        "retry changed its payload"
    );
    assert.equal(
        reply.documentId,
        previous.documentId,
        "retry changed its document"
    );

    if ("ack" in reply) {
        assert.deepEqual(
            reply.ack,
            previous.ack,
            "same request produced different acceptance"
        );

        return;
    }

    assert(
        previous.ack.type === "Accepted" &&
            reply.status === 200 &&
            reply.conflictHead !== undefined &&
            reply.conflictHead > eventId(previous),
        "retry lost its acknowledgement: " + id
    );

    (ledger.retryConflicts ??= []).push({ id, head: reply.conflictHead });
}

// A native file object can survive a rename even when it is empty or
// identical to its neighbors. Only unmatched files use content inference.
export function moveIdentities(
    prior: Map<string, string>,
    retired: Set<string>,
    moved: Map<string, { to: string; data: Buffer; tracked?: boolean }>,
    replace: boolean
) {
    const counts = new Map<string, number>();

    for (const { data, tracked } of moved.values()) {
        if (tracked) {
            continue;
        }

        const hash = digest(data);
        counts.set(hash, (counts.get(hash) ?? 0) + 1);
    }

    for (const [from, { to, data, tracked }] of moved) {
        const id = prior.get(from);
        prior.delete(from);

        // A tracked source wins over an occupied destination. Without a
        // stable identity the destination instead sees a content edit.
        if (!tracked && replace && prior.has(to)) {
            continue;
        }

        prior.delete(to);

        if (
            id &&
            (tracked || (data.length && counts.get(digest(data)) === 1))
        ) {
            prior.set(to, id);
        } else if (id) {
            retired.add(id);
        }
    }
}

export function checkIdentities(
    prior: Map<string, string>,
    documents: VaultDocument[],
    recoveryPaths: Map<string, Set<string>>,
    retired: ReadonlySet<string> = new Set()
) {
    const byId = new Map(documents.map((doc) => [doc.documentId, doc.path]));

    for (const { path, documentId } of documents) {
        assert(
            !retired.has(documentId),
            "ambiguous move reused identity at " + path
        );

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

        const doc = checkpointEntry(sync.docs, id);
        assert(doc, where + ": missing recovery document " + id);

        const hash = digest(server.files.get(remote.path)!);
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
        assert.equal(doc.discardedBranchHash, undefined, label);
        assert.equal(doc.discardedWriteHash, undefined, label);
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
