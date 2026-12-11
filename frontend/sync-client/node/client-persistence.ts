import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { MetadataPersistenceProvider, StoredClient } from "sync-client";
import { flush, hasCode, pinPath } from "./fs-utils";

/** Atomic whole-record JSON store for hosts that persist settings with the checkpoint. */
export class ClientPersistence implements MetadataPersistenceProvider {
    public constructor(private readonly file: string) {}

    public async load(): Promise<StoredClient | undefined> {
        const entry = await fs.lstat(this.file).catch((error: unknown) => {
            if (hasCode(error, "ENOENT")) {
                return undefined;
            }

            throw error;
        });
        if (!entry) {
            return undefined;
        }

        const verify = pinPath(this.file, false);
        const handle = await fs.open(
            this.file,
            constants.O_RDONLY | constants.O_NOFOLLOW
        );
        try {
            const opened = await handle.stat();
            if (
                !opened.isFile() ||
                opened.nlink !== 1 ||
                opened.dev !== entry.dev ||
                opened.ino !== entry.ino
            ) {
                throw Error("Metadata changed during open");
            }

            const record: unknown = JSON.parse(await handle.readFile("utf8"));
            if (!isStoredClient(record)) {
                throw Error("Unsupported metadata format");
            }

            verify();
            return record;
        } catch (error) {
            throw Error(`Cannot load ${this.file}: ${String(error)}`, {
                cause: error
            });
        } finally {
            await handle.close();
        }
    }

    public async save(data: StoredClient): Promise<void> {
        const directory = path.dirname(this.file);
        await fs.mkdir(directory, { recursive: true });
        const existing = await fs.lstat(this.file).catch((error: unknown) => {
            if (!hasCode(error, "ENOENT")) {
                throw error;
            }
        });
        if (existing && (!existing.isFile() || existing.nlink !== 1)) {
            throw Error(`Unsupported metadata file: ${this.file}`);
        }

        const temporary = `${this.file}.${randomUUID()}.tmp`;
        const handle = await fs.open(temporary, "wx", 0o600);
        try {
            try {
                await handle.writeFile(JSON.stringify(data));
                await handle.sync();
            } finally {
                await handle.close();
            }

            await fs.rename(temporary, this.file);
            flush(directory, true);
        } finally {
            await fs.rm(temporary, { force: true });
        }
    }
}

function isStoredClient(record: unknown): record is StoredClient {
    return (
        record !== null &&
        typeof record === "object" &&
        !Array.isArray(record) &&
        ("settings" in record || "sync" in record)
    );
}
