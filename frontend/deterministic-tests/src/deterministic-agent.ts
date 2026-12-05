import {
    SyncClient,
    utils,
    LogLevel,
    type HistoryEntry,
    type SyncSettings
} from "sync-client";
import { MemoryDisk, MemoryPersistence } from "../../test-support/storage";
import { NetworkFaults, type RequestKind } from "../../test-support/network";
import { assert } from "./utils/assert";
import { sleep } from "./utils/sleep";
import { withTimeout } from "./utils/with-timeout";
import { WAIT_TIMEOUT_MS, WEBSOCKET_CONNECT_TIMEOUT_MS } from "./consts";
import { ManagedWebSocketFactory } from "./managed-websocket";
import { terminateAtCheckpoint } from "./worker-control";
import type { CrashWorkerInput } from "./crash-worker";
import { NativeDisk } from "../../test-support/native-disk";
import type { FilesystemEditorAction } from "./test-definition";

// User actions live here; the engine only receives disk.session().
export class DeterministicAgent {
    public readonly disk: MemoryDisk;
    public readonly persistence: MemoryPersistence;
    public readonly network = new NetworkFaults();
    private client?: SyncClient;
    private readonly errors: Error[] = [];
    private readonly pending = new Set<Promise<void>>();
    private readonly pendingNotifications = new Set<Promise<void>>();
    private wsFactory = new ManagedWebSocketFactory();
    private crashed = false;
    private interruptedRequest?: import("../../test-support/network").RequestRecord;
    private saveFailure?: {
        fired: boolean;
        reached: Promise<void>;
        resolve: () => void;
        message: string;
    };
    private nextWriteRename?: { oldPath: string; newPath: string };
    private filesystemEdit?: {
        label: string;
        action: FilesystemEditorAction;
        fired: boolean;
        reached: ReturnType<typeof Promise.withResolvers<void>>;
    };
    private delayedNotifications = false;
    private disposed = false;
    private readonly notifications: (() => Promise<void>)[] = [];

    public constructor(
        public readonly clientId: number,
        settings: Partial<SyncSettings>,
        private readonly logger: (msg: string) => void,
        private readonly filesystem: "memory" | "node" = "memory",
        nativeRoot?: string
    ) {
        this.disk =
            filesystem === "node"
                ? new NativeDisk(nativeRoot)
                : new MemoryDisk();
        this.persistence = new MemoryPersistence({
            settings: {
                networkRetryIntervalMs: 25,
                webSocketRetryIntervalMs: 50,
                requestTimeoutMs: 5_000,
                ...settings,
                // Scripted and seeded scenarios must exercise notification delivery.
                syncIntervalMs: 0
            }
        });
        this.disk.boundary = async (label) => {
            const edit = this.filesystemEdit;
            if (edit && !edit.fired && edit.label === label) {
                edit.fired = true;
                if (edit.action.type === "rename")
                    await this.rename(edit.action.oldPath, edit.action.newPath);
                else if (edit.action.type === "delete")
                    await this.delete(edit.action.path);
                else
                    await this.write(
                        edit.action.path,
                        typeof edit.action.content === "string"
                            ? new TextEncoder().encode(edit.action.content)
                            : new Uint8Array(edit.action.content)
                    );
                this.network.schedule.push({
                    type: "filesystem-editor",
                    detail: { label, action: edit.action }
                });
                edit.reached.resolve();
            }
            const rename = this.nextWriteRename;
            // Inject after the content write, before the metadata save.
            if (rename && label === `durable:write:${rename.oldPath}`) {
                this.nextWriteRename = undefined;
                await this.rename(rename.oldPath, rename.newPath);
            }
        };
    }

