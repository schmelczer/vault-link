import type { RelativePath } from "../domain";
import { MAX_HISTORY_ENTRY_COUNT, HISTORY_MERGE_INTERVAL_MS } from "../consts";
import type { SyncFailure } from "../errors/errors";
import type { UserId } from "../services/types/UserId";
import type { Logger } from "./logger";
import {
    EventListeners,
    type EventSource
} from "../utils/data-structures/event-listeners";

export enum SyncType {
    CREATE = "CREATE",
    UPDATE = "UPDATE",
    DELETE = "DELETE",
    MOVE = "MOVE",
    SKIPPED = "SKIPPED"
}

export enum SyncStatus {
    SUCCESS = "SUCCESS",
    ERROR = "ERROR"
}

export type SyncDetails =
    | { type: SyncType.CREATE; relativePath: RelativePath }
    | { type: SyncType.UPDATE; relativePath: RelativePath }
    | {
          type: SyncType.MOVE;
          relativePath: RelativePath;
          movedFrom: RelativePath;
      }
    | { type: SyncType.DELETE; relativePath: RelativePath }
    | { type: SyncType.SKIPPED; relativePath: RelativePath };

type HistoryEvent = {
    details: Readonly<SyncDetails>;
    author?: UserId;
} & (
    | { status: SyncStatus.SUCCESS; origin: "local" | "remote" }
    | { status: SyncStatus.ERROR; error: SyncFailure }
);

export type HistoryEntry = Readonly<HistoryEvent & { timestamp: Date }>;

export interface HistoryStats {
    success: number;
    error: number;
}

type HistoryUpdate = [
    status: Readonly<HistoryStats>,
    added: HistoryEntry | undefined,
    removed: HistoryEntry | undefined
];

export interface SyncHistoryView {
    readonly onHistoryUpdated: EventSource<HistoryUpdate>;
    readonly entries: readonly HistoryEntry[];
    readonly stats: Readonly<HistoryStats>;
}

export class SyncHistory {
    private readonly updated = new EventListeners<HistoryUpdate>();
    private readonly _entries: HistoryEntry[] = [];
    private readonly totals: HistoryStats = { success: 0, error: 0 };

    public constructor(
        private readonly logger: Logger,
        private readonly limit = MAX_HISTORY_ENTRY_COUNT
    ) {}

    public get onHistoryUpdated(): EventSource<HistoryUpdate> {
        return this.updated.source;
    }

    public get stats(): Readonly<HistoryStats> {
        return { ...this.totals };
    }

    public get entries(): readonly HistoryEntry[] {
        return this._entries.slice();
    }

    public addHistoryEntry(entry: HistoryEvent & { timestamp?: Date }): void {
        const { timestamp = new Date(), details, status } = entry;
        const { relativePath, type } = details;
        let removed: HistoryEntry | undefined = undefined;

        if (type === SyncType.UPDATE) {
            // Consecutive edits always share a row. Interleaved edits only
            // share one inside the merge interval.
            const cutoff = timestamp.getTime() - HISTORY_MERGE_INTERVAL_MS;
            const existingIndex = this._entries.findIndex(
                (item, index) =>
                    item.details.type === SyncType.UPDATE &&
                    item.details.relativePath === relativePath &&
                    (index === 0 || item.timestamp.getTime() > cutoff)
            );

            if (existingIndex !== -1) {
                [removed] = this._entries.splice(existingIndex, 1);
            }
        }

        if (this.limit > 0) {
            // A Date is mutable even when its enclosing entry is frozen.
            const time = timestamp.getTime();
            this._entries.unshift(
                Object.freeze({
                    ...entry,
                    details: Object.freeze({ ...details }),
                    ...(entry.status === SyncStatus.ERROR && {
                        error: Object.freeze({ ...entry.error })
                    }),

                    get timestamp(): Date {
                        return new Date(time);
                    }
                })
            );

            if (this._entries.length > this.limit) {
                removed = this._entries.pop();
            }
        }

        const label = `${relativePath} (${type.toLowerCase()})`;

        if (status === SyncStatus.SUCCESS) {
            this.totals.success++;
            this.logger.info(`History entry: ${entry.origin} ${label}`);
        } else {
            this.totals.error++;
            this.logger.error(
                entry.error.action === "awaitUpload"
                    ? `Holding deletion of “${relativePath}” until the possible replacement “${entry.error.upload}” can sync.`
                    : `Cannot sync file: ${label} - ${entry.error.kind} (${entry.error.action})`
            );
        }

        this.updated.trigger(this.stats, this._entries[0], removed);
    }
}

export function historyView(history: SyncHistory): SyncHistoryView {
    return Object.freeze({
        onHistoryUpdated: history.onHistoryUpdated,

        get stats() {
            return history.stats;
        },

        get entries() {
            return history.entries;
        }
    });
}

export function describeWrite(
    from: RelativePath | undefined,
    relativePath: RelativePath
): SyncDetails {
    if (from === undefined) {
        return { type: SyncType.CREATE, relativePath };
    }

    return from === relativePath
        ? { type: SyncType.UPDATE, relativePath }
        : { type: SyncType.MOVE, relativePath, movedFrom: from };
}
