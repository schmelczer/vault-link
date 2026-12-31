import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, posix } from "node:path";
import type { StoredClient } from "sync-client/persistence";
import type { VaultSnapshot } from "../sync-client/src/services/types/VaultSnapshot.ts";
import type { UploadStatus } from "../sync-client/src/services/types/UploadStatus.ts";
import { setTimeout as sleep } from "node:timers/promises";
import type { Replicas } from "./replicas.ts";
import type {
    Step,
    Observation,
    Diagnostics,
    Ledger,
    Presence,
    Status
} from "./types.ts";
import { digest, safePath } from "./oracle.ts";
import { conflictSource } from "./expectations.ts";
import type { Sandbox } from "./server.ts";

export async function checkObservation(
    { checkpoint, running, expected }: Replicas,
    ledger: Ledger,
    record: (event: Observation) => void,
    {
        devices,
        selections
    }: {
        devices: ReadonlyMap<string, string>;
        selections: ReadonlyMap<string, Set<string>>;
    },
    command: Extract<Step, ["checkpoint" | "status" | "presence", ...unknown[]]>
) {
    const [op, a, b, c] = command;

    switch (op) {
        case "checkpoint": {
            const { sync } = await checkpoint(a);
            assert(
                sync && ledger.snapshot,
                "checkpoint requires a prior settle"
            );
            assert.equal(
                sync.headEventId,
                ledger.snapshot.headEventId,
                "durable head advanced before download"
            );
            assert.equal(
                sync.stateTag,
                ledger.snapshot.stateTag,
                "durable tag advanced before download"
            );

            record({ actor: a, checked: op });
            break;
        }

        case "status": {
            const sample = await running(a).call("diagnose", b);

            checkStatus(sample.status, c);
            record({ actor: a, checked: op, path: b });
            break;
        }

        case "presence": {
            const deadline = performance.now() + 5000;

            for (;;) {
                const sample = await running(a).call("diagnose", b);
                const visible = sample.cursors?.some((peer) =>
                    peer.documentsWithCursors.some(
                        (doc) => doc.relativePath === b
                    )
                );

                if (
                    visible === (c !== "absent") ||
                    performance.now() >= deadline
                ) {
                    let sender: string | undefined;

                    if (c !== "absent") {
                        const owners = [...selections].filter(
                            ([actor, paths]) => actor !== a && paths.has(b)
                        );
                        assert.equal(
                            owners.length,
                            1,
                            "ambiguous cursor sender"
                        );
                        sender = devices.get(owners[0]![0]);
                        assert(sender, "missing sender handshake");
                    }

                    checkPresence(
                        sample,
                        b,
                        c,
                        ledger,
                        expected.files.get(b),
                        sender
                    );
                    record({ actor: a, checked: op, path: b });
                    break;
                }

                await sleep(20);
            }
            break;
        }
    }
}

export function checkStatus(actual: string | undefined, expected: Status) {
    if (expected === "pending") {
        assert(
            actual === "SYNCING" || actual === "AWAITING_CONFIRMATION",
            "unresolved upload reported " + actual
        );
    } else {
        assert.equal(actual, expected, "incorrect document status");
    }
}

export function checkPresence(
    { cursors }: Diagnostics,
    path: string,
    expected: Presence,
    ledger: Ledger,
    data: Buffer | undefined,
    sender?: string
) {
    assert(cursors, "missing cursor observation");
    const documents = cursors
        .flatMap((client) =>
            client.documentsWithCursors.map((doc) => ({
                ...doc,
                deviceId: client.deviceId,
                user: client.userName
            }))
        )
        .filter((doc) => doc.relativePath === path);

    if (expected === "absent") {
        assert.equal(documents.length, 0, "unexpected cursor at " + path);
        return;
    }

    const remote = ledger.snapshot?.documents.find((doc) => doc.path === path);
    assert(remote && data, "unknown cursor target " + path);
    assert.equal(documents.length, 1, "expected one cursor owner at " + path);
    const doc = documents[0]!;

    if (sender !== undefined) {
        assert.equal(doc.deviceId, sender, "wrong cursor owner");
        assert.equal(doc.user, "test", "wrong cursor user");
    }

    assert.equal(
        doc.documentId,
        remote.documentId,
        "cursor followed a reused name"
    );

    if (expected === "stale") {
        assert(doc.isOutdated, "old cursor shown as current");
        return;
    }

    assert(!doc.isOutdated, "current cursor shown as outdated");
    for (const span of doc.cursors) {
        assert(
            Number.isSafeInteger(span.start) &&
                Number.isSafeInteger(span.end) &&
                span.start >= 0 &&
                span.start <= span.end &&
                span.end <= data.toString().length,
            "cursor outside text"
        );
    }

    assert.equal(
        doc.vaultUpdateId,
        remote.contentVersion,
        "stale cursor version"
    );
    assert.deepEqual(
        doc.cursors,
        [{ start: expected[0], end: expected[1] }],
        "wrong cursor selection"
    );
}