    public async init(
        fetchImplementation: typeof globalThis.fetch = fetch
    ): Promise<void> {
        this.client = await SyncClient.create({
            fs: this.disk.session(),
            persistence: this.persistence,
            fetch: this.network.wrap(fetchImplementation),
            webSocket: this.wsFactory.constructorFn
        });
        assert(
            this.client.settings.syncIntervalMs === 0,
            "Correctness scenarios must run with periodic polling disabled"
        );
        this.client.logger.onLogEmitted.add((line) => {
            this.logger(
                `[Client ${this.clientId}] ${line.level}: ${line.message}`
            );
            if (this.disposed && line.level === LogLevel.ERROR)
                throw new Error(
                    `Client ${this.clientId} error after cleanup: ${line.message}`
                );
            if (
                line.level === LogLevel.ERROR &&
                !this.isRetryableFailure(line.message)
            )
                this.errors.push(new Error(line.message));
        });
        await this.client.start();
        assert(
            (await this.client.checkConnection()).isSuccessful,
            `Client ${this.clientId} connection check failed`
        );
    }

    public database() {
        return this.persistence.snapshot().database;
    }
    public files(): Map<string, Uint8Array> {
        return this.disk.userFiles();
    }
    public async listFilesRecursively(): Promise<string[]> {
        return [...this.files().keys()].sort();
    }
    public async getFileContent(path: string): Promise<string> {
        const bytes = this.files().get(path);
        assert(bytes !== undefined, `Missing file: ${path}`);
        return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    }
    public async read(path: string): Promise<Uint8Array> {
        const snapshot = await this.disk.read(path);
        assert(snapshot !== undefined, `Missing file: ${path}`);
        return snapshot.content;
    }
    public async write(path: string, content: Uint8Array): Promise<void> {
        const created = !(await this.disk.exists(path));
        await this.disk.userWrite(path, content);
        this.notify(() =>
            created
                ? this.client!.syncLocallyCreatedFile(path)
                : this.client!.syncLocallyUpdatedFile({ relativePath: path })
        );
    }
    public async atomicSave(
        path: string,
        temporary: string,
        content: Uint8Array
    ): Promise<void> {
        assert(
            !(await this.disk.exists(temporary)),
            "Editor temporary path is occupied"
        );
        await this.disk.userWrite(temporary, content);
        this.notify(() =>
            this.client!.syncLocallyUpdatedFile({ relativePath: temporary })
        );
        await this.disk.userRename(temporary, path);
        // Raw watcher events wake a scan; a replacement is not a notified
        // identity-preserving rename of the editor's temporary file.
        this.notify(() =>
            this.client!.syncLocallyUpdatedFile({ relativePath: path })
        );
        this.notify(() =>
            this.client!.syncLocallyUpdatedFile({ relativePath: temporary })
        );
    }
    public async rename(oldPath: string, relativePath: string): Promise<void> {
        await this.disk.userRename(oldPath, relativePath);
        this.notify(() =>
            this.client!.syncLocallyUpdatedFile({ oldPath, relativePath })
        );
    }
    public async delete(path: string): Promise<void> {
        await this.disk.userDelete(path);
        this.notify(() => this.client!.syncLocallyDeletedFile(path));
    }
    public delayNotifications(): void {
        this.delayedNotifications = true;
    }
    public flushNotifications(): void {
        this.delayedNotifications = false;
        for (const notify of this.notifications.splice(0))
            this.enqueue(notify, true);
    }
    private notify(operation: () => Promise<void>): void {
        if (this.crashed) return;
        // Offline means transport disabled, not that editor identity events vanish.
        if (this.delayedNotifications) this.notifications.push(operation);
        else this.enqueue(operation, true);
    }
    private enqueue(
        operation: () => Promise<void>,
        notification = false
    ): void {
        const promise = operation().catch((error: unknown) => {
            if (!this.isRetryableFailure(String(error)))
                this.errors.push(
                    error instanceof Error ? error : new Error(String(error))
                );
        });
        this.pending.add(promise);
        if (notification) this.pendingNotifications.add(promise);
        void promise.then(() => {
            this.pending.delete(promise);
            this.pendingNotifications.delete(promise);
        });
    }
    public async drainNotifications(): Promise<void> {
        assert(
            !this.delayedNotifications,
            "Flush delayed notifications before draining"
        );
        while (this.pendingNotifications.size)
            await utils.awaitAll([...this.pendingNotifications]);
    }
    public async drain(): Promise<void> {
        while (this.pending.size) await Promise.all([...this.pending]);
    }
    private isRetryableFailure(message: string): boolean {
        // A coherent scan rejecting an editor race is a required adapter
        // behavior. It must subsequently converge; never blanket-ignore errors.
        return (
            (this.saveFailure?.fired === true &&
                message.includes(this.saveFailure.message)) ||
            this.network.isExpectedFailure(message) ||
            /^(Sync paused for retry: )?(?:Error|AssertionError \[ERR_ASSERTION\]): File changed during (?:scan: .+|read)$/.test(
                message
            )
        );
    }
    public assertHealthy(): void {
        if (this.errors.length) {
            const errors = this.errors.splice(0);
            throw new AggregateError(
                errors,
                `Client ${this.clientId}: ${errors.map(String).join("; ")}`
            );
        }
    }

