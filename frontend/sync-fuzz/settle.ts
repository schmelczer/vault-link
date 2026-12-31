import { errorOf, type Ledger } from "./types.ts";
import type { Sandbox } from "./server.ts";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { checkSettledCheckpoint } from "./checkpoint.ts";
import { inspect } from "./inspection.ts";
import {
    Tree,
    readDisk,
    checkRecoveryMetadata,
    checkIdentities
} from "./oracle.ts";
import type { Replicas } from "./replicas.ts";

export async function settle(
    replicas: Replicas,
    server: Sandbox,
    ledger: Ledger,
    names: string[],
    final: boolean,
    checkBackground: () => void
): Promise<number> {
    const {
        clients,
        client,
        running,
        syncTimeout,
        model,
        checkpoint,
        identities,
        retired,
        protectedEdits
    } = replicas;

    assert(
        Array.isArray(names) &&
            names.length &&
            names.every((name) => clients.get(name)?.started),
        "settle requires selected clients running"
    );

    const deadline = performance.now() + syncTimeout();
    let previous: number | undefined, last: Error | undefined;

    do {
        // A WAN initial sync can keep many sequential transfers in flight.
        // Sample the server after draining, then compare readers to that head.
        const checks = await Promise.allSettled(
            names.map((name) => running(name).call("idle"))
        );

        checkBackground();

        // Freeze the receipts before reading their corresponding snapshot.
        const acks = new Map(ledger.acks);

        const view = await inspect(server, {
            ...ledger,
            retryConflicts: ledger.retryConflicts?.slice() ?? [],
            acks
        });

        ledger.snapshot = view.snapshot;

        try {
            for (const result of checks) {
                if (result.status === "rejected") {
                    throw result.reason;
                }
            }

            const shared = model.shared(names, view.tree, view.writes);
            shared.tree.compareFiles(view.tree, "server");

            const projections = new Map<string, Tree>();

            for (const name of names) {
                const replica = model.replica(name);
                const projection = replica.project(shared.tree);
                projections.set(name, projection);

                const disk = await readDisk(client(name).root, final);
                projection.compareFiles(disk, name);

                const { sync } = await checkpoint(name);

                assert(sync, name + ": missing durable sync metadata");
                assert.equal(
                    sync.vaultKey,
                    JSON.stringify([server.base, "test"]),
                    name + ": durable vault identity"
                );
                assert.equal(
                    sync.headEventId,
                    view.head,
                    name + ": durable snapshot head"
                );
                assert.equal(
                    sync.stateTag,
                    view.snapshot.stateTag,
                    name + ": durable state tag"
                );
                assert.deepEqual(
                    sync.remoteDocs,
                    view.remoteDocs,
                    name + ": durable remote documents"
                );
                assert(
                    !Object.keys(sync.inFlight ?? {}).length,
                    name + ": unacknowledged work"
                );

                checkRecoveryMetadata(
                    sync,
                    view.tree,
                    disk,
                    (path) => replica.protects(path, shared.tree),
                    name
                );

                await checkSettledCheckpoint(
                    sync,
                    ledger,
                    name,
                    client(name).root,
                    (path) => replica.protects(path, shared.tree)
                );

                const publications = new Map<string, string>();

                for (const [id, doc] of Object.entries(sync.docs)) {
                    if (doc.publicationId) {
                        publications.set(id, doc.publicationId);
                    }
                }

                client(name).publications = publications;
            }

            if (view.head === previous && acks.size === ledger.acks.size) {
                // A peer may have deleted the source before an offline
                // rename was published. The surviving move is then a birth.
                const prior = new Map(identities);
                const deleted = new Set(
                    view.writes
                        .filter((w) => w.ack.type === "Deleted")
                        .map((w) => w.documentId)
                );

                for (const [path, id] of prior) {
                    if (deleted.has(id)) {
                        prior.delete(path);
                        retired.add(id);
                    }
                }

                checkIdentities(
                    prior,
                    view.snapshot.documents,
                    shared.recoveryPaths,
                    retired
                );
                identities.clear();

                for (const [path, id] of prior) {
                    identities.set(path, id);
                }

                shared.confirm(view.head, ledger);

                for (const check of ledger.revisions ?? []) {
                    check.through ??= view.head;
                }

                for (const [name, tree] of projections) {
                    const replica = model.replica(name);

                    replica.local = tree;
                    replica.identities.clear();

                    for (const doc of view.snapshot.documents) {
                        if (!replica.protects(doc.path, shared.tree)) {
                            replica.identities.set(doc.path, doc.documentId);
                        }
                    }

                    replica.downloads.clear();
                    protectedEdits.delete(name);
                }

                return view.head;
            }

            previous = view.head;
        } catch (e) {
            last = errorOf(e);
            previous = undefined;
        }

        await sleep(60);
    } while (performance.now() < deadline);

    throw Error(
        "failed to settle: " + (last?.message ?? "history still changing"),
        { cause: last }
    );
}
