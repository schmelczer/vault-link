import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";
import type {
    WorkerCommand,
    WorkerEvent,
    WorkerReply,
    Diagnostics
} from "./types.ts";

export const stallTimeoutMs = 30_000;

export function bounded<T>(
    promise: Promise<T>,
    label: string,
    ms = stallTimeoutMs
): Promise<T> {
    let timer: NodeJS.Timeout;
    return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(Error("timed out: " + label)), ms);
        })
    ]).finally(() => clearTimeout(timer));
}

export class Actor {
    private readonly pending = new Map<
        number,
        PromiseWithResolvers<Diagnostics | void>
    >();
    private seq = 0;
    private readonly syncTimeout: () => number;
    private readonly child: ChildProcess;
    private readonly exit: Promise<unknown[]>;
    constructor(
        onEvent: (e: WorkerEvent) => void,
        worker = new URL("./worker.ts", import.meta.url),
        identitySeed = "standalone",
        syncTimeout = () => stallTimeoutMs
    ) {
        this.syncTimeout = syncTimeout;
        const requireCli = createRequire(
            new URL(
                "../../frontend/local-client-cli/package.json",
                import.meta.url
            )
        );
        const legacyLoader = new URL(
            "../../frontend/local-client-cli/legacy-adapters.cjs",
            worker
        );
        this.child = fork(worker, [], {
            env: {
                ...process.env,
                SYNC_FUZZ_ID_SEED: identitySeed,
                ...(existsSync(legacyLoader)
                    ? { SYNC_FUZZ_TSX: fileURLToPath(legacyLoader) }
                    : !existsSync(
                          new URL(
                              "../../frontend/sync-client/node/node-filesystem.cjs",
                              worker
                          )
                      ) && { SYNC_FUZZ_TSX: requireCli.resolve("tsx/cjs") })
            },
            stdio: ["ignore", "inherit", "inherit", "ipc", "pipe"]
        });
        this.exit = once(this.child, "exit");
        this.child.on("message", (msg: WorkerReply) => {
            if (!("id" in msg)) {
                return onEvent(msg);
            }
            const call = this.pending.get(msg.id);
            if (!call) {
                return;
            }
            if (msg.error) {
                call.reject(Error(msg.error));
            } else {
                call.resolve(msg.result);
            }
        });
        this.exit.then(([code, signal]) => {
            for (const call of this.pending.values()) {
                call.reject(Error("worker exited: " + (signal ?? code)));
            }
        });
    }
    call(cmd: "diagnose"): Promise<Diagnostics>;
    call(...cmd: Exclude<WorkerCommand, ["diagnose"]>): Promise<void>;
    async call(...cmd: WorkerCommand): Promise<Diagnostics | void> {
        const id = ++this.seq;
        const call = Promise.withResolvers<Diagnostics | void>();
        this.pending.set(id, call);
        try {
            assert(this.child.connected, "worker disconnected");
            this.child.send({ id, cmd });
            return await bounded(
                call.promise,
                cmd[0],
                ["idle", "settings", "reset", "close"].includes(cmd[0])
                    ? this.syncTimeout()
                    : undefined
            );
        } finally {
            this.pending.delete(id);
        }
    }
    release() {
        const pipe = this.child.stdio[4];
        assert(pipe instanceof Writable);
        pipe.write(Buffer.from([1]));
    }
    async kill() {
        this.child.kill("SIGKILL");
        await bounded(this.exit, "worker exit");
    }
}