    public assertKillable(): void {
        this.assertHealthy();
        assert(
            !this.crashed && this.client !== undefined,
            "Cannot reset a crashed client"
        );
        assert(
            !this.delayedNotifications,
            "Flush notifications before runtime replacement"
        );
        assert(
            !this.saveFailure || this.saveFailure.fired,
            "Save fault never fired"
        );
        assert(!this.nextWriteRename, "Install/rename hook never fired");
        assert(
            !this.filesystemEdit || this.filesystemEdit.fired,
            "Filesystem edit never fired"
        );
        this.network.assertKillable();
    }
    public async waitForSync(): Promise<void> {
        assert(
            this.client!.settings.syncIntervalMs === 0,
            "Periodic polling was enabled during a correctness scenario"
        );
        await withTimeout(
            (async () => {
                await this.drain();
                const deadline = Date.now() + WAIT_TIMEOUT_MS;
                for (;;) {
                    try {
                        await this.client!.waitUntilFinished();
                        break;
                    } catch (error) {
                        if (
                            !this.isRetryableFailure(String(error)) ||
                            Date.now() >= deadline
                        )
                            throw error;
                        await sleep(30);
                    }
                }
                this.assertHealthy();
            })(),
            WAIT_TIMEOUT_MS,
            `Client ${this.clientId} sync timeout`
        );
    }
    public async disableSync(): Promise<void> {
        await this.drain();
        await this.client!.setSetting("isSyncEnabled", false);
        this.assertHealthy();
    }
    public async enableSync(wait = true): Promise<void> {
        // setSetting waits for a sync attempt in v4. Track it, but don't block
        // the script from resuming a paused server or releasing a checkpoint.
        this.enqueue(() => this.client!.setSetting("isSyncEnabled", true));
        const deadline = Date.now() + WEBSOCKET_CONNECT_TIMEOUT_MS;
        while (
            !this.persistence.snapshot().settings?.isSyncEnabled &&
            Date.now() < deadline
        )
            await sleep(1);
        assert(
            !!this.persistence.snapshot().settings?.isSyncEnabled,
            "Enable did not persist"
        );
        if (wait) await this.waitForSync();
    }
    public async reset(): Promise<void> {
        await this.drain();
        await this.client!.reset();
    }
    public async hardReset(): Promise<void> {
        assert(
            !this.crashed && this.client !== undefined,
            "Cannot reset a crashed client"
        );
        await this.drain();
        assert(
            !this.delayedNotifications,
            "Flush notifications before runtime replacement"
        );
        await this.client.destroy();
        await this.wsFactory.finish();
        const snapshot = await terminateAtCheckpoint({
            disk: this.disk.image(),
            stored: this.persistence.snapshot(),
            filesystem: this.filesystem,
            stopAtBoundary: { type: "persistence", label: "before:load" }
        });
        this.disk.restore(snapshot.disk);
        this.disk.crash();
        await this.persistence.save(snapshot.stored);
        this.network.requests.push(...snapshot.requests);
        this.network.schedule.push({
            type: "runtime-reset",
            detail: { mode: "hard", boundary: snapshot.boundary }
        });
        this.wsFactory = new ManagedWebSocketFactory();
        await this.init();
        await this.waitForSync();
    }
    public async setSettings(settings: Partial<SyncSettings>): Promise<void> {
        await this.client!.setSettings(settings);
    }
    public failSave(point: "before" | "durable"): void {
        assert(
            !this.saveFailure || this.saveFailure.fired,
            "Save fault never fired"
        );
        const reached = Promise.withResolvers<void>();
        const fault = {
            fired: false,
            reached: reached.promise,
            resolve: () => reached.resolve(),
            message: `Injected ${point} persistence failure`
        };
        this.saveFailure = fault;
        this.persistence.boundary = (label) => {
            if (label !== `${point}:save` || fault.fired) return;
            fault.fired = true;
            this.persistence.boundary = () => {};
            this.network.schedule.push({ type: "save-failure", detail: point });
            fault.resolve();
            throw new Error(fault.message);
        };
    }
    public async waitForSaveFailure(): Promise<void> {
        assert(this.saveFailure !== undefined, "Save fault not armed");
        await withTimeout(
            this.saveFailure!.reached,
            WAIT_TIMEOUT_MS,
            "Save fault never fired"
        );
    }
    public async crashDuringSync(
        at: Pick<CrashWorkerInput, "stopAt" | "stopAtBoundary">,
        powerLoss = false
    ): Promise<void> {
        assert(
            !this.crashed && this.client !== undefined,
            "Client already crashed"
        );
        await this.drain();
        assert(
            !this.client.settings.isSyncEnabled,
            "Prepare crash work with transport disabled"
        );
        this.network.assertConsumed();
        await this.client.destroy();
        await this.wsFactory.finish();
        const stored = this.persistence.snapshot();
        stored.settings = { ...stored.settings, isSyncEnabled: true };
        const snapshot = await terminateAtCheckpoint({
            disk: this.disk.image(),
            stored,
            filesystem: this.filesystem,
            ...at
        });
        this.disk.restore(snapshot.disk);
        this.disk.crash(powerLoss);
        await this.persistence.save(snapshot.stored);
        this.network.requests.push(...snapshot.requests);
        this.network.schedule.push({
            type: "crash",
            detail: { at, powerLoss, boundary: snapshot.boundary }
        });
        this.interruptedRequest = snapshot.stored.database?.pending
            ? snapshot.requests.at(-1)
            : undefined;
        this.client = undefined;
        this.crashed = true;
    }
    public async restartAfterCrash(): Promise<void> {
        assert(this.crashed, "Restart requires a crashed client");
        this.wsFactory = new ManagedWebSocketFactory();
        this.crashed = false;
        await this.init();
        await this.waitForSync();
        if (this.interruptedRequest) {
            const request = this.interruptedRequest;
            const retries = this.network.requests.filter(
                (r) => r.body.requestId === request.body.requestId
            );
            assert(retries.length >= 2, "Crashed CAS was never retried");
            for (const retry of retries)
                assert(
                    JSON.stringify(retry.body) ===
                        JSON.stringify(request.body) &&
                        retry.url === request.url,
                    "Crash retry changed request identity, payload or target"
                );
        }
        this.interruptedRequest = undefined;
    }
    public async crashRecovery(
        at: Pick<CrashWorkerInput, "stopAt" | "stopAtBoundary">,
        loadFailures = 0
    ): Promise<void> {
        assert(this.crashed, "Recovery crash needs a terminated client");
        const snapshot = await terminateAtCheckpoint({
            disk: this.disk.image(),
            stored: this.persistence.snapshot(),
            filesystem: this.filesystem,
            loadFailures,
            ...at
        });
        this.disk.restore(snapshot.disk);
        this.disk.crash();
        await this.persistence.save(snapshot.stored);
        this.network.requests.push(...snapshot.requests);
        this.network.schedule.push({
            type: "recovery-crash",
            detail: {
                at,
                loadFailures: snapshot.loadFailures,
                boundary: snapshot.boundary
            }
        });
    }
    public pauseWebSocket(): void {
        this.wsFactory.pause();
    }
    public pauseObservation(): void {
        this.pauseWebSocket();
        this.network.pauseObservation();
    }
    public resumeObservation(): void {
        this.network.resumeObservation();
        this.resumeWebSocket();
    }
    public async waitForObservation(): Promise<void> {
        await withTimeout(
            this.network.waitForObservation(),
            WAIT_TIMEOUT_MS,
            "HTTP observation checkpoint never reached"
        );
    }
    public resumeWebSocket(): void {
        this.wsFactory.resume();
    }
    public dropNextCreateResponse(): void {
        this.network.arm("create");
    }
    public dropNextResponse(
        kind: RequestKind,
        point: "before" | "after" = "after",
        count = 1
    ): void {
        this.network.arm(kind, point, count);
    }
    public async waitForDroppedCreateResponse(): Promise<void> {
        await withTimeout(
            this.network.wait(),
            WAIT_TIMEOUT_MS,
            "Armed response drop never fired"
        );
    }
    public renameNextWrite(oldPath: string, newPath: string): void {
        assert(
            !this.nextWriteRename,
            "Previous install/rename hook never fired"
        );
        this.nextWriteRename = { oldPath, newPath };
    }
    public editAtFilesystemBoundary(
        label: string,
        action: FilesystemEditorAction
    ): void {
        assert(
            !this.filesystemEdit || this.filesystemEdit.fired,
            "Previous filesystem edit never fired"
        );
        this.filesystemEdit = {
            label,
            action,
            fired: false,
            reached: Promise.withResolvers<void>()
        };
    }
    public async waitForFilesystemEdit(): Promise<void> {
        assert(this.filesystemEdit !== undefined, "No filesystem edit armed");
        await withTimeout(
            this.filesystemEdit.reached.promise,
            WAIT_TIMEOUT_MS,
            "Filesystem edit boundary never reached"
        );
    }
    public async waitForHistoryEntry(
        matches: (entry: HistoryEntry) => boolean,
        onMatch?: (entry: HistoryEntry) => void
    ): Promise<void> {
        let unsubscribe = () => {};
        try {
            await withTimeout(
                new Promise<void>((resolve) => {
                    const check = () => {
                        const entry = this.client!.historyEntries.find(matches);
                        if (entry) {
                            onMatch?.(entry);
                            resolve();
                        }
                    };
                    unsubscribe = this.client!.onSyncHistoryUpdated.add(check);
                    check();
                }),
                WAIT_TIMEOUT_MS,
                "History checkpoint not reached"
            );
        } finally {
            unsubscribe();
        }
    }
    public async cleanup(): Promise<void> {
        assert(!this.crashed, "Crashed client was never restarted");
        assert(
            !this.saveFailure || this.saveFailure.fired,
            "Save fault never fired"
        );
        if (!this.client) {
            if (this.disk instanceof NativeDisk) this.disk.dispose();
            return;
        }
        const errors: unknown[] = [];
        try {
            this.network.assertCheckpointsConsumed();
        } catch (error) {
            errors.push(error);
        }
        this.resumeObservation();
        this.network.releaseRequests();
        this.flushNotifications();
        try {
            await this.waitForSync();
        } catch (error) {
            errors.push(error);
        }
        try {
            this.network.assertConsumed();
            assert(!this.nextWriteRename, "Install/rename hook never fired");
            assert(
                !this.filesystemEdit || this.filesystemEdit.fired,
                "Filesystem edit never fired"
            );
        } catch (error) {
            errors.push(error);
        }
        try {
            await withTimeout(
                this.client.destroy(),
                WAIT_TIMEOUT_MS,
                "Destroy timed out"
            );
            await withTimeout(
                this.wsFactory.finish(),
                WAIT_TIMEOUT_MS,
                "WebSocket callbacks did not finish during cleanup"
            );
        } catch (error) {
            errors.push(error);
        }
        this.client = undefined;
        if (this.disk instanceof NativeDisk) this.disk.dispose();
        this.disposed = true;
        try {
            this.assertHealthy();
        } catch (error) {
            errors.push(error);
        }
        if (errors.length)
            throw new AggregateError(
                errors,
                `Client ${this.clientId} cleanup failed: ${errors.map(String).join("; ")}`
            );
    }
}
