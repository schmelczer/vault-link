import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { MetadataPersistenceProvider, StoredClient } from "sync-client";
import {
    entryAt,
    entryAtSync,
    flush,
    isIndependentFile,
    pinPath,
    sameFile
} from "./fs-utils";

/** Atomic whole-record JSON store for hosts that persist settings with the checkpoint. */
export class ClientPersistence implements MetadataPersistenceProvider {
    public constructor(private readonly file: string) {}

    public async load(): Promise<StoredClient | undefined> {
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
            if (!isStoredClient(record)) {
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

    public async save(data: StoredClient): Promise<void> {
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
