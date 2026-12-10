import type { DocumentId, RelativePath } from "../persistence/store";
import type { UserId } from "../services/types/UserId";
import type { FileManifestEntries } from "../sync-operations/manifest";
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
    public timeoutForMergingHistoryEntriesInSeconds = 60;
    public maxHistoryEntryCount = 5000;

    public readonly onHistoryUpdated = new EventListeners<
        [status: HistoryStats]
    >();

    private readonly _entries: HistoryEntry[] = [];
    private readonly stats: HistoryStats = { success: 0, error: 0 };

    public constructor(private readonly logger: Logger) {}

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

        if (historyEntry.details.type === SyncType.UPDATE) {
            const existingIndex = this._entries.findIndex(
                (item, index) =>
                    item.details.type === SyncType.UPDATE &&
                    item.details.relativePath ===
                        historyEntry.details.relativePath &&
                    (index === 0 ||
                        item.timestamp.getTime() +
                            this.timeoutForMergingHistoryEntriesInSeconds *
                                1000 >
                            historyEntry.timestamp.getTime())
            );
            if (existingIndex !== -1) {
                // eslint-disable-next-line no-restricted-syntax -- Replacing an existing recent update entry in place.
                this._entries.splice(existingIndex, 1);
            }
        }

        if (this.maxHistoryEntryCount > 0) {
            this._entries.unshift(historyEntry);
        }

        if (this._entries.length > this.maxHistoryEntryCount) {
            this._entries.splice(Math.max(0, this.maxHistoryEntryCount));
        }

        const label = `${historyEntry.details.relativePath} - ${historyEntry.message} (${historyEntry.details.type.toLocaleLowerCase()})`;
        if (historyEntry.status === SyncStatus.SUCCESS) {
            this.stats.success++;
            this.logger.info(`History entry: ${label}`);
        } else {
            this.stats.error++;
            this.logger.error(`Cannot sync file: ${label}`);
        }

        this.onHistoryUpdated.trigger(this.stats);
    }

    public recordManifestApplication(
        before: Readonly<FileManifestEntries>,
        after: Readonly<FileManifestEntries>,
        written: ReadonlySet<DocumentId>,
        message: string
    ): void {
        for (const id of new Set([
            ...Object.keys(before),
            ...Object.keys(after)
        ])) {
            const from = before[id];
            const to = after[id];
            if (from === to && !written.has(id)) {
                continue;
            }

            const details: SyncDetails | undefined =
                from !== undefined && to !== undefined
                    ? from === to
                        ? { type: SyncType.UPDATE, relativePath: to }
                        : {
                              type: SyncType.MOVE,
                              relativePath: to,
                              movedFrom: from
                          }
                    : to !== undefined
                      ? { type: SyncType.CREATE, relativePath: to }
                      : from !== undefined
                        ? { type: SyncType.DELETE, relativePath: from }
                        : undefined;
            if (details !== undefined) {
                this.addHistoryEntry({
                    status: SyncStatus.SUCCESS,
                    message,
                    details
                });
            }
        }
    }
}
