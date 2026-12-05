import { Worker } from "node:worker_threads";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import assert from "node:assert/strict";
import type { CrashWorkerInput } from "./crash-worker";
import type { DiskImage, StoredClient } from "../../test-support/storage";
import type { RequestRecord } from "../../test-support/network";
import { withTimeout } from "./utils/with-timeout";

export interface WorkerSnapshot {
    type: "checkpoint" | "finished";
    disk: DiskImage;
    stored: StoredClient;
    requests: RequestRecord[];
    boundary?: string;
    loadFailures: number;
}

// Termination discards the entire runtime, including pending callbacks.
export async function terminateAtCheckpoint(
    input: CrashWorkerInput
): Promise<WorkerSnapshot> {
    const nativeRoot =
        input.filesystem === "node"
            ? fs.mkdtempSync(path.join(os.tmpdir(), "vault-link-worker-"))
            : undefined;
    const worker = new Worker(
        path.resolve(
            __dirname,
            "../../../frontend/deterministic-tests/dist/crash-worker.js"
        ),
        { workerData: { ...input, nativeRoot } }
    );
    try {
        return await withTimeout(
            new Promise<WorkerSnapshot>((resolve, reject) => {
                worker.once("error", reject);
                worker.once("exit", (code) =>
                    reject(
                        new Error(
                            `Worker exited before crash checkpoint: ${code}`
                        )
                    )
                );
                worker.once(
                    "message",
                    (message: WorkerSnapshot & { error?: string }) => {
                        if (message.type !== "checkpoint")
                            reject(
                                new Error(
                                    message.error ??
                                        "Crash checkpoint never reached"
                                )
                            );
                        else {
                            try {
                                assert.equal(
                                    message.loadFailures,
                                    input.loadFailures ?? 0,
                                    "Recovery load faults were not all exercised"
                                );
                                resolve(message);
                            } catch (error) {
                                reject(error);
                            }
                        }
                    }
                );
            }),
            15_000,
            "Crash checkpoint never reached"
        );
    } finally {
        await worker.terminate();
        if (nativeRoot) fs.rmSync(nativeRoot, { recursive: true, force: true });
    }
}
