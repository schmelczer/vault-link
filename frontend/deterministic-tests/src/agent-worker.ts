import { parentPort, workerData } from "node:worker_threads";
import { DeterministicAgent } from "./deterministic-agent";
import type { StoredClient, DiskImage } from "../../test-support/storage";
import type { SyncSettings } from "sync-client";
import type { RequestRecord } from "../../test-support/network";

export interface AgentWorkerState {
    disk: DiskImage;
    stored: StoredClient;
    requests: RequestRecord[];
    schedule: { type: string; detail: unknown }[];
    checkpointRequests?: RequestRecord[];
}
export interface AgentWorkerInput {
    clientId: number;
    settings: Partial<SyncSettings>;
    filesystem: "memory" | "node";
    nativeRoot?: string;
    state?: AgentWorkerState;
}
const input = workerData as AgentWorkerInput;
const agent = new DeterministicAgent(
    input.clientId,
    input.settings,
    (message) => parentPort!.postMessage({ log: message }),
    input.filesystem,
    input.nativeRoot
);
const snapshot = (): AgentWorkerState => ({
    disk: agent.disk.image(),
    stored: agent.persistence.snapshot(),
    requests: agent.network.requests,
    schedule: agent.network.schedule,
    checkpointRequests: agent.network.checkpointRequests()
});
async function main(): Promise<void> {
    if (input.state) {
        agent.disk.restore(input.state.disk);
        await agent.persistence.save(input.state.stored);
        agent.network.requests.push(...input.state.requests);
        agent.network.schedule.push(...input.state.schedule);
    }
    parentPort!.on(
        "message",
        (message: { id: number; method: string; args: unknown[] }) => {
            const beforeCleanup =
                message.method === "cleanup" ? snapshot() : undefined;
            void (async () => {
                if (message.method === "capture-and-block") {
                    agent.assertKillable();
                    parentPort!.postMessage({
                        id: message.id,
                        state: snapshot()
                    });
                    Atomics.wait(
                        new Int32Array(new SharedArrayBuffer(4)),
                        0,
                        0
                    );
                    return;
                }
                const parts = message.method.split(".");
                let target: unknown = agent;
                for (const part of parts.slice(0, -1))
                    target = (target as Record<string, unknown>)[part];
                const result = await (
                    target as Record<string, (...args: unknown[]) => unknown>
                )[parts.at(-1)!].apply(target, message.args);
                parentPort!.postMessage({
                    id: message.id,
                    result,
                    state: beforeCleanup ?? snapshot()
                });
            })().catch((error: unknown) =>
                parentPort!.postMessage({
                    id: message.id,
                    error: String(error),
                    state: beforeCleanup ?? snapshot()
                })
            );
        }
    );
    parentPort!.postMessage({ ready: true, state: snapshot() });
}
void main().catch((error: unknown) => {
    parentPort!.postMessage({ error: String(error) });
    process.exit(1);
});
