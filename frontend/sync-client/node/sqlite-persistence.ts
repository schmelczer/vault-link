import { DatabaseSync } from "node:sqlite";
import { closeSync, lstatSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { tablePersistence } from "../src/persistence/table";
import type {
    MetadataPersistenceProvider,
    StoredClient
} from "sync-client/persistence";
import type { DocumentId, SyncSettings } from "sync-client";
import { flush, hasCode, pinPath } from "./fs-utils";

const vaultApplication = 0x564c4e4b;
const schemaVersion = 1;

export interface SqlitePersistenceOptions {
    settings: SyncSettings;
    verifyRoot: () => void;
    vaultRelativePath?: string;
    checkpoint?: (label: string) => void;
}

/** The exclusive SQLite connection is also the process-lifetime writer lock. */
export class SqlitePersistence implements MetadataPersistenceProvider {
    public readonly vaultRelativePath?: string;
    private readonly persistence: MetadataPersistenceProvider;

    private constructor(
        private readonly db: DatabaseSync,
        private readonly settings: SyncSettings,
        public readonly verifyLocation: () => void,
        vaultRelativePath?: string,
        checkpointProbe?: (label: string) => void
    ) {
        if (vaultRelativePath !== undefined) {
            this.vaultRelativePath = vaultRelativePath;
        }

        const put = db.prepare(
            "INSERT OR REPLACE INTO state(region, id, value) VALUES (?, ?, ?)"
        );
        const remove = db.prepare(
            "DELETE FROM state WHERE region = ? AND id = ?"
        );

        this.persistence = tablePersistence({
            equals: isDeepStrictEqual,

            read: () => {
                verifyLocation();

                return db
                    .prepare(
                        "SELECT region, id, value FROM state ORDER BY region, id"
                    )
                    .iterate();
            },

            write: (update) => {
                verifyLocation();
                db.exec("BEGIN IMMEDIATE");

                try {
                    update({
                        put: (region, id, value) => {
                            put.run(region, id, value);
                        },

                        delete: (region, id) => {
                            remove.run(region, id);
                        },

                        afterDocument: () =>
                            checkpointProbe?.("native:sqlite-doc")
                    });

                    verifyLocation();
                    checkpointProbe?.("native:sqlite-before-commit");
                    db.exec("COMMIT");
                    checkpointProbe?.("native:sqlite-after-commit");
                } catch (error) {
                    if (db.isTransaction) {
                        db.exec("ROLLBACK");
                    }

                    throw error;
                }
            }
        });
    }

    public static open(
        file: string,
        {
            settings,
            verifyRoot,
            vaultRelativePath,
            checkpoint
        }: SqlitePersistenceOptions
    ): SqlitePersistence {
        verifyRoot();
        const directory = dirname(file);
        const verifyDirectory = pinPath(directory, true);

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
                    PRAGMA user_version=${schemaVersion};
                    CREATE TABLE state(region TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(region, id)) WITHOUT ROWID`);
            } else if (
                format !== vaultApplication ||
                db.prepare("PRAGMA user_version").get()?.user_version !==
                    schemaVersion
            ) {
                throw Error("Unsupported SQLite checkpoint format");
            }

            db.exec("COMMIT");
            verify();

            return new SqlitePersistence(
                db,
                settings,
                verify,
                vaultRelativePath,
                checkpoint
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
        return { ...(await this.persistence.load()), settings: this.settings };
    }

    public async save(
        data: StoredClient,
        changedIds?: ReadonlySet<DocumentId>
    ): Promise<void> {
        await this.persistence.save(data, changedIds);
    }

    public close(): void {
        this.db.close();
    }
}
