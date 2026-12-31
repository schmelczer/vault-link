import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createFaults } from "./faults.ts";
import { isAsyncBoundary } from "./schedule.ts";
import type {
    SyncClient as Client,
    StoredClient,
    MetadataPersistenceProvider
} from "sync-client";
import {
    errorOf,
    type Diagnostics,
    type WorkerCommand,
    type WorkerReply
} from "./types.ts";
import { Latency } from "./latency.ts";
import { LogicalClock } from "./clock.ts";
import { CheckpointAudit } from "./checkpoint-audit.ts";
import { readCheckpoint, verifySavedCheckpoint } from "./checkpoint.ts";
import { checkCompatibility } from "./compatibility.ts";
import { Discovery } from "./discovery.ts";
import { createNetwork } from "./worker-network.ts";

// Each actor runs the production bundle and CLI adapters in a killable Node process.
let clock: LogicalClock | undefined;

const req = createRequire(
    new URL("../../frontend/local-client-cli/package.json", import.meta.url)
);

// The private worker allocates stable document, request and staging UUIDs.
// Keep the server credentials and all production processes on their normal RNG.
const identitySeed = process.env.SYNC_FUZZ_ID_SEED;

if (identitySeed) {
    let ordinal = 0;

    const nextId = () => {
        const id = createHash("sha256")
            .update(identitySeed + "/" + ordinal++)
            .digest()
            .subarray(0, 16);
        id[6] = (id.readUInt8(6) & 15) | 64;
        id[8] = (id.readUInt8(8) & 63) | 128;

        const hex = id.toString("hex");

        return [
            hex.slice(0, 8),
            hex.slice(8, 12),
            hex.slice(12, 16),
            hex.slice(16, 20),
            hex.slice(20)
        ].join("-");
    };

    req("node:crypto").randomUUID = nextId;
    Object.assign(globalThis.crypto, { randomUUID: nextId });
}

const {
    SyncClient,
    fetchTransport,
    DEFAULT_SETTINGS
}: typeof import("sync-client") = req("sync-client");
const {
    NodeFileSystemOperations,
    StreamingFiles,
    ClientPersistence
}: typeof import("sync-client/node") = req("sync-client/node");

let closeState: (() => void) | undefined;

function cliAdapters(): typeof import("../local-client-cli/src/vault-state.ts") &
    typeof import("../local-client-cli/src/http.ts") &
    typeof import("../local-client-cli/src/file-watcher.ts") {
    if (
        existsSync(
            new URL(
                "../../frontend/local-client-cli/adapters.cjs",
                import.meta.url
            )
        )
    ) {
        return req("./adapters.cjs");
    }

    // Unarchived workers run directly from the TypeScript checkout.
    req("tsx/cjs");

    return {
        ...req("./src/vault-state.ts"),
        ...req("./src/http.ts"),
        ...req("./src/file-watcher.ts")
    };
}

let client: Client | undefined, startup: Promise<void> | undefined;
const discovery = new Discovery();
let vaultRoot: string, storePath: string;
let cliWorker = false;

function activeClient(): Client {
    assert(client, "client has not started");
    return client;
}

let validToken: string;
const failures: string[] = [];
let cursors: NonNullable<Diagnostics["cursors"]> = [];

function reportStartupFailure(cause: unknown) {
    const message = errorOf(cause).message;
    failures.push(message);
    send({ violation: "client startup failed: " + message });
}

const send = (message: WorkerReply) => {
    assert(process.send);

    process.send(message);
};

let auditing = false;
let ticket = 0;
const audits = new Map<number, () => void>();

const { arm, counts, instrument, matches, point, release } = createFaults(
    send,
    async (boundary) => {
        if (!auditing) {
            return;
        }

        const audit = ++ticket;
        const done = Promise.withResolvers<void>();
        audits.set(audit, done.resolve);
        send({ audit, boundary });

        await done.promise;
    }
);

