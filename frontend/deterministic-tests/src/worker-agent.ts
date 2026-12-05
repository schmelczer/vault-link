import { Worker } from "node:worker_threads";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";
import { utils, type SyncSettings } from "sync-client";
import { DeterministicAgent } from "./deterministic-agent";
import type { AgentWorkerInput, AgentWorkerState } from "./agent-worker";
import { withTimeout } from "./utils/with-timeout";
import { WAIT_TIMEOUT_MS } from "./consts";

/** Owns a live client runtime for its whole scenario. Hard reset terminates that
 * runtime at its current durable state, without draining, destroy or a flush. */
export class WorkerAgent extends DeterministicAgent {
    private worker?: Worker;
    private workerFailure?: Error;
    private serial = 0;
    private state?: AgentWorkerState;
    private readonly calls = new Map<
        number,
        ReturnType<typeof Promise.withResolvers<unknown>>
    >();
    private readonly nativeRoot?: string;
    private readonly forwarded: Promise<unknown>[] = [];
    public constructor(
        clientId: number,
        private readonly initialSettings: Partial<SyncSettings>,
        private readonly emitLog: (message: string) => void,
        private readonly backend: "memory" | "node"
    ) {
        super(clientId, initialSettings, emitLog);
        if (backend === "node")
            this.nativeRoot = fs.mkdtempSync(
                path.join(os.tmpdir(), "vault-link-live-")
            );
        for (const method of [
            "read",
            "write",
            "atomicSave",
            "rename",
            "delete",
            "drain",
            "drainNotifications",
            "waitForSync",
            "disableSync",
            "enableSync",
            "reset",
            "setSettings",
            "waitForSaveFailure",
            "crashDuringSync",
            "restartAfterCrash",
            "crashRecovery",
            "waitForObservation",
            "waitForDroppedCreateResponse",
            "waitForHistoryEntry",
            "waitForFilesystemEdit"
        ])
            Object.defineProperty(this, method, {
                value: (...args: unknown[]) => this.rpc(method, args)
            });
        for (const method of [
            "delayNotifications",
            "flushNotifications",
            "failSave",
            "pauseWebSocket",
            "resumeWebSocket",
            "pauseObservation",
            "resumeObservation",
            "dropNextCreateResponse",
            "dropNextResponse",
            "renameNextWrite",
            "editAtFilesystemBoundary"
        ])
            Object.defineProperty(this, method, {
                value: (...args: unknown[]) => this.forward(method, args)
            });
        for (const method of [
            "hold",
            "resumeRequest",
            "releaseRequests",
            "beginServerReset",
            "endServerReset"
        ])
            Object.defineProperty(this.network, method, {
                value: (...args: unknown[]) =>
                    this.forward(`network.${method}`, args)
            });
        for (const method of [
            "waitForHeldRequest",
            "waitForObservation",
            "wait"
        ])
            Object.defineProperty(this.network, method, {
                value: (...args: unknown[]) =>
                    this.rpc(`network.${method}`, args)
            });
        Object.defineProperty(this.disk, "userWrite", {
            value: (...args: unknown[]) => this.rpc("disk.userWrite", args)
        });
        Object.defineProperty(this.network, "requestsSinceCheckpoint", {
            value: () => this.state?.checkpointRequests ?? []
        });
    }
    private forward(method: string, args: unknown[]): Promise<unknown> {
        const promise = this.rpc(method, args);
        // Keep any asynchronous control failure for the next awaited command.
        promise.catch(() => {});
        this.forwarded.push(promise);
        return promise;
    }
    private async rpc(method: string, args: unknown[] = []): Promise<unknown> {
        if (!this.worker) throw new Error("Worker runtime is unavailable");
        if (this.workerFailure) throw this.workerFailure;
        const pending = this.forwarded.splice(0);
        const id = this.serial++;
        const result = Promise.withResolvers<unknown>();
        this.calls.set(id, result);
        try {
            this.worker.postMessage({ id, method, args });
            const [answer] = await utils.awaitAll([
                withTimeout(
                    result.promise,
                    WAIT_TIMEOUT_MS,
                    `Worker command timed out: ${method}`
                ),
                ...pending
            ]);
            return answer;
        } finally {
            this.calls.delete(id);
        }
    }
    private async launch(): Promise<void> {
        const ready = Promise.withResolvers<void>();
        const input: AgentWorkerInput = {
            clientId: this.clientId,
            settings: this.initialSettings,
            filesystem: this.backend,
            nativeRoot: this.nativeRoot,
            state: this.state
        };
        const worker = new Worker(
            path.resolve(
                __dirname,
                "../../../frontend/deterministic-tests/dist/agent-worker.js"
            ),
            { workerData: input }
        );
        this.worker = worker;
        this.workerFailure = undefined;
        const failed = (error: Error): void => {
            this.workerFailure = error;
            ready.reject(error);
            for (const call of this.calls.values()) call.reject(error);
        };
        worker.on("error", failed);
        worker.on("exit", (code) =>
            failed(new Error(`Worker runtime exited: ${code}`))
        );
        worker.on(
            "message",
            (message: {
                id?: number;
                log?: string;
                ready?: boolean;
                state?: AgentWorkerState;
                error?: string;
                result?: unknown;
            }) => {
                if (message.log) this.emitLog(message.log);
                void (async () => {
                    if (message.state) {
                        this.state = message.state;
                        this.disk.restore(message.state.disk);
                        await this.persistence.save(message.state.stored);
                        this.network.requests.splice(
                            0,
                            this.network.requests.length,
                            ...message.state.requests
                        );
                        this.network.schedule.splice(
                            0,
                            this.network.schedule.length,
                            ...message.state.schedule
                        );
                    }
                    if (message.ready) ready.resolve();
                    if (message.id !== undefined) {
                        const call = this.calls.get(message.id);
                        this.calls.delete(message.id);
                        if (message.error)
                            call?.reject(new Error(message.error));
                        else call?.resolve(message.result);
                    } else if (message.error)
                        ready.reject(new Error(message.error));
                })().catch((error: unknown) =>
                    failed(
                        error instanceof Error
                            ? error
                            : new Error(String(error))
                    )
                );
            }
        );
        await withTimeout(
            ready.promise,
            WAIT_TIMEOUT_MS,
            "Worker failed to start"
        );
        await this.rpc("init");
    }
    public override async init(): Promise<void> {
        await this.launch();
    }
    public override async hardReset(): Promise<void> {
        await this.rpc("capture-and-block");
        const requestId =
            this.state!.stored.database?.pending?.request.requestId;
        const interrupted =
            requestId === undefined
                ? undefined
                : this.state!.requests.findLast(
                      (request) => request.body.requestId === requestId
                  );
        const firstRetry = this.state!.requests.length;
        await this.worker!.terminate();
        this.calls.clear();
        this.worker = undefined;
        this.state!.schedule.push({
            type: "runtime-reset",
            detail: { mode: "hard", active: true }
        });
        await this.launch();
        await this.waitForSync();
        if (interrupted) {
            const retry = this.network.requests[firstRetry];
            assert(retry, "Hard-reset CAS was never retried");
            assert.equal(
                retry.url,
                interrupted.url,
                "Hard-reset retry changed target"
            );
            assert.deepEqual(
                retry.body,
                interrupted.body,
                "Hard-reset retry changed payload/request identity"
            );
        }
    }
    public override async cleanup(): Promise<void> {
        try {
            if (this.worker) await this.rpc("cleanup");
        } finally {
            await this.worker?.terminate();
            this.worker = undefined;
            if (this.nativeRoot)
                fs.rmSync(this.nativeRoot, { recursive: true, force: true });
        }
    }
}
