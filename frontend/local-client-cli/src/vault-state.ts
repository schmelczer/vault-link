import { DatabaseSync } from "node:sqlite";
import { closeSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
    checkpointHeader,
    checkpointRows,
    validateCheckpointHeader,
    validateCheckpointId,
    type DocumentId,
    type MetadataPersistenceProvider,
    type StoredClient,
    type SyncSettings
} from "sync-client";
import { flush, hasCode, pinPath } from "sync-client/node";
import { CHECKPOINT_FILENAME, CHECKPOINT_SCHEMA_VERSION } from "./consts";

type State = NonNullable<StoredClient["sync"]>;

type Region = "docs" | "remoteDocs" | "inFlight";

type Counts = Record<Region, number>;

const vaultApplication = 0x564c4e4b;

/** The exclusive SQLite connection is also the process-lifetime writer lock. */
export class VaultState implements MetadataPersistenceProvider {
    public readonly vaultRelativePath?: string;
    private previous?: State;
    private uncertainCommit = false;
    private rewriteRemote = false;
    private counts: Counts = { docs: 0, remoteDocs: 0, inFlight: 0 };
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

    // Preview must not create, migrate, recover or acquire a writer lock.
    public static isEmpty(file: string): boolean {
        try {
            const verify = pinPath(file, false);
            const db = new DatabaseSync(file, { readOnly: true });

            try {
                db.exec("BEGIN");
                const empty =
                    db.prepare("PRAGMA application_id").get()
                        ?.application_id === vaultApplication &&
                    db.prepare("PRAGMA user_version").get()?.user_version ===
                        CHECKPOINT_SCHEMA_VERSION &&
                    !db
                        .prepare("SELECT region, id, value FROM state LIMIT 1")
                        .get();

                verify();
                return empty;
            } finally {
                db.close();
            }
        } catch {
            // A live writer or an unknown format cannot be previewed safely.
            return false;
        }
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

        const header: unknown = JSON.parse(checkpoint.value);
        const actual: Counts = { docs: 0, remoteDocs: 0, inFlight: 0 };
        const tables: Pick<State, Region> = {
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
            actual[region]++;

            if (region === "inFlight") {
                restoreRow((tables.inFlight ??= emptyTable()), id, value);
            } else if (region === "docs") {
                restoreRow(tables.docs, id, value);
            } else {
                restoreRow(tables.remoteDocs, id, value);
            }
        }

        // Only the old SQLite format predates both content hashes and row
        // counts. A current checkpoint must supply its own counts.
        const remoteRows = Object.values(tables.remoteDocs);
        const legacy = remoteRows.some(
            (row) => typeof row.contentHash !== "string"
        );

        if (
            legacy &&
            remoteRows.every((row) => !("contentHash" in row)) &&
            typeof header === "object" &&
            header !== null &&
            !("counts" in header)
        ) {
            Object.assign(header, { counts: actual });
        }

        validateCheckpointHeader(header);
        const { counts, ...fields } = header;

        if (
            counts.docs !== actual.docs ||
            counts.inFlight !== actual.inFlight
        ) {
            throw Error("Incomplete local document or operation checkpoint");
        }

        const sync: State = { ...fields, ...tables };
        this.counts = actual;
        this.previous = sync;
        this.rewriteRemote = legacy;

        // Retain local bases and receipts, but never use a 304 for an
        // unverified remote table. Persist the pending tag even if a local
        // recovery commits before the fresh snapshot has been applied.
        if (legacy || counts.remoteDocs !== actual.remoteDocs) {
            return {
                settings: this.settings,
                sync: {
                    ...sync,
                    ...(legacy && { remoteDocs: {} }),
                    ...(sync.stateTag && {
                        pendingStateTag: sync.pendingStateTag ?? sync.stateTag
                    })
                }
            };
        }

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
            // A failed COMMIT may have reached disk. Neither the old row
            // cache nor the caller's next delta describes that outcome.
            if (this.uncertainCommit) {
                this.db.exec("DELETE FROM state");
                delete this.previous;
                this.counts = { docs: 0, remoteDocs: 0, inFlight: 0 };
                changedIds = undefined;
            }

            const counts = { ...this.counts };

            for (const row of checkpointRows(
                sync,
                this.rewriteRemote ? undefined : changedIds,
                this.previous
            )) {
                validateCheckpointId(row.id);
                this.update(counts, "docs", row.id, row.doc);
                this.checkpointProbe?.("native:sqlite-doc");
                this.update(counts, "remoteDocs", row.id, row.remote);
                this.update(counts, "inFlight", row.id, row.operation);
            }

            this.put("checkpoint", "", { ...checkpointHeader(sync), counts });
            this.verifyLocation();
            this.checkpointProbe?.("native:sqlite-before-commit");
            this.db.exec("COMMIT");
            this.previous = sync;
            this.counts = counts;
            this.rewriteRemote = false;
            this.checkpointProbe?.("native:sqlite-after-commit");
            this.uncertainCommit = false;
        } catch (error) {
            if (this.db.isTransaction) {
                this.db.exec("ROLLBACK");
            } else {
                this.uncertainCommit = true;
            }

            throw error;
        }
    }

    public close(): void {
        this.db.close();
    }

    private update(
        counts: Counts,
        region: Region,
        id: DocumentId,
        value?: object
    ): void {
        const previous = this.previous?.[region]?.[id];

        if (value === undefined) {
            if (previous !== undefined) {
                this.remove.run(region, id);
                counts[region]--;
            }
        } else if (!isDeepStrictEqual(value, previous)) {
            this.put(region, id, value);
            if (previous === undefined) {
                counts[region]++;
            }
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

// Rows are written by save() and contain the same JSON representation as the file store.
function restoreRow<T>(
    rows: Record<DocumentId, T>,
    id: DocumentId,
    value: string
): void {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- SQLite stores each typed checkpoint row as JSON text.
    rows[id] = JSON.parse(value) as T;
}

function emptyTable<T>(): Record<DocumentId, T> {
    const rows: Record<DocumentId, T> = {};
    Object.setPrototypeOf(rows, null);

    return rows;
}
