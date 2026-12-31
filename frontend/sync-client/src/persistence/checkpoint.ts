import { hash as contentHash } from "../utils/content-utils";
import type { MetadataPersistenceProvider, StoredClient } from "./store";
import {
    checkpointHeader,
    checkpointRows,
    replayCheckpoint,
    type CheckpointRow
} from "./rows";

type Slot = 0 | 1;

const checkpointFormat = 3;

interface LogReference {
    format: number;
    slot: Slot;
    id: string;
    base: State;
}

type State = NonNullable<StoredClient["sync"]>;

export interface CheckpointSnapshot extends Pick<StoredClient, "settings"> {
    checkpointLog?: LogReference;
}

export interface SnapshotStore {
    load: () => Promise<CheckpointSnapshot | undefined>;
    save: (snapshot: CheckpointSnapshot) => Promise<void>;
}

interface Delta {
    header: ReturnType<typeof checkpointHeader>;
    rows: CheckpointRow[];
}

interface ActiveLog {
    slot: Slot;
    size: number;
    limit: number;
    previous: string;
    preferences: string;
}

export interface CheckpointFiles {
    read: (slot: Slot) => Promise<string>;
    start: (slot: Slot, line: string) => Promise<void>;
    append: (slot: Slot, size: number, line: string) => Promise<void>;
}

const encoder = new TextEncoder();

// A full save prepares the inactive log before atomically publishing its
// reference in the snapshot. An interrupted rotation leaves the old pair usable.
export function incrementalPersistence(
    snapshot: SnapshotStore,
    files: CheckpointFiles
): MetadataPersistenceProvider {
    let active: ActiveLog | undefined = undefined;
    let loaded = false;

    async function load(): Promise<StoredClient | undefined> {
        loaded = false;
        active = undefined;

        const stored = await snapshot.load();

        if (stored && ("sync" in stored || "format" in stored)) {
            throw new Error("Unsupported sync checkpoint format");
        }

        if (!stored || !("checkpointLog" in stored)) {
            loaded = true;
            return stored;
        }

        const { checkpointLog, ...preferences } = stored;
        if (!isReference(checkpointLog)) {
            throw new Error("Invalid sync checkpoint");
        }

        if (checkpointLog.format !== checkpointFormat) {
            throw new Error("Unsupported sync checkpoint format");
        }

        const { slot, id, base: sync } = checkpointLog;
        const text = await files.read(slot);
        const lines = text.split("\n");
        const tail = lines.pop();

        if (lines.shift() !== id) {
            throw new Error("Sync checkpoint and log do not match");
        }

        const limit = logLimit(sync);
        let state = sync;
        let previous = id;

        for (const line of lines) {
            // Include the previous digest to reject missing or reordered
            // records, even when the remaining bytes are valid JSON.
            const payload = line.slice(line.indexOf(" ") + 1);
            const digest = await contentHash(
                encoder.encode(previous + payload)
            );
            if (!line.startsWith(digest + " ")) {
                throw new Error("Damaged checkpoint log entry");
            }

            // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Only replay entries for the matching vault and generation.
            const { header, rows } = JSON.parse(payload) as Delta;
            if (header.vaultKey !== sync.vaultKey || !Array.isArray(rows)) {
                throw new Error("Invalid checkpoint log entry");
            }

            state = replayCheckpoint(header, rows, state);
            previous = digest;
        }

        // A torn append has no final newline. Ignore only that suffix and
        // force the next save to rotate instead of appending after it.
        active = {
            slot,
            size: encoder.encode(text).length,
            limit: tail === "" ? limit : 0,
            previous,
            preferences: JSON.stringify(preferences)
        };
        loaded = true;

        return { ...preferences, sync: state };
    }

    return {
        load,
        save: async (data, changedIds): Promise<void> => {
            // A failed snapshot publication can have reached disk. Re-read
            // its pointer before deciding which slot can safely be replaced.
            if (!loaded) {
                await load();
            }

            const { sync, ...preferences } = data;
            const settings = JSON.stringify(preferences);

            if (
                sync &&
                changedIds &&
                active &&
                active.size < active.limit &&
                active.preferences === settings
            ) {
                const delta: Delta = {
                    header: checkpointHeader(sync),
                    rows: [...checkpointRows(sync, changedIds)]
                };
                const payload = JSON.stringify(delta);
                const digest = await contentHash(
                    encoder.encode(active.previous + payload)
                );
                const line = digest + " " + payload + "\n";

                try {
                    await files.append(active.slot, active.size, line);
                    active.size += encoder.encode(line).length;
                    active.previous = digest;
                } catch (error) {
                    active.limit = 0;
                    throw error;
                }

                return;
            }

            loaded = false;

            if (sync) {
                const slot = active?.slot === 0 ? 1 : 0;
                const id = crypto.randomUUID();
                const first = id + "\n";
                const base = {
                    ...sync,
                    docs: { ...sync.docs },
                    remoteDocs: { ...sync.remoteDocs }
                };

                await files.start(slot, first);
                await snapshot.save({
                    ...preferences,
                    checkpointLog: { format: checkpointFormat, slot, id, base }
                });

                active = {
                    slot,
                    size: first.length,
                    limit: logLimit(sync),
                    previous: id,
                    preferences: settings
                };
            } else {
                await snapshot.save(preferences);
                active = undefined;
            }

            loaded = true;
        }
    };
}

function isReference(value: unknown): value is LogReference {
    if (
        typeof value !== "object" ||
        value === null ||
        !("slot" in value) ||
        (value.slot !== 0 && value.slot !== 1) ||
        !("id" in value) ||
        typeof value.id !== "string" ||
        !value.id ||
        !("base" in value)
    ) {
        return false;
    }

    const { base } = value;

    return (
        typeof base === "object" &&
        base !== null &&
        "vaultKey" in base &&
        typeof base.vaultKey === "string" &&
        "docs" in base &&
        base.docs !== null &&
        typeof base.docs === "object" &&
        "remoteDocs" in base &&
        base.remoteDocs !== null &&
        typeof base.remoteDocs === "object"
    );
}

function logLimit(sync: NonNullable<StoredClient["sync"]>): number {
    // Bound replay by the checkpoint's size; larger vaults compact less often.
    return Math.max(256 * 1024, 2 * JSON.stringify(sync).length);
}