// A receipt, digest or an unlinked temporary write alone cannot recover bytes.
// Sample only at explicit boundaries. A failed sample is never retried by settle.
export async function locateEdit(
    root: string,
    path: string,
    hash: string,
    checkpoint: () => Promise<StoredClient>,
    ledger: Ledger,
    server: Pick<Sandbox, "get">,
    since = 0,
    destinations: ReadonlySet<string> = new Set(),
    preserves: (result: string) => boolean = (result) => result === hash,
    sequence = 0
) {
    const local = await locateLocal(root, path, preserves, destinations);

    if (local) {
        return local;
    }

    // Resolve a lost reply by request ID. Only immutable bytes count as a
    // surviving copy, and a matching old revision cannot cover a new save.
    let snapshot: VaultSnapshot | undefined;

    for (const [id, attempts] of ledger.attempts ?? []) {
        const { documentId, request } = attempts[0]!;
        if (
            (attempts[0]!.authoredThrough ?? 0) < sequence ||
            !request.path ||
            !request.hash ||
            !preserves(request.hash) ||
            (request.path !== path &&
                conflictSource(request.path) !== path &&
                !destinations.has(request.path))
        ) {
            continue;
        }

        const ack = ledger.acks.get(id)?.ack;
        let version: number | null;
        let tag: string;

        if (ack?.type === "Accepted") {
            version = ack.document.contentVersion;
            tag = ack.stateTag;
        } else {
            snapshot ??= (await (
                await server.get("/vault-snapshot")
            ).json()) as VaultSnapshot;
            tag = snapshot.stateTag;
            const query = new URLSearchParams({
                requestId: id,
                baseStateTag: tag
            });
            const status: UploadStatus = await (
                await server.get(
                    `/documents/${documentId}/upload-status?${query}`
                )
            ).json();
            version = status.version;
        }

        if (version === null || version <= since) {
            continue;
        }

        const response = await server.get(
            `/documents/${documentId}/versions/${version}/content?baseStateTag=${encodeURIComponent(tag)}`
        );

        assert.equal(
            digest(Buffer.from(await response.arrayBuffer())),
            request.hash,
            "incorrect protected server revision"
        );
        return "server";
    }

    const { sync } = await checkpoint();

    for (const op of Object.values(sync?.inFlight ?? {})) {
        if (op.kind !== "move" || !op.recoverable || op.from !== path) {
            continue;
        }

        const dest = safePath(op.path);
        const ticket = safePath(".vaultlink-move-" + op.requestId + ".tmp");
        const receipt = join(root, posix.dirname(dest), ticket);

        if (
            (await matches(join(root, dest), preserves)) ||
            (await matches(receipt, preserves))
        ) {
            return "pending move";
        }
    }

    throw Error("no recoverable copy of protected edit at " + path);
}

async function matches(file: string, preserves: (hash: string) => boolean) {
    try {
        return preserves(digest(await readFile(file)));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }

        return false;
    }
}

async function locateLocal(
    root: string,
    path: string,
    preserves: (hash: string) => boolean,
    destinations: ReadonlySet<string>
) {
    for (const dest of destinations) {
        if (await matches(join(root, dest), preserves)) {
            return "moved";
        }
    }

    if (await matches(join(root, path), preserves)) {
        return "file";
    }

    const folder = posix.dirname(path);
    const names = await readdir(join(root, folder)).catch((error) => {
        if (error.code !== "ENOENT") {
            throw error;
        }

        return [];
    });

    for (const name of names) {
        // The original inode can be between removal and revalidation.
        // The recovery marker binds these bytes to this particular filename.
        const held = /^\.vaultlink-hold-([a-f0-9-]{36})\.tmp$/u.exec(name);

        if (held && (await matches(join(root, folder, name), preserves))) {
            const marker = join(
                root,
                folder,
                ".vaultlink-origin-" + held[1] + ".tmp"
            );
            const record: unknown = JSON.parse(await readFile(marker, "utf8"));

            if (Array.isArray(record) && record[0] === posix.basename(path)) {
                return "held";
            }
        }

        const candidate = posix.join(folder, name);

        if (
            conflictSource(candidate) === path &&
            (await matches(join(root, candidate), preserves))
        ) {
            return "sibling";
        }
    }

    return undefined;
}
