import type { RelativePath, StoredDatabase } from "../persistence/database";
import { LocalChangesDuringReconciliation } from "../errors/errors";
import {
    LocalEventType,
    getPendingLocalEvents,
    replayLocalEventIntoState,
    type LocalEvent
} from "./local-events";

export interface LocalEventStorage {
    entries: LocalEvent[];
    save: (entries: LocalEvent[]) => Promise<void>;
}

/** Host-reported local identity events, ordered and persisted independently of file plans. */
export class LocalEventJournal {
    public readonly entries: LocalEvent[];
    public readonly pendingPaths = new Set<RelativePath>();
    private currentRevision = 0;
    private notificationSaving: Promise<void> = Promise.resolve();
    private notificationSaveFailed = false;

    public constructor(
        private readonly readWorkingIdentityState: () => Promise<StoredDatabase>,
        private readonly onEvent: () => void,
        private readonly storage: LocalEventStorage
    ) {
        this.entries = storage.entries;
    }

    /** Runtime revision for planning guards; persisted change IDs govern recovery. */
    public get revision(): number {
        return this.currentRevision;
    }

    public assertRevision(expectedLocalEventRevision: number): void {
        if (expectedLocalEventRevision !== this.revision) {
            throw new LocalChangesDuringReconciliation();
        }
    }

    /** Read attributed, persisted events and their revision as one stable batch. */
    public async readBatchAfter(state: StoredDatabase): Promise<{
        events: readonly LocalEvent[];
        revision: number;
    }> {
        const snapshot = await this.readSnapshot();
        return {
            events: getPendingLocalEvents(state, snapshot.events),
            revision: snapshot.revision
        };
    }

    /** Snapshot the complete persisted prefix, including already replayed events. */
    public async readSnapshot(): Promise<{
        events: readonly LocalEvent[];
        revision: number;
    }> {
        for (;;) {
            const revision = await this.flushLatest();
            if (revision === this.revision) {
                return {
                    events: [...this.entries],
                    revision
                };
            }
        }
    }

    public async saveRemainingEvents(): Promise<void> {
        await this.storage.save(structuredClone(this.entries));
    }

    public async record(event: LocalEvent): Promise<void> {
        this.currentRevision++;
        if (event.type === LocalEventType.Move) {
            this.pendingPaths.add(event.oldPath);
            this.pendingPaths.add(event.relativePath);
        } else {
            this.pendingPaths.add(event.path);
        }

        const previous = [...this.entries];
        this.entries.push(event);
        const saving = this.notificationSaving.then(async () => {
            await this.captureLocalEventIdentities(event, previous);
            await this.storage.save(structuredClone(this.entries));
            this.notificationSaveFailed = false;
        });
        this.notificationSaving = saving.catch(() => {
            this.notificationSaveFailed = true;
        });
        try {
            await saving;
        } finally {
            this.onEvent();
        }
    }

    public async flush(): Promise<void> {
        await this.flushLatest();
    }

    /** @deprecated Capture revision explicitly before planning. */
    public checkpoint(): () => void {
        const { revision } = this;
        return () => {
            this.assertRevision(revision);
        };
    }

    /** @deprecated Compatibility for callers outside sync-client. */
    public async saveRemainingChanges(): Promise<void> {
        await this.saveRemainingEvents();
    }

    private async flushLatest(): Promise<number> {
        for (;;) {
            const saving = this.notificationSaving;
            await saving;
            if (saving !== this.notificationSaving) {
                continue;
            }

            if (!this.notificationSaveFailed) {
                return this.revision;
            }

            // Retry attribution against confirmed state before persisting failed events.
            const events = [...this.entries];
            for (const [index, event] of events.entries()) {
                await this.captureLocalEventIdentities(
                    event,
                    events.slice(0, index)
                );
            }

            await this.storage.save(structuredClone(this.entries));
            this.notificationSaveFailed = false;
        }
    }

    private async captureLocalEventIdentities(
        event: LocalEvent,
        previous: readonly LocalEvent[]
    ): Promise<void> {
        const state = await this.readWorkingIdentityState();
        if (state.lastSeenUpdateId === undefined) {
            return;
        }

        for (const pending of getPendingLocalEvents(state, previous)) {
            replayLocalEventIntoState(state, pending, () => false);
        }

        replayLocalEventIntoState(state, event, () => false);
    }
}
