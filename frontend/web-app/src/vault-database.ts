import { contentHash, SyncError } from "sync-client";
import { openDB, unwrap, type DBSchema, type IDBPDatabase } from "idb";
import type {
    CheckpointRow,
    FileSnapshot,
    RecoveryBin,
    FolderChanges,
    RecoveryEntry,
    PublicationId
} from "sync-client";
import type { ClientRecord } from "./checkpoint";

export interface Entry {
    id: string;
    path: string;
    revision: string;
    publicationId?: PublicationId;
    modified: number;
    size: number;
    starred: boolean;
}

export interface Schema extends DBSchema {
    recovery: { key: string; value: RecoveryEntry };
    recoveryBytes: { key: string; value: Uint8Array };
    entries: { key: string; value: Entry };
    bytes: { key: string; value: Blob | Uint8Array };
    client: { key: string; value: ClientRecord };
    syncRows: { key: string; value: CheckpointRow };
    folders: { key: string; value: string };
}

export interface Change {
    path: string;
    oldPath?: string;
    content?: Entry;
}

export interface ContentUpdate {
    entry: Entry;
    blob: Blob;
}

export interface FileBatch {
    entries?: Entry[];
    updates?: ContentUpdate[];
    removed?: Entry[];
    folders?: FolderChanges | undefined;
}

export async function openDatabase(
    name: string
): Promise<IDBPDatabase<Schema>> {
    return openDB<Schema>(name, 1, {
        upgrade(database) {
            database.createObjectStore("entries", { keyPath: "path" });
            database.createObjectStore("bytes");
            database.createObjectStore("client");
            database.createObjectStore("folders");
            database.createObjectStore("syncRows", { keyPath: "id" });
            database.createObjectStore("recovery");
            database.createObjectStore("recoveryBytes");
        }
    });
}

export function recoveryBin(
    db: IDBPDatabase<Schema>,
    readFile: (path: string) => Promise<FileSnapshot | undefined>
): RecoveryBin {
    return {
        save: async (entry): Promise<void> => {
            const file = await readFile(entry.path);

            if (!file || (await contentHash(file.content)) !== entry.hash) {
                throw SyncError.localChange(entry.path);
            }

            const tx = db.transaction(
                ["recovery", "recoveryBytes"],
                "readwrite",
                {
                    durability: "strict"
                }
            );

            await Promise.all([
                tx.objectStore("recovery").add(entry, entry.id),
                tx.objectStore("recoveryBytes").add(file.content, entry.id),
                tx.done
            ]);
        },
        list: async () => db.getAll("recovery"),
        read: async (id) => db.get("recoveryBytes", id)
    };
}

// WebKit can store byte arrays instead of blobs. Read those directly.
export async function asBytes(content: Uint8Array | Blob): Promise<Uint8Array> {
    return content instanceof Uint8Array
        ? content
        : new Uint8Array(await content.arrayBuffer());
}

export function asBlob(content: Uint8Array | Blob, type?: string): Blob {
    if (content instanceof Blob) {
        return type === undefined || content.type === type
            ? content
            : content.slice(0, content.size, type);
    }

    const bytes =
        content.buffer instanceof ArrayBuffer
            ? new Uint8Array(
                  content.buffer,
                  content.byteOffset,
                  content.byteLength
              )
            : new Uint8Array(content);

    return new Blob([bytes], { type: type ?? "" });
}

// Keep the browser's storage format and transaction boundaries together.
// The vault publishes in-memory changes only after commit() resolves.
export class FileStore {
    private supportsBlobs?: boolean;

    public constructor(
        private readonly db: IDBPDatabase<Schema>,
        private readonly byId: ReadonlyMap<string, Entry>
    ) {}

    public async contents(file: Entry): Promise<Blob | Uint8Array> {
        const bytes = await this.db.get("bytes", file.id);
        if (!bytes) {
            throw new Error(`Missing stored content for “${file.path}”.`);
        }

        return bytes;
    }

    public async commit({
        entries = [],
        updates = [],
        removed = [],
        folders
    }: FileBatch): Promise<{
        changed: Map<string, Entry>;
        changes: Change[];
    }> {
        // A moved note may also need its links rewritten. Publish its final
        // revision once, keeping the original path for the rename notification.
        const changed = new Map(entries.map((entry) => [entry.id, entry]));

        for (const { entry } of updates) {
            changed.set(entry.id, entry);
        }

        if (updates.length) {
            this.supportsBlobs ??= await this.checkBlobStorage();
        }

        const values: (Blob | Uint8Array)[] = [];

        for (const { blob } of updates) {
            values.push(
                (this.supportsBlobs ?? false)
                    ? blob
                    : new Uint8Array(await blob.arrayBuffer())
            );
        }

        const tx = this.db.transaction(
            folders ? ["entries", "bytes", "folders"] : ["entries", "bytes"],
            "readwrite"
        );
        const native = unwrap(tx);
        const records = native.objectStore("entries");
        const bytes = native.objectStore("bytes");
        const changes: Change[] = [];
        const failure: { error?: DOMException | null } = {};

        try {
            if (folders) {
                const store = native.objectStore("folders");

                for (const path of folders.remove) {
                    store.delete(path);
                }

                for (const path of folders.add) {
                    store.put(path, path);
                }
            }

            for (const { path, id } of removed) {
                records.delete(path);
                bytes.delete(id);
                changes.push({ path });
            }

            // Vacate every source before adding destinations. A collision
            // must abort the whole transaction, including any link edits.
            const moved: Entry[] = [];

            for (const entry of changed.values()) {
                const prior = this.byId.get(entry.id);

                if (prior && prior.path !== entry.path) {
                    records.delete(prior.path);
                    moved.push(entry);
                    changes.push({ path: entry.path, oldPath: prior.path });
                } else {
                    records.put(entry);
                    changes.push(
                        prior
                            ? { path: entry.path, content: entry }
                            : { path: entry.path }
                    );
                }
            }

            for (const entry of moved) {
                records.add(entry);
            }

            for (const [index, { entry }] of updates.entries()) {
                const request = bytes.put(values[index], entry.id);

                request.onerror = (): void => {
                    failure.error ??= request.error;
                };
            }
        } catch (error) {
            // A request can throw before IndexedDB receives it. Roll back earlier requests.
            tx.abort();
            await tx.done.catch(() => undefined);

            throw error;
        }

        await tx.done.catch((error: unknown) => {
            throw failure.error ?? error;
        });

        return { changed, changes };
    }

    private async checkBlobStorage(): Promise<boolean> {
        // WebKit's private store accepts byte arrays but can reject even an empty Blob.
        // Keep the probe and its cleanup in one transaction, separate from user data.
        const tx = this.db.transaction("bytes", "readwrite");
        const bytes = unwrap(tx).objectStore("bytes");
        let accepted = false;

        try {
            const key = "blob-support";
            const probe = bytes.put(new Blob(["."]), key);

            probe.onsuccess = (): void => {
                accepted = true;
                bytes.delete(key);
            };

            probe.onerror = (event): void => {
                event.preventDefault();
                event.stopPropagation();
            };

            await tx.done;
        } catch {
            return false;
        }

        return accepted;
    }
}