// Native checkpoints cannot await deferred deliveries. A synchronous gate
// still blocks inside point() until the scheduler releases it.
function synchronousPoint(label: string): void {
    void point(label);
}

const network = createNetwork(fetchTransport(), send, point);

async function command(cmd: WorkerCommand): Promise<void | Diagnostics> {
    const [op, a, b] = cmd;

    if (
        ["idle", "notify", "settings", "reset", "cursor", "close"].includes(op)
    ) {
        await startup;
    }

    switch (op) {
        case "verified": {
            const done = audits.get(a);
            assert(done, "unknown audit");
            audits.delete(a);
            done();
            break;
        }

        case "arm": {
            const [, tag, pattern, effect, nth] = cmd;
            arm(tag, pattern, effect, nth);
            break;
        }

        case "gates":
            for (const [tag, pattern] of a) {
                const asyncPoint = isAsyncBoundary(pattern);
                arm(tag, pattern, asyncPoint ? "defer" : "hold", 1, true);
            }
            break;

        case "freeze":
            assert(
                !startup && !clock,
                "freeze the clock before starting the actor"
            );
            clock = new LogicalClock((label) => {
                const effect = point(label);
                return effect instanceof Promise ? effect : undefined;
            });
            break;

        case "tick":
            assert(clock, "tick needs a frozen clock");
            await clock.tick(a);
            break;

        case "start": {
            const [, root, metadata, base, token] = cmd;
            assert(!startup);

            validToken = token;
            vaultRoot = root;
            storePath = metadata;
            cliWorker = !!cmd[6];

            if (cmd[5] === "wan") {
                network.state.latency = new Latency(
                    identitySeed ?? "standalone"
                );
            }

            let writing: string | undefined;
            const cli = cmd[6];
            network.state.chunkBytes = cmd[7];
            auditing = !!cmd[8];
            const Disk = cli ? StreamingFiles : NodeFileSystemOperations;
            const disk = new Disk(root, {
                checkpoint(label) {
                    if (label.startsWith("native:staging:")) {
                        writing = label.slice("native:staging:".length);
                    }

                    synchronousPoint(label);
                },

                write(fd, data) {
                    const label = "native:partial:" + writing;
                    if (!matches(label)) {
                        return writeFileSync(fd, data);
                    }

                    const raw =
                        typeof data === "string"
                            ? Buffer.from(data)
                            : Buffer.from(
                                  data.buffer,
                                  data.byteOffset,
                                  data.byteLength
                              );

                    assert(
                        raw.length >= 2,
                        "partial write requires at least two bytes"
                    );

                    const cut = Math.floor(raw.length / 2);
                    writeFileSync(fd, raw.subarray(0, cut));
                    synchronousPoint(label);
                    writeFileSync(fd, raw.subarray(cut));
                }
            });

            const settings = {
                ...DEFAULT_SETTINGS,
                remoteUri: base,
                token,
                vaultName: "test",
                isSyncEnabled: true,
                networkRetryIntervalMs: 120,
                webSocketRetryIntervalMs: 120
            };

            let persistence: MetadataPersistenceProvider;

            if (cli) {
                const { VaultState, nodeTransport } = cliAdapters();
                mkdirSync(metadata, { recursive: true });

                const state = VaultState.open(
                    metadata,
                    { ...settings, ...cli },
                    disk.verifyRoot,
                    undefined,
                    synchronousPoint
                );
                closeState = () => state.close();
                persistence = state;
                network.state.transport = nodeTransport;
            } else {
                const store = new ClientPersistence(metadata, synchronousPoint);
                const initial = store.load.bind(store);

                store.load = async () => {
                    const data = await initial();

                    return {
                        ...data,
                        settings: { ...settings, ...data?.settings }
                    };
                };

                persistence = store;
            }

            const monitor = new CheckpointAudit();

            if (auditing) {
                let durable: StoredClient | undefined;
                const load = persistence.load.bind(persistence);
                const save = persistence.save.bind(persistence);

                persistence.load = async () => {
                    const data = await load();

                    if (data?.sync) {
                        durable = await readCheckpoint(metadata, cliWorker);
                    }

                    return data;
                };

                const inspectSave = async (
                    data: StoredClient,
                    succeeded: boolean
                ) => {
                    if (!succeeded && !durable) {
                        return;
                    }

                    try {
                        durable = await verifySavedCheckpoint(
                            metadata,
                            cliWorker,
                            data,
                            succeeded ? undefined : durable
                        );

                        if (succeeded) {
                            monitor.saved(durable);
                        }
                    } catch (error) {
                        send({
                            violation:
                                "checkpoint replay disagrees with save: " +
                                errorOf(error).message
                        });
                    }
                };

                persistence.save = async (data, changed) => {
                    let succeeded = false;

                    try {
                        await save(data, changed);
                        succeeded = true;
                    } finally {
                        await inspectSave(data, succeeded);
                    }
                };
            }

            startup = (async () => {
                client = await SyncClient.create({
                    fs: instrument(disk, "fs"),
                    persistence: instrument(persistence, "metadata"),
                    transport: network.instrumentedTransport,
                    webSocket: network.Socket,
                    ...(clock && { clock })
                });

                if (auditing) {
                    client.onSyncStateChanged.add(() => {
                        try {
                            monitor.statuses(activeClient());
                        } catch (error) {
                            send({ violation: errorOf(error).message });
                        }
                    });
                }

                client.onRemoteCursorsUpdated.add((visible) => {
                    cursors = visible;
                });

                client.start().catch(reportStartupFailure);
            })();

            startup.catch(reportStartupFailure);
            break;
        }

        case "idle":
            assert(client, "client has not started");
            await network.watcher.drained;
            await client.waitUntilFinished();
            break;

        case "notify":
            await network.notifyWatcher(async () => {
                await point("before watcher notify " + a);

                activeClient().syncLocallyUpdatedFiles(b ? [b, a] : [a]);
            });
            break;

        case "settings": {
            const { credential, ...settings } = a;

            await activeClient().setSettings({
                ...settings,
                ...(credential && {
                    token:
                        credential === "valid"
                            ? validToken
                            : "invalid-fuzz-credential"
                })
            });
            break;
        }

        case "reset":
            await activeClient().reset();
            break;

        case "cursor":
            activeClient().updateLocalCursors(a);
            break;

        case "message":
            network.message(a);
            break;

        case "network":
            network.connect(a);
            break;

        case "compat":
            await startup;
            await checkCompatibility(
                storePath,
                activeClient().settings,
                cliWorker ? cliAdapters().VaultState : undefined
            );
            break;

        case "watch":
            await startup;

            if (a) {
                await discovery.start(
                    vaultRoot,
                    activeClient(),
                    cliAdapters().watchVault
                );
            } else {
                discovery.close();
            }
            break;

        case "watched":
            await discovery.observed(a);
            break;

        case "close":
            discovery.close();
            await network.watcher.drained;
            await client?.destroy();
            closeState?.();
            break;

        case "continue":
            release(a);
            break;

        case "disconnect": {
            await network.disconnect();
            break;
        }

        case "observe":
            counts.clear();
            break;

        case "diagnose":
            return {
                failures,
                counts: Object.fromEntries(counts),
                ...(a && {
                    status: activeClient().getDocumentSyncingStatus(a),
                    cursors
                })
            };

        default:
            throw Error("unknown worker operation " + op);
    }
}

process.on("disconnect", () => process.exit(0));

process.on("message", ({ id, cmd }: { id: number; cmd: WorkerCommand }) => {
    void replyToCommand(id, cmd);
});

async function replyToCommand(id: number, cmd: WorkerCommand) {
    try {
        send({ id, result: await command(cmd) });
    } catch (e) {
        send({ id, error: errorOf(e).stack ?? String(e) });
    }
}
