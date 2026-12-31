import { readCheckpoint } from "./checkpoint.ts";
import type { Scenario, Settings } from "./types.ts";
import { Expectations } from "./expectations.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { type Actor, stallTimeoutMs } from "./actor.ts";

export interface ProtectedEdit {
    hash: string;
    explicit: boolean;
    sequence: number;
    since: number;
    destinations: Set<string>;
}

interface Client {
    root: string;
    metadata: string;
    actor?: Actor;
    incarnation: number;
    started?: boolean;
    autoWatch?: boolean;
    nativeWatch?: boolean;
    frozen?: boolean;
    mediaIds?: Map<string, string>;
    checkpointSettings?: Settings;
    publications?: Map<string, string>;
}

export type Replicas = ReturnType<typeof createReplicas>;

export function createReplicas(directory: string, trace: Scenario) {
    const model = new Expectations();
    const expected = model.authored;
    const cli = new Set(trace.cli);
    const clients = new Map<string, Client>();
    const retired = new Set<string>();
    const identities = new Map<string, string>();
    const protectedEdits = new Map<string, Map<string, ProtectedEdit>>();

    function client(name: string): Client {
        model.replica(name);

        if (!clients.has(name)) {
            clients.set(name, {
                incarnation: 0,
                root: join(directory, name),
                // A power cut must restore the JSON header and all checkpoint
                // logs together, just like the CLI database and its sidecars.
                metadata: join(directory, name + ".state")
            });
        }

        return clients.get(name)!;
    }

    function storePath(name: string) {
        const { metadata } = client(name);

        return cli.has(name) ? metadata : join(metadata, "client.json");
    }

    function checkpoint(name: string) {
        return readCheckpoint(storePath(name), cli.has(name));
    }

    function running(name: string) {
        const c = client(name);
        assert(c.started && c.actor, "inactive client " + name);

        return c.actor;
    }

    // Initial sync and reload can transfer every file serially. Budget for
    // two one-way delays per request before applying the usual stall timeout.
    const syncTimeout = () =>
        trace.latency
            ? stallTimeoutMs + 1000 * expected.files.size
            : Math.max(stallTimeoutMs, 100 * expected.files.size);

    return {
        model,
        expected,
        cli,
        clients,
        retired,
        identities,
        protectedEdits,
        client,
        storePath,
        checkpoint,
        running,
        syncTimeout
    };
}
