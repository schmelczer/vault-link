import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { CLIENT_DATA_FILENAME } from "sync-client";
import type {
    MetadataPersistenceProvider,
    StoredClient,
    SyncSettings
} from "sync-client";

function isMissing(error: unknown): boolean {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export class ClientPersistence implements MetadataPersistenceProvider {
    public constructor(
        private readonly file: string,
        private readonly settings: Partial<SyncSettings>
    ) {}

    public static async openCli(
        directory: string,
        settings: SyncSettings
    ): Promise<ClientPersistence> {
        const file = path.join(directory, CLIENT_DATA_FILENAME);
        const legacy = path.join(directory, "sync-data.json");
        // A missing legacy record is a fresh vault. Any other migration failure
        // must abort startup before the client can start with an empty checkpoint.
        try {
            await fs.lstat(file);
        } catch (error) {
            if (!isMissing(error)) throw error;
            try {
                await fs.rename(legacy, file);
            } catch (migrationError) {
                if (!isMissing(migrationError)) throw migrationError;
            }
        }
        return new ClientPersistence(file, settings);
    }

    public async load(): Promise<StoredClient> {
        const content = await fs
            .readFile(this.file, "utf8")
            .catch((error: unknown) => {
                if (isMissing(error)) return undefined;
                throw error;
            });
        if (content === undefined) return { settings: this.settings };
        const parsed: unknown = JSON.parse(content);
        if (
            parsed === null ||
            typeof parsed !== "object" ||
            Array.isArray(parsed)
        )
            throw new Error("Invalid client metadata");
        const stored = parsed as StoredClient;
        if (
            this.settings.token !== undefined &&
            stored.settings?.token !== undefined
        ) {
            await this.save(stored);
        }
        return {
            ...stored,
            settings: { ...stored.settings, ...this.settings }
        };
    }

    public async save(data: StoredClient): Promise<void> {
        if (this.settings.token !== undefined && data.settings) {
            const settings = { ...data.settings };
            delete settings.token;
            data = { ...data, settings };
        }
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        const temporary = `${this.file}.${randomUUID()}.tmp`;
        try {
            const handle = await fs.open(temporary, "wx", 0o600);
            try {
                await handle.writeFile(JSON.stringify(data));
                // Flush the complete value before exposing its name. A crash can
                // keep the previous value, but must not expose truncated JSON.
                await handle.sync();
            } finally {
                await handle.close();
            }
            await fs.rename(temporary, this.file);
            // Subsequent file moves rely on this journal entry surviving a reboot.
            if (process.platform !== "win32") {
                const directory = await fs.open(path.dirname(this.file), "r");
                try {
                    await directory.sync();
                } finally {
                    await directory.close();
                }
            }
        } finally {
            await fs.rm(temporary, { force: true });
        }
    }
}
