import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import {
    FileKind,
    LocalChangesDuringReconciliation,
    type FileSystemOperations,
    type FileSnapshot,
    type StoredClient,
    type MetadataPersistenceProvider,
    type TextWithCursors
} from "sync-client";
import { decodeNote, decoder, encoder, isNote, validatePath } from "./files";

export async function estimateStorage() {
    try {
        const estimate = await globalThis.navigator?.storage?.estimate?.();
        const { usage, quota } = estimate ?? {};
        if (
            typeof usage === "number" &&
            Number.isFinite(usage) &&
            usage >= 0 &&
            typeof quota === "number" &&
            Number.isFinite(quota) &&
            quota >= 0
        )
            return { usage, quota };
    } catch {
        // IndexedDB still enforces its quota when the estimate is unavailable.
    }
}

function asBlob(content: Uint8Array | Blob) {
    if (content instanceof Blob) return content;
    const bytes =
        content.buffer instanceof ArrayBuffer
            ? new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
            : new Uint8Array(content);
    return new Blob([bytes]);
}

export interface Entry {
    id: string;
    path: string;
    revision: string;
    modified: number;
    size: number;
    starred: boolean;
}
export interface VaultSnapshot {
    entry: Entry;
    blob: Blob;
    text?: string;
}
interface Schema extends DBSchema {
    entries: { key: string; value: Entry };
    bytes: { key: string; value: Blob | Uint8Array };
    client: { key: string; value: StoredClient };
}
type Change = { path: string; oldPath?: string };
type Origin = "local" | "engine";

export class Vault implements FileSystemOperations {
    private entries = new Map<string, Entry>();
    private tail = Promise.resolve();
    // The engine lists the vault at the start of each reconciliation pass. Protect
    // subsequent deletes and binary replacements against edits made after that scan.
    private scanned?: Map<string, string>;
    onChange?: (change: Change, origin: Origin) => void;

    private constructor(private db: IDBPDatabase<Schema>) {}

    static async open(name = "vaultlink-web-v1") {
        const db = await openDB<Schema>(name, 1, {
            upgrade(db) {
                db.createObjectStore("entries", { keyPath: "path" });
                db.createObjectStore("bytes");
                db.createObjectStore("client");
            }
        });
        const vault = new Vault(db);
        for (const entry of await db.getAll("entries")) vault.entries.set(entry.path, entry);
        return vault;
    }

    get files() {
        return [...this.entries.values()];
    }
    get used() {
        return this.files.reduce((sum, file) => sum + file.size, 0);
    }
    get persistence(): MetadataPersistenceProvider {
        return {
            load: async () => {
                const stored = await this.db.get("client", "metadata");
                // The web adapter checks available space for each write, including on older vaults.
                return {
                    ...stored,
                    settings: { ...stored?.settings, maxFileSizeMB: Infinity }
                };
            },
            save: async (value) => {
                await this.db.put("client", value, "metadata");
            }
        };
    }

