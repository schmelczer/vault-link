import { parentPort, workerData } from "node:worker_threads";
import assert from "node:assert/strict";
import { NativeDisk } from "../../test-support/native-disk";
import { SyncClient } from "sync-client";
import {
    MemoryDisk,
    MemoryPersistence,
    type DiskImage,
    type StoredClient
} from "../../test-support/storage";
import {
    classifyRequest,
    type RequestRecord,
    type RequestKind
} from "../../test-support/network";

export interface CrashWorkerInput {
    disk: DiskImage;
    stored: StoredClient;
    filesystem?: "memory" | "node";
    nativeRoot?: string;
    loadFailures?: number;
    stopAt?: RequestKind;
    stopAtIdle?: boolean;
    editAfterSync?: { path: string; content: string };
    stopAtBoundary?: {
        type: "persistence" | "filesystem";
        label: string;
        afterAccepted?: RequestKind;
    };
}
const input = workerData as CrashWorkerInput;
const disk =
    input.filesystem === "node"
        ? new NativeDisk(input.nativeRoot)
        : new MemoryDisk();
disk.restore(input.disk);
const persistence = new MemoryPersistence(input.stored);
const requests: RequestRecord[] = [];
let editedBase: { documentId: string; vaultUpdateId: number } | undefined;
let acceptedKind: RequestKind | undefined;
let boundary: string | undefined;
let loadFailures = input.loadFailures ?? 0;
assert(
    Number.isInteger(loadFailures) && loadFailures >= 0,
    "Invalid recovery load failure count"
);
const snapshot = () => ({
    disk: disk.image(),
    stored: persistence.snapshot(),
    requests,
    editedBase,
    boundary,
    loadFailures: (input.loadFailures ?? 0) - loadFailures
});

for (const [type, target] of [
    ["filesystem", disk],
    ["persistence", persistence]
] as const) {
    target.boundary = async (label) => {
        if (
            type === "persistence" &&
            label === "before:load" &&
            loadFailures > 0
        ) {
            loadFailures--;
            throw new Error("Injected recovery load failure");
        }
        const stop = input.stopAtBoundary;
        if (
            stop?.type === type &&
            stop.label === label &&
            (stop.afterAccepted === undefined ||
                acceptedKind === stop.afterAccepted)
        ) {
            boundary = label;
            parentPort!.postMessage({ type: "checkpoint", ...snapshot() });
            await new Promise<never>(() => {});
        }
    };
}
if (disk instanceof NativeDisk)
    disk.nativeBoundary = (label) => {
        if (
            input.stopAtBoundary?.type !== "filesystem" ||
            input.stopAtBoundary.label !== label
        )
            return;
        boundary = label;
        parentPort!.postMessage({ type: "checkpoint", ...snapshot() });
        // Keep the native synchronous operation suspended until the parent kills
        // this runtime. No finally block can complete the write or source unlink.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };

async function main() {
    const create = () =>
        SyncClient.create({
            fs: disk.session(),
            persistence,
            fetch: async (url, init) => {
                const record = classifyRequest(url, init);
                if (record) requests.push(record);
                const response = await fetch(url, init);
                if (record && response.ok) {
                    const receipt = (await response.clone().json()) as {
                        type: string;
                    };
                    record.responseType = receipt.type;
                    if (receipt.type === "Accepted") acceptedKind = record.kind;
                    if (
                        receipt.type === "Accepted" &&
                        input.stopAt === record.kind
                    ) {
                        parentPort!.postMessage({
                            type: "checkpoint",
                            ...snapshot()
                        });
                        // Parent terminates this worker. No destroy(), no state flush,
                        // no finally block, and no old runtime survives the restart.
                        await new Promise<never>(() => {});
                    }
                }
                return response;
            }
        });
    let client: SyncClient;
    for (;;) {
        try {
            client = await create();
            break;
        } catch (error) {
            if (String(error) !== "Error: Injected recovery load failure")
                throw error;
        }
    }
    assert.equal(
        client.settings.syncIntervalMs,
        0,
        "Crash recovery must preserve the disabled polling setting"
    );
    await client.start();
    await client.waitUntilFinished();
    if (input.stopAtIdle) {
        parentPort!.postMessage({ type: "checkpoint", ...snapshot() });
        await new Promise<never>(() => {});
    }
    if (input.editAfterSync) {
        const state = persistence.snapshot().database!;
        const documentId = Object.keys(state.actualFileManifest!).find(
            (id) => state.actualFileManifest![id] === input.editAfterSync!.path
        );
        assert(documentId, "Edit must target an established document");
        editedBase = {
            documentId,
            vaultUpdateId: state.documents![documentId].base!.vaultUpdateId!
        };
        await disk.userWrite(
            input.editAfterSync.path,
            new TextEncoder().encode(input.editAfterSync.content)
        );
        await client.syncLocallyUpdatedFile({
            relativePath: input.editAfterSync.path
        });
        await client.waitUntilFinished();
    }
    await client.destroy();
    parentPort!.postMessage({ type: "finished", ...snapshot() });
    parentPort!.close();
}
main().catch((error: unknown) => {
    parentPort!.postMessage({ type: "error", error: String(error) });
    process.exit(1);
});
