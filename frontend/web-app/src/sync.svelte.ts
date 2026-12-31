import { tick } from "svelte";
import { syncFailureMessage } from "sync-client/presentation";
import { SvelteSet } from "svelte/reactivity";
import {
    SyncClient,
    SyncAttemptStatus,
    DocumentSyncStatus,
    Logger,
    LogLevel,
    type RemoteClientCursors
} from "sync-client";
import { serverURL } from "./endpoint";
import { message } from "./forms.svelte";
import type { Change, Vault } from "./storage";
import type { Workspace } from "./workspace.svelte";

export class VaultSync {
    public client = $state.raw<SyncClient>();
    public remoteCursors = $state.raw<RemoteClientCursors[]>([]);

    public online = $state(navigator.onLine);
    public unavailable = $state("");
    public bound = $state(false);
    public enabled = $state(false);
    public attempt = $state(SyncAttemptStatus.IDLE);
    public lastError = $state("");

    public file = $derived.by(() => {
        const { current, currentFile: entry } = this.workspace;

        if (!this.client || !entry || !current) {
            return;
        }

        // The client publishes metadata at the end of each sync attempt.
        const queued = this.changedPaths.has(entry.path);
        const status = this.client.getDocumentSyncingStatus(entry.path);

        return {
            attempt: this.attempt,
            queued,
            status,
            synced:
                !queued &&
                !current.dirty &&
                current.snapshot.entry.revision === entry.revision &&
                current.snapshot.entry.path === entry.path &&
                status === DocumentSyncStatus.UP_TO_DATE,
            document: this.client.getSyncedDocument(entry.path, entry.id)
        };
    });

    private readonly changedPaths = new SvelteSet<string>();
    private timer: ReturnType<typeof setTimeout> | undefined;
    private stopped = false;

    public constructor(
        private readonly workspace: Workspace,
        private readonly report: (error: unknown) => void
    ) {}

    public get label(): string {
        if (this.unavailable) {
            return "Sync unavailable";
        }

        if (!this.online) {
            return "Offline";
        }

        if (!this.enabled) {
            return "Local only";
        }

        if (
            this.attempt === SyncAttemptStatus.FAILED ||
            (this.workspace.current?.problem ?? "")
        ) {
            return "Sync needs attention";
        }

        if (this.attempt === SyncAttemptStatus.SYNCING) {
            return "Syncing…";
        }

        if (this.file?.status === DocumentSyncStatus.AWAITING_CONFIRMATION) {
            return "Awaiting server confirmation";
        }

        return (this.workspace.current?.dirty ?? false) ||
            this.changedPaths.size
            ? "Sync pending"
            : "Up to date";
    }

    public get savedLabel(): string {
        const local = "Saved on this device";

        if (!this.enabled || !this.file) {
            return local;
        }

        if (this.file.status === DocumentSyncStatus.EXCLUDED) {
            return local + " · Excluded from sync";
        }

        if (this.file.status === DocumentSyncStatus.AWAITING_CONFIRMATION) {
            return local + " · Awaiting server confirmation";
        }

        if (this.file.synced) {
            return local + " and synced to the server";
        }

        if (!this.online) {
            return local + " · Offline";
        }

        if (this.file.attempt === SyncAttemptStatus.FAILED) {
            return local + " · Sync needs attention";
        }

        return local + " · Sync pending";
    }

    public async start(db: Vault): Promise<void> {
        try {
            const client = await SyncClient.create({
                fs: db,
                persistence: db.persistence,
                logger: new Logger(0, LogLevel.ERROR),
                historyLimit: 50
            });

            if (client.settings.isSyncEnabled) {
                try {
                    serverURL(client.settings.remoteUri);
                } catch (error) {
                    await client.setSettings({ isSyncEnabled: false });
                    this.report(error);
                }
            }

            if (this.stopped) {
                await client.destroy();
                return;
            }

            const status = (): void => {
                this.bound = client.isVaultBound;
                this.enabled = client.settings.isSyncEnabled;
                this.attempt = client.syncAttemptStatus;
                const failure = client.lastFailure;
                this.lastError = failure ? syncFailureMessage(failure) : "";
            };

            client.onSettingsChanged.add(status);
            client.onSyncAttemptStatusChanged.add(status);

            client.onRemoteCursorsUpdated.add((cursors) => {
                this.remoteCursors = cursors;
            });

            this.client = client;
            status();

            void client.start().catch((error: unknown) => {
                status();
                this.lastError ||= message(error);
            });
        } catch (error) {
            this.unavailable =
                "Local files are available. Sync could not open its metadata: " +
                message(error);
        }
    }

    public queue(changes: Change[]): void {
        if (!changes.length || !this.client || this.stopped) {
            return;
        }

        for (const { path, oldPath } of changes) {
            this.changedPaths.add(path);

            if (oldPath !== undefined) {
                this.changedPaths.add(oldPath);
            }
        }

        this.timer ??= setTimeout(() => {
            this.timer = undefined;

            this.client?.syncLocallyUpdatedFiles(this.changedPaths);
            this.changedPaths.clear();
        }, 350);
    }

    public reconnect = (): void => {
        this.online = navigator.onLine;

        if (this.online) {
            this.client?.requestSync();
        }
    };

    public async destroy(): Promise<void> {
        this.stopped = true;
        clearTimeout(this.timer);

        // Let cursor and status subscriptions detach while the client is live.
        const { client } = this;
        this.client = undefined;
        await tick();
        await client?.destroy();
    }
}
