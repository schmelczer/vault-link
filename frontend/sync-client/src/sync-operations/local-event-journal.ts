import { v4 as uuid } from "uuid";
import type {
    DocumentId,
    FileState,
    RelativePath,
    StoredDatabase
} from "../persistence/database";
import { LocalChangesDuringReconciliation } from "../errors/errors";
import {
    LocalEventType,
    getPendingLocalEvents,
    applyLocalEvent,
    bindLocalEvent,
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
        private readonly readWorkingIdentityState: () => Promise<
            FileState & Pick<StoredDatabase, "lastSeenUpdateId">
        >,
        private readonly onEvent: () => void,
        private readonly storage: LocalEventStorage,
        private readonly createId: () => DocumentId = uuid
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
    public async readBatchAfter(
        state: Pick<FileState, "lastAppliedLocalChangeId">
    ): Promise<{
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
        const recorded = structuredClone(event);
        this.currentRevision++;
        if (event.type === LocalEventType.Move) {
            this.pendingPaths.add(event.oldPath);
            this.pendingPaths.add(event.relativePath);
        } else {
            this.pendingPaths.add(event.path);
        }

        const previous = [...this.entries];
        this.entries.push(recorded);
        const saving = this.notificationSaving.then(async () => {
            await this.captureLocalEventIdentities(recorded, previous);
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

        let projection: FileState = state;
        for (const pending of getPendingLocalEvents(state, previous)) {
            const bound = bindLocalEvent(projection, pending, this.createId);
            Object.assign(pending, bound);
            projection = applyLocalEvent(projection, bound, () => false);
        }

        Object.assign(event, bindLocalEvent(projection, event, this.createId));
    }
}
