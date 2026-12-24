import { MAX_HISTORY_ENTRY_COUNT, HISTORY_MERGE_INTERVAL_MS } from "../consts";
import type { RelativePath } from "../persistence/state";
import type { UserId } from "../services/types/UserId";
import type { Logger } from "./logger";
import { EventListeners } from "../utils/data-structures/event-listeners";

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

export interface HistoryEntry {
    status: SyncStatus;
    message: string;
    details: SyncDetails;
    author?: UserId;
    timestamp: Date;
}

export interface HistoryStats {
    success: number;
    error: number;
}

export class SyncHistory {
    public readonly onHistoryUpdated = new EventListeners<
        [
            status: HistoryStats,
            added: HistoryEntry | undefined,
            removed: HistoryEntry | undefined
        ]
    >();

    private readonly _entries: HistoryEntry[] = [];
    private readonly totals: HistoryStats = { success: 0, error: 0 };

    public constructor(
        private readonly logger: Logger,
        private readonly limit = MAX_HISTORY_ENTRY_COUNT
    ) { }

    public get stats(): Readonly<HistoryStats> {
        return this.totals;
    }

    public get entries(): readonly HistoryEntry[] {
        return this._entries;
    }

    public addHistoryEntry(
        entry: Omit<HistoryEntry, "timestamp"> & { timestamp?: Date }
    ): void {
        const historyEntry: HistoryEntry = {
            ...entry,
            timestamp: entry.timestamp ?? new Date()
        };

        let removed: HistoryEntry | undefined = undefined;

        if (historyEntry.details.type === SyncType.UPDATE) {
            const existingIndex = this._entries.findIndex(
                (item, index) =>
                    item.details.type === SyncType.UPDATE &&
                    item.details.relativePath ===
                    historyEntry.details.relativePath &&
                    (index === 0 ||
                        item.timestamp.getTime() + HISTORY_MERGE_INTERVAL_MS >
                        historyEntry.timestamp.getTime())
            );

            if (existingIndex !== -1) {
                [removed] = this._entries.splice(existingIndex, 1);
            }
        }

        if (this.limit > 0) {
            this._entries.unshift(historyEntry);

            if (this._entries.length > this.limit) {
                removed = this._entries.pop();
            }
        }

        const label = `${historyEntry.details.relativePath} - ${historyEntry.message} (${historyEntry.details.type.toLocaleLowerCase()})`;

        if (historyEntry.status === SyncStatus.SUCCESS) {
            this.totals.success++;
            this.logger.info(`History entry: ${label}`);
        } else {
            this.totals.error++;
            this.logger.error(`Cannot sync file: ${label}`);
        }

        this.onHistoryUpdated.trigger(this.stats, this._entries[0], removed);
    }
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
