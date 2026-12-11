import { DatabaseSync } from "node:sqlite";
import { closeSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
    MetadataPersistenceProvider,
    StoredClient,
    SyncSettings
} from "sync-client";
import { flush, hasCode, pinPath } from "../../sync-client/node/fs-utils";

type State = NonNullable<StoredClient["sync"]>;
const tables = ["docs", "remoteDocs", "inFlight"] as const;
type Region = (typeof tables)[number] | "checkpoint";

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

function header({
    docs: _docs,
    remoteDocs: _remote,
    inFlight: _receipts,
    ...fields
}: State): Omit<State, (typeof tables)[number]> {
    return fields;
}

/** The exclusive SQLite connection is also the process-lifetime writer lock. */
export class VaultState implements MetadataPersistenceProvider {
    private previous?: State;
    private readonly write;
    private readonly remove;
    private constructor(
        private readonly db: DatabaseSync,
        private readonly settings: SyncSettings,
        public readonly verifyLocation: () => void,
        public readonly vaultRelativePath?: string
    ) {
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
        vaultConfig?: string
    ): VaultState {
        verifyRoot();
        const verifyDirectory = pinPath(directory, true);
        for (const name of ["sync-data.json", "data.json"]) {
            const old = join(directory, name);
            if (lstatSync(old, { throwIfNoEntry: false })) {
                throw Error(
                    `Unsupported checkpoint at ${old}. Preserve this vault and use a new folder.`
                );
            }
        }
        const file = join(directory, "state.sqlite");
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
                db.exec(`PRAGMA application_id=${vaultApplication}; PRAGMA user_version=1;
                    CREATE TABLE state(region TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(region, id)) WITHOUT ROWID`);
            } else if (
                format !== vaultApplication ||
                db.prepare("PRAGMA user_version").get()?.user_version !== 1
            ) {
                throw Error("Unsupported SQLite checkpoint format");
            }
            db.exec("COMMIT");
            verify();
            return new VaultState(db, settings, verify, vaultConfig);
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
        const rows = this.db
            .prepare("SELECT region, id, value FROM state")
            .all();
        if (rows.length === 0) {
            return { settings: this.settings };
        }
        const checkpoint = rows.find(
            (row) => row.region === "checkpoint" && row.id === ""
        );
        if (!checkpoint || typeof checkpoint.value !== "string") {
            throw Error("Missing vault checkpoint header");
        }
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The checkpoint header is written by header() in save().
        const fields = JSON.parse(checkpoint.value) as ReturnType<
            typeof header
        >;
        const sync: State = {
            ...fields,
            docs: emptyTable(),
            remoteDocs: emptyTable()
        };
        if (typeof sync.vaultKey !== "string") {
            throw Error("Invalid vault checkpoint identity");
        }
        for (const { region, id, value } of rows) {
            if (region === "checkpoint" && id === "") {
                continue;
            }
            if (
                (region !== "docs" &&
                    region !== "remoteDocs" &&
                    region !== "inFlight") ||
                typeof id !== "string" ||
                typeof value !== "string"
            ) {
                throw Error("Invalid vault checkpoint row");
            }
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
            const checkpoint = header(sync);
            if (
                !this.previous ||
                !isDeepStrictEqual(checkpoint, header(this.previous))
            ) {
                this.put("checkpoint", "", checkpoint);
            }
            for (const region of tables) {
                const old = this.previous?.[region] ?? {};
                const current = sync[region] ?? {};
                const ids =
                    changedIds ??
                    new Set([...Object.keys(old), ...Object.keys(current)]);
                for (const id of ids) {
                    const value = current[id];
                    if (!Object.hasOwn(current, id)) {
                        if (Object.hasOwn(old, id)) {
                            this.remove.run(region, id);
                        }
                    } else if (!isDeepStrictEqual(value, old[id])) {
                        this.put(region, id, value);
                    }
                }
            }
            this.verifyLocation();
            this.db.exec("COMMIT");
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

    private put(region: Region, id: string, value: object): void {
        this.write.run(region, id, JSON.stringify(value));
    }
}
