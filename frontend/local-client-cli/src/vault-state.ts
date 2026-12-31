import { DatabaseSync } from "node:sqlite";
import { closeSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
    checkpointHeader,
    checkpointRows,
    validateCheckpointHeader,
    validateCheckpointId,
    type MetadataPersistenceProvider,
    type StoredClient,
    type SyncSettings
} from "sync-client";
import { flush, hasCode, pinPath } from "sync-client/node";
import { CHECKPOINT_FILENAME, CHECKPOINT_SCHEMA_VERSION } from "./consts";

type State = NonNullable<StoredClient["sync"]>;

type Region = "docs" | "remoteDocs" | "inFlight";

// Rows are written by save() and contain the same JSON representation as the file store.
function restoreRow<T>(
    rows: Record<string, T>,
    id: string,
    value: string
): void {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- SQLite stores each typed checkpoint row as JSON text.
    rows[id] = JSON.parse(value) as T;
}

function emptyTable<T>(): Record<string, T> {
    const rows: Record<string, T> = {};
    Object.setPrototypeOf(rows, null);

    return rows;
}

/** The exclusive SQLite connection is also the process-lifetime writer lock. */
export class VaultState implements MetadataPersistenceProvider {
    public readonly vaultRelativePath?: string;
    private previous?: State;
    private readonly write;
    private readonly remove;

    private constructor(
        private readonly db: DatabaseSync,
        private readonly settings: SyncSettings,
        public readonly verifyLocation: () => void,
        vaultRelativePath?: string,
        private readonly checkpointProbe?: (label: string) => void
    ) {
        if (vaultRelativePath !== undefined) {
            this.vaultRelativePath = vaultRelativePath;
        }

        this.write = db.prepare(
            "INSERT OR REPLACE INTO state(region, id, value) VALUES (?, ?, ?)"
        );
        this.remove = db.prepare(
            "DELETE FROM state WHERE region = ? AND id = ?"
        );
    }

    public static open(
        directory: string,
        settings: SyncSettings,
        verifyRoot: () => void,
        vaultConfig?: string,
        checkpointProbe?: (label: string) => void
    ): VaultState {
        verifyRoot();
        const verifyDirectory = pinPath(directory, true);
        const file = join(directory, CHECKPOINT_FILENAME);

        try {
            closeSync(openSync(file, "wx", 0o600));
            flush(directory, true);
        } catch (error) {
            if (!hasCode(error, "EEXIST")) {
                throw error;
            }
        }

        const verifyFile = pinPath(file, false);

        for (const suffix of ["-journal", "-wal", "-shm"]) {
            if (lstatSync(file + suffix, { throwIfNoEntry: false })) {
                pinPath(file + suffix, false);
            }
        }

        const verify = (): void => {
            verifyRoot();
            verifyDirectory();
            verifyFile();
        };

        const db = new DatabaseSync(file);

        try {
            db.exec(
                "PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE"
            );

            const format = db
                .prepare("PRAGMA application_id")
                .get()?.application_id;
            const vaultApplication = 0x564c4e4b;

            if (
                format === 0 &&
                !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()
            ) {
                db.exec(`PRAGMA application_id=${vaultApplication};
                    PRAGMA user_version=${CHECKPOINT_SCHEMA_VERSION};
                    CREATE TABLE state(region TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(region, id)) WITHOUT ROWID`);
            } else if (
                format !== vaultApplication ||
                db.prepare("PRAGMA user_version").get()?.user_version !==
                    CHECKPOINT_SCHEMA_VERSION
            ) {
                throw Error("Unsupported SQLite checkpoint format");
            }

            db.exec("COMMIT");
            verify();

            return new VaultState(
                db,
                settings,
                verify,
                vaultConfig,
                checkpointProbe
            );
        } catch (error) {
            db.close();

            if (
                error instanceof Error &&
                "errcode" in error &&
                error.errcode === 5
            ) {
                throw Error(`Another client owns the vault at ${directory}`, {
                    cause: error
                });
            }

            throw Error(`Cannot open checkpoint ${file}: ${String(error)}`, {
                cause: error
            });
        }
    }

    public async load(): Promise<StoredClient> {
        this.verifyLocation();

        // The primary key puts the checkpoint before all document regions.
        const rows = this.db
            .prepare("SELECT region, id, value FROM state ORDER BY region, id")
            .iterate();
        const first = rows.next();

        if (first.done === true) {
            return { settings: this.settings };
        }

        const checkpoint = first.value;
        if (
            checkpoint.region !== "checkpoint" ||
            checkpoint.id !== "" ||
            typeof checkpoint.value !== "string"
        ) {
            throw Error("Missing vault checkpoint header");
        }

        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The checkpoint header is written by checkpointHeader() in save().
        const fields = JSON.parse(checkpoint.value) as ReturnType<
            typeof checkpointHeader
        >;
        validateCheckpointHeader(fields);

        const sync: State = {
            ...fields,
            docs: emptyTable(),
            remoteDocs: emptyTable()
        };

        for (const { region, id, value } of rows) {
            if (
                (region !== "docs" &&
                    region !== "remoteDocs" &&
                    region !== "inFlight") ||
                typeof value !== "string"
            ) {
                throw Error("Invalid vault checkpoint row");
            }

            validateCheckpointId(id);

            if (region === "inFlight") {
                restoreRow((sync.inFlight ??= emptyTable()), id, value);
            } else if (region === "docs") {
                restoreRow(sync.docs, id, value);
            } else {
                restoreRow(sync.remoteDocs, id, value);
            }
        }

        this.previous = sync;

        return { settings: this.settings, sync };
    }

    public async save(
        { sync }: StoredClient,
        changedIds?: ReadonlySet<string>
    ): Promise<void> {
        if (!sync) {
            throw Error("Missing vault sync state");
        }

        this.verifyLocation();
        this.db.exec("BEGIN IMMEDIATE");

        try {
            const checkpoint = checkpointHeader(sync);

            if (
                !this.previous ||
                !isDeepStrictEqual(checkpoint, checkpointHeader(this.previous))
            ) {
                this.put("checkpoint", "", checkpoint);
            }

            for (const row of checkpointRows(sync, changedIds, this.previous)) {
                this.update("docs", row.id, row.doc);
                this.checkpointProbe?.("native:sqlite-doc");
                this.update("remoteDocs", row.id, row.remote);
                this.update("inFlight", row.id, row.operation);
            }

            this.verifyLocation();
            this.checkpointProbe?.("native:sqlite-before-commit");
            this.db.exec("COMMIT");
            this.checkpointProbe?.("native:sqlite-after-commit");
            this.previous = sync;
        } catch (error) {
            if (this.db.isTransaction) {
                this.db.exec("ROLLBACK");
            }

            throw error;
        }
    }

    public close(): void {
        this.db.close();
    }

    private update(region: Region, id: string, value?: object): void {
        const previous = this.previous?.[region]?.[id];

        if (value === undefined) {
            if (previous !== undefined) {
                this.remove.run(region, id);
            }
        } else if (!isDeepStrictEqual(value, previous)) {
            this.put(region, id, value);
        }
    }

    private put(
        region: Region | "checkpoint",
        id: string,
        value: object
    ): void {
        this.write.run(region, id, JSON.stringify(value));
    }
}
