import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import {
    incrementalPersistence,
    type CheckpointSnapshot,
    type SnapshotStore,
    type MetadataPersistenceProvider,
    type StoredClient,
    type DocumentId
} from "sync-client";
import { nodeCheckpointFiles } from "./node-checkpoint";
import {
    entryAt,
    entryAtSync,
    flush,
    isIndependentFile,
    pinPath,
    sameFile
} from "./fs-utils";

/** Atomic whole-record JSON store for hosts that manage their own log. */
export class JsonSnapshot implements SnapshotStore {
    public constructor(
        private readonly file: string,
        private readonly checkpoint?: (label: string) => void
    ) {}

    public async load(): Promise<CheckpointSnapshot | undefined> {
        const entry = entryAtSync(this.file);
        if (!entry) {
            return undefined;
        }

        const verify = pinPath(this.file, false, entry);

        await using handle = await fs.open(
            this.file,
            constants.O_RDONLY | constants.O_NOFOLLOW
        );

        try {
            const opened = await handle.stat({ bigint: true });
            if (!isIndependentFile(opened) || !sameFile(entry, opened)) {
                throw Error("Metadata changed during open");
            }

            const record: unknown = JSON.parse(await handle.readFile("utf8"));
            if (!isSnapshot(record)) {
                throw Error("Unsupported metadata format");
            }

            verify();
            return record;
        } catch (error) {
            throw Error(`Cannot load ${this.file}: ${String(error)}`, {
                cause: error
            });
        }
    }

    public async save(data: CheckpointSnapshot): Promise<void> {
        const directory = path.dirname(this.file);
        await fs.mkdir(directory, { recursive: true });

        const existing = await entryAt(this.file);
        if (existing && !isIndependentFile(existing)) {
            throw Error(`Unsupported metadata file: ${this.file}`);
        }

        const temporary = `${this.file}.${randomUUID()}.tmp`;
        const temporaryFile = await fs.open(temporary, "wx", 0o600);

        try {
            {
                await using handle = temporaryFile;
                await handle.writeFile(JSON.stringify(data));
                await handle.sync();
            }

            this.checkpoint?.("native:before-snapshot");
            await fs.rename(temporary, this.file);
            this.checkpoint?.("native:after-snapshot");
            flush(directory, true);
        } finally {
            await fs.rm(temporary, { force: true });
        }
    }
}

export class ClientPersistence implements MetadataPersistenceProvider {
    private readonly store: MetadataPersistenceProvider;

    public constructor(file: string, checkpoint?: (label: string) => void) {
        this.store = incrementalPersistence(
            new JsonSnapshot(file, checkpoint),
            nodeCheckpointFiles(file, checkpoint)
        );
    }

    public async load(): Promise<StoredClient | undefined> {
        return this.store.load();
    }

    public async save(
        data: StoredClient,
        changedIds?: ReadonlySet<DocumentId>
    ): Promise<void> {
        return this.store.save(data, changedIds);
    }
}

function isSnapshot(record: unknown): record is CheckpointSnapshot {
    return (
        record !== null &&
        typeof record === "object" &&
        !Array.isArray(record) &&
        !("sync" in record) &&
        ("settings" in record || "checkpointLog" in record)
    );
}