    private serialize<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.tail.then(operation);
        this.tail = result.then(
            () => {},
            () => {}
        );
        return result;
    }

    async checkStorageGrowth(growth: number) {
        if (growth <= 0) return;
        const estimate = await estimateStorage();
        if (estimate && growth > estimate.quota - estimate.usage)
            throw new Error("Insufficient browser storage. Free space and retry.");
    }

    async listFilesRecursively(root = "", skip?: (path: string) => boolean) {
        await this.tail;
        if (!root) this.scanned = new Map(this.files.map((file) => [file.path, file.revision]));
        return [...this.entries.keys()].filter(
            (path) => (!root || path.startsWith(root + "/")) && !skip?.(path)
        );
    }

    async stat(path: string) {
        await this.tail;
        const file = this.entries.get(path);
        if (file)
            return {
                kind: FileKind.File,
                size: file.size,
                fingerprint: file.revision
            };
        if (this.hasChildren(path)) return { kind: FileKind.Directory, size: 0 };
        return undefined;
    }

    private hasChildren(path: string) {
        return this.files.some((file) => file.path.startsWith(path + "/"));
    }

    async read(path: string) {
        await this.tail;
        const file = this.entries.get(path);
        if (!file) return undefined;
        const blob = await this.contents(file);
        return { content: new Uint8Array(await blob.arrayBuffer()) };
    }

    snapshot(id: string): Promise<VaultSnapshot | undefined> {
        return this.serialize(async () => {
            const entry = this.files.find((file) => file.id === id);
            if (!entry) return undefined;
            const blob = await this.contents(entry);
            const text = isNote(entry.path)
                ? decodeNote(new Uint8Array(await blob.arrayBuffer()))
                : undefined;
            return { entry, blob, text };
        });
    }

    private async contents(file: Entry) {
        const bytes = await this.db.get("bytes", file.id);
        if (!bytes) throw new Error(`Missing stored content for “${file.path}”.`);
        return asBlob(bytes);
    }

    async createDirectory(path: string) {
        await this.tail;
        // Directories are implicit. Check every ancestor before creating a file.
        const parts = path.split("/");
        while (parts.length) {
            if (this.entries.has(parts.join("/")))
                throw new Error("A file occupies this directory.");
            parts.pop();
        }
    }

    async removeEmptyDirectory(path: string) {
        await this.tail;
        return !this.hasChildren(path) && !this.entries.has(path);
    }

    private checkRevision(path: string, origin: Origin) {
        if (
            origin === "engine" &&
            this.scanned &&
            this.scanned.get(path) !== this.entries.get(path)?.revision
        ) {
            throw new LocalChangesDuringReconciliation(path);
        }
    }

    private async put(path: string, content: Uint8Array | Blob, origin: Origin) {
        this.checkRevision(path, origin);
        const prior = this.entries.get(path);
        if (!prior) validatePath(path, this.entries.keys());
        const size = content instanceof Blob ? content.size : content.byteLength;
        await this.checkStorageGrowth(size - (prior?.size ?? 0));
        const blob = asBlob(content);
        const entry: Entry = {
            id: prior?.id ?? crypto.randomUUID(),
            starred: prior?.starred ?? false,
            path,
            revision: crypto.randomUUID(),
            size,
            modified: Date.now()
        };
        const tx = this.db.transaction(["entries", "bytes"], "readwrite");
        await Promise.all([
            tx.objectStore("entries").put(entry),
            tx.objectStore("bytes").put(blob, entry.id),
            tx.done
        ]);
        this.entries.set(path, entry);
        if (origin === "engine") this.scanned?.set(path, entry.revision);
        this.onChange?.({ path }, origin);
        return entry;
    }

    write(path: string, snapshot: FileSnapshot) {
        return this.serialize(async () => {
            await this.put(path, snapshot.content, "engine");
        });
    }

    atomicUpdateText(path: string, updater: (current: TextWithCursors) => TextWithCursors) {
        return this.serialize(async () => {
            const file = this.entries.get(path);
            if (!file) throw new Error("The note has moved or was deleted.");
            const blob = await this.contents(file);
            const result = updater({
                text: decoder.decode(await blob.arrayBuffer()),
                cursors: []
            });
            await this.put(path, encoder.encode(result.text), "engine");
            return result.text;
        });
    }

    create(path: string, content: Uint8Array | Blob) {
        return this.serialize(async () => {
            if (this.entries.has(path)) throw new Error("A file with that name already exists.");
            return this.put(path, content, "local");
        });
    }

    edit(id: string, expected: string, next: string) {
        return this.serialize(async () => {
            const entry = this.files.find((file) => file.id === id);
            if (!entry || entry.revision !== expected) {
                throw new Error(
                    "This note changed elsewhere. Save your draft as a new note to keep both versions."
                );
            }
            return this.put(entry.path, encoder.encode(next), "local");
        });
    }

    rename(from: string, to: string, origin: Origin = "engine") {
        return this.serialize(async () => {
            this.checkRevision(from, origin);
            this.checkRevision(to, origin);
            const file = this.entries.get(from);
            if (!file) throw new Error("The file has moved or was deleted.");
            if (from === to) return;
            validatePath(
                to,
                [...this.entries.keys()].filter((path) => path !== from)
            );
            const entry = { ...file, path: to };
            const tx = this.db.transaction("entries", "readwrite");
            await Promise.all([tx.store.delete(from), tx.store.add(entry), tx.done]);
            this.entries.delete(from);
            this.entries.set(to, entry);
            if (origin === "engine") {
                this.scanned?.delete(from);
                this.scanned?.set(to, entry.revision);
            }
            this.onChange?.({ path: to, oldPath: from }, origin);
        });
    }

    deleteFile(path: string, origin: Origin = "engine") {
        return this.serialize(async () => {
            const file = this.entries.get(path);
            this.checkRevision(path, origin);
            if (!file) return;
            const tx = this.db.transaction(["entries", "bytes"], "readwrite");
            await Promise.all([
                tx.objectStore("entries").delete(path),
                tx.objectStore("bytes").delete(file.id),
                tx.done
            ]);
            this.entries.delete(path);
            if (origin === "engine") this.scanned?.delete(path);
            this.onChange?.({ path }, origin);
        });
    }

    star(path: string) {
        return this.serialize(async () => {
            const prior = this.entries.get(path);
            if (!prior) throw new Error("The file has moved or was deleted.");
            const entry = { ...prior, starred: !prior.starred };
            await this.db.put("entries", entry);
            this.entries.set(path, entry);
            this.onChange?.({ path }, "engine");
        });
    }
}
