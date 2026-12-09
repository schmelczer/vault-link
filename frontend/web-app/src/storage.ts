import { openDB, unwrap, type DBSchema, type IDBPDatabase } from "idb";
import {
    FileKind,
    LocalChangesDuringReconciliation,
    type FileSystemOperations,
    type FileStat,
    appendSuffix,
    pathsConflict,
    type FileSnapshot,
    type StoredClient,
    type MetadataPersistenceProvider
} from "sync-client";
import {
    decodeNote,
    folderOf,
    folderChain,
    conflictsWithFolder,
    basename,
    isNote,
    validatePath
} from "./files";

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
            ? new Uint8Array(
                  content.buffer,
                  content.byteOffset,
                  content.byteLength
              )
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
    folders: { key: string; value: string };
}
type Change = { path: string; oldPath?: string; content?: Entry };
type Origin = "local" | "engine";
type ContentUpdate = { entry: Entry; blob: Blob };
type FolderChanges = { add: string[]; remove: string[] };

export class Vault implements FileSystemOperations {
    private entries = new Map<string, Entry>();
    private explicitFolders = new Set<string>();
    private tail = Promise.resolve();
    private byId = new Map<string, Entry>();
    private totalBytes = 0;
    private supportsBlobs?: boolean;
    onChange?: (changes: Change[], origin: Origin | "metadata") => void;

    private index(entry: Entry) {
        const prior = this.byId.get(entry.id);
        if (prior && prior.path !== entry.path) this.entries.delete(prior.path);
        this.totalBytes += entry.size - (prior?.size ?? 0);
        this.entries.set(entry.path, entry);
        this.byId.set(entry.id, entry);
    }

    entry(id: string) {
        return this.byId.get(id);
    }

    private constructor(private db: IDBPDatabase<Schema>) {}

    static async open(name = "vaultlink-web-v1") {
        const db = await openDB<Schema>(name, 2, {
            upgrade(db, oldVersion) {
                if (oldVersion < 1) {
                    db.createObjectStore("entries", { keyPath: "path" });
                    db.createObjectStore("bytes");
                    db.createObjectStore("client");
                }
                db.createObjectStore("folders");
            }
        });
        const vault = new Vault(db);
        for (const entry of await db.getAll("entries")) vault.index(entry);
        vault.explicitFolders = new Set(await db.getAllKeys("folders"));
        return vault;
    }

    get files() {
        return [...this.entries.values()];
    }
    get folders() {
        const paths = new Set(this.explicitFolders);
        for (const path of this.entries.keys()) {
            for (
                let dir = folderOf(path);
                dir && !paths.has(dir);
                dir = folderOf(dir)
            )
                paths.add(dir);
        }
        return [...paths].sort((a, b) => a.localeCompare(b));
    }
    get used() {
        return this.totalBytes;
    }
    get persistence(): MetadataPersistenceProvider {
        return {
            load: async () => {
                const stored = await this.db.get("client", "metadata");
                // Older clients recorded a content revision but no stable local identity.
                // Backfill only materialized documents whose saved revision still matches.
                const legacy = Object.values(stored?.sync?.docs ?? {}).filter(
                    (doc) =>
                        doc.localId === undefined &&
                        doc.fingerprint !== undefined &&
                        doc.observedHash !== undefined
                );
                if (legacy.length) {
                    const byRevision = new Map(
                        this.files.map((entry) => [entry.revision, entry.id])
                    );
                    let changed = false;
                    for (const doc of legacy) {
                        const id =
                            doc.fingerprint && byRevision.get(doc.fingerprint);
                        if (id) {
                            doc.localId = id;
                            changed = true;
                        }
                    }
                    if (changed && stored)
                        await this.db.put("client", stored, "metadata");
                }
                // IndexedDB enforces capacity, including for vaults with an older file size setting.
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

    async listFilesRecursively(
        root = "",
        skip?: (path: string) => boolean,
        observe?: (path: string, stat: FileStat) => void
    ) {
        await this.tail;
        const paths: string[] = [];
        for (const file of this.entries.values()) {
            if (
                (root && !file.path.startsWith(root + "/")) ||
                skip?.(file.path)
            )
                continue;
            paths.push(file.path);
            observe?.(file.path, this.fileStat(file));
        }
        return paths;
    }

    private fileStat(file: Entry) {
        return {
            kind: FileKind.File,
            size: file.size,
            fingerprint: file.revision,
            localId: file.id
        };
    }

    async stat(path: string) {
        await this.tail;
        const file = this.entries.get(path);
        if (file) return this.fileStat(file);
        if (this.explicitFolders.has(path) || this.hasChildren(path))
            return { kind: FileKind.Directory, size: 0 };
        return undefined;
    }

    private hasChildren(path: string) {
        return this.files.some((file) => file.path.startsWith(path + "/"));
    }

    async findPathCollision(path: string) {
        await this.tail;
        for (const other of this.entries.keys())
            if (pathsConflict(path, other)) return other;
        for (const folder of this.explicitFolders)
            if (conflictsWithFolder(path, folder)) return folder;
        return undefined;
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
            const entry = this.entry(id);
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
        if (!bytes)
            throw new Error(`Missing stored content for “${file.path}”.`);
        return asBlob(bytes);
    }

    async createDirectory(path: string) {
        await this.tail;
        // Sync creates directories implicitly through the files it writes.
        const parts = path.split("/");
        while (parts.length) {
            if (this.entries.has(parts.join("/")))
                throw new Error("A file occupies this directory.");
            parts.pop();
        }
    }

    async removeEmptyDirectory(path: string) {
        await this.tail;
        return (
            !this.explicitFolders.has(path) &&
            !this.hasChildren(path) &&
            !this.entries.has(path)
        );
    }

    private async compareBytes(path: string, expected: Uint8Array | undefined) {
        const file = this.entries.get(path);
        if (!file && !expected) return;
        if (file && expected && file.size === expected.length) {
            const bytes = new Uint8Array(
                await (await this.contents(file)).arrayBuffer()
            );
            if (bytes.every((byte, i) => byte === expected[i])) return;
        }
        throw new LocalChangesDuringReconciliation(path);
    }

    private async checkBlobStorage() {
        // WebKit's private store accepts byte arrays but can reject even an empty Blob.
        // Keep the probe and its cleanup in one transaction, separate from user data.
        const tx = this.db.transaction("bytes", "readwrite");
        const bytes = unwrap(tx).objectStore("bytes");
        let accepted = false;
        try {
            const key = "blob-support";
            const probe = bytes.put(new Blob(["."]), key);
            probe.onsuccess = () => {
                accepted = true;
                bytes.delete(key);
            };
            probe.onerror = (event) => {
                event.preventDefault();
                event.stopPropagation();
            };
            await tx.done;
        } catch {
            return false;
        }
        return accepted;
    }

    private async commitFiles(
        updates: ContentUpdate[],
        changePaths?: (entries: IDBObjectStore, bytes: IDBObjectStore) => void,
        folders?: FolderChanges
    ) {
        if (updates.length)
            this.supportsBlobs ??= await this.checkBlobStorage();
        const values: (Blob | Uint8Array)[] = [];
        for (const { blob } of updates) {
            values.push(
                this.supportsBlobs
                    ? blob
                    : new Uint8Array(await blob.arrayBuffer())
            );
        }
        const tx = this.db.transaction(
            folders ? ["entries", "bytes", "folders"] : ["entries", "bytes"],
            "readwrite"
        );
        const native = unwrap(tx);
        const entries = native.objectStore("entries"),
            bytes = native.objectStore("bytes");
        let contentError: DOMException | null = null;
        try {
            if (folders) {
                const store = native.objectStore("folders");
                for (const path of folders.remove) store.delete(path);
                for (const path of folders.add) store.put(path, path);
            }
            changePaths?.(entries, bytes);
            for (const [index, { entry }] of updates.entries()) {
                entries.put(entry);
                const request = bytes.put(values[index], entry.id);
                request.onerror = () => {
                    contentError ??= request.error;
                };
            }
        } catch (error) {
            // A request can throw before IndexedDB receives it. Roll back earlier requests.
            tx.abort();
            await tx.done.catch(() => {});
            throw error;
        }
        await tx.done.catch((error) => {
            throw contentError ?? error;
        });
        if (folders) {
            for (const path of folders.remove)
                this.explicitFolders.delete(path);
            for (const path of folders.add) this.explicitFolders.add(path);
        }
    }

    private async put(
        path: string,
        content: Uint8Array | Blob,
        origin: Origin
    ) {
        const prior = this.entries.get(path);
        if (!prior)
            validatePath(path, this.entries.keys(), this.explicitFolders);
        const blob = asBlob(content);
        const entry: Entry = {
            id: prior?.id ?? crypto.randomUUID(),
            starred: prior?.starred ?? false,
            path,
            revision: crypto.randomUUID(),
            size: blob.size,
            modified: Date.now()
        };
        await this.commitFiles([{ entry, blob }]);
        this.index(entry);
        this.onChange?.([prior ? { path, content: entry } : { path }], origin);
        return entry;
    }

    write(path: string, snapshot: FileSnapshot) {
        return this.serialize(async () => {
            await this.put(path, snapshot.content, "engine");
        });
    }

    writeIfUnchanged(
        path: string,
        expected: Uint8Array | undefined,
        replacement: FileSnapshot
    ) {
        return this.serialize(async () => {
            await this.compareBytes(path, expected);
            await this.put(path, replacement.content, "engine");
        });
    }

    saveDraft(note: string, text: string) {
        return this.serialize(async () => {
            let dir = folderOf(note);
            const filename = basename(note).replace(/\.[^.]+$/u, "") + ".md";
            const paths = [...this.entries.keys()];
            const folders = [...this.explicitFolders];
            // A remote change can replace the draft's former parent with a file or a case alias.
            while (
                dir &&
                (paths.some(
                    (p) => !p.startsWith(dir + "/") && pathsConflict(dir, p)
                ) ||
                    folders.some(
                        (p) =>
                            p !== dir &&
                            !p.startsWith(dir + "/") &&
                            conflictsWithFolder(dir, p)
                    ))
            )
                dir = folderOf(dir);
            for (let n = 1; ; n++) {
                const name = appendSuffix(
                    filename,
                    n === 1 ? " (draft)" : ` (draft ${n})`
                );
                const path = dir ? dir + "/" + name : name;
                if (paths.some((other) => pathsConflict(path, other))) continue;
                if (folders.some((folder) => conflictsWithFolder(path, folder)))
                    continue;
                return this.put(path, new Blob([text]), "local");
            }
        });
    }

    create(path: string, content: Uint8Array | Blob) {
        return this.serialize(async () => {
            if (this.entries.has(path))
                throw new Error("A file with that name already exists.");
            return this.put(path, content, "local");
        });
    }

    createFolder(path: string) {
        return this.serialize(async () => {
            validatePath(path, this.entries.keys(), this.explicitFolders);
            await this.commitFiles([], undefined, {
                add: folderChain(path),
                remove: []
            });
            this.onChange?.([], "metadata");
        });
    }

    moveFolder(from: string, to: string) {
        return this.serialize(async () => {
            const folders = this.folders;
            if (!folders.includes(from))
                throw new Error("The folder has moved or was deleted.");
            if (from === to) return;
            const source = from.split("/"),
                destination = to.split("/");
            if (
                destination.length > source.length &&
                source.every((part, i) => pathsConflict(part, destination[i]))
            )
                throw new Error("A folder cannot be moved inside itself.");
            if (folders.includes(to))
                throw new Error("A folder with that name already exists.");

            const inside = (path: string) =>
                path === from || path.startsWith(from + "/");
            const newPath = (path: string) => to + path.slice(from.length);
            const paths = [...this.entries.keys()];
            validatePath(
                to,
                paths.filter((p) => !inside(p)),
                [...this.explicitFolders].filter((p) => !inside(p))
            );
            const moves = new Map<string, string>();
            for (const path of paths.filter(inside)) {
                const next = newPath(path);
                validatePath(next, []);
                moves.set(path, next);
            }
            const remove = [...this.explicitFolders].filter(inside);
            const add = [
                ...new Set([...folderChain(to), ...remove.map(newPath)])
            ];
            for (const path of add) validatePath(path, []);
            await this.moveFiles(moves, "local", { add, remove });
        });
    }

    deleteFolder(path: string) {
        return this.serialize(async () => {
            if (!this.folders.includes(path))
                throw new Error("The folder has moved or was deleted.");
            const prefix = path + "/";
            const files = this.files.filter((file) =>
                file.path.startsWith(prefix)
            );
            const remove = [...this.explicitFolders].filter(
                (p) => p === path || p.startsWith(prefix)
            );
            await this.removeFiles(files, "local", { add: [], remove });
        });
    }

    edit(id: string, expected: string, next: string) {
        return this.serialize(async () => {
            const entry = this.entry(id);
            if (!entry || entry.revision !== expected) {
                throw new Error(
                    "This note changed elsewhere. Save your draft as a new note to keep both versions."
                );
            }
            return this.put(entry.path, new Blob([next]), "local");
        });
    }

    rename(
        from: string,
        to: string,
        origin: Origin = "engine",
        expectedId?: string
    ) {
        return this.serialize(() => this.move(from, to, origin, expectedId));
    }

    renameIfUnchanged(
        from: string,
        to: string,
        expected: Pick<FileStat, "localId" | "fingerprint">
    ) {
        return this.serialize(async () => {
            const file = this.entries.get(from);
            if (
                !file ||
                (expected.localId && file.id !== expected.localId) ||
                (expected.fingerprint && file.revision !== expected.fingerprint)
            ) {
                throw new LocalChangesDuringReconciliation(from);
            }
            await this.move(from, to, "engine");
        });
    }

    private async move(
        from: string,
        to: string,
        origin: Origin,
        expectedId?: string
    ) {
        const file = this.entries.get(from);
        if (!file || (expectedId !== undefined && file.id !== expectedId))
            throw new Error("The file has moved or was deleted.");
        if (from === to) return;
        validatePath(
            to,
            [...this.entries.keys()].filter((path) => path !== from),
            this.explicitFolders
        );
        await this.moveFiles(new Map([[from, to]]), origin);
    }

    private async moveFiles(
        moves: ReadonlyMap<string, string>,
        origin: Origin,
        folders?: FolderChanges
    ) {
        const moved = Array.from(moves, ([from, path]) => ({
            ...this.entries.get(from)!,
            path
        }));
        const updates: ContentUpdate[] = [];
        if (origin === "local" && moves.size) {
            const { linksAfterMove } = await import("./links");
            for (const note of this.entries.values()) {
                if (!isNote(note.path)) continue;
                const text = decodeNote(
                    new Uint8Array(
                        await (await this.contents(note)).arrayBuffer()
                    )
                );
                if (text === undefined) continue;
                const next = linksAfterMove(text, note.path, moves);
                if (text === next) continue;
                const blob = new Blob([next]);
                updates.push({
                    entry: {
                        ...note,
                        path: moves.get(note.path) ?? note.path,
                        revision: crypto.randomUUID(),
                        modified: Date.now(),
                        size: blob.size
                    },
                    blob
                });
            }
        }
        await this.commitFiles(
            updates,
            (entries) => {
                for (const from of moves.keys()) entries.delete(from);
                for (const entry of moved) entries.add(entry);
            },
            folders
        );
        for (const entry of moved) this.index(entry);
        for (const { entry } of updates) this.index(entry);
        const changes: Change[] = Array.from(moves, ([oldPath, path]) => ({
            oldPath,
            path
        }));
        const destinations = new Set(moves.values());
        for (const { entry } of updates) {
            if (!destinations.has(entry.path))
                changes.push({ path: entry.path, content: entry });
        }
        this.onChange?.(changes, origin);
    }

    deleteFile(path: string, origin: Origin = "engine") {
        return this.serialize(() => this.remove(path, origin));
    }

    deleteIfUnchanged(path: string, expected: Uint8Array) {
        return this.serialize(async () => {
            await this.compareBytes(path, expected);
            await this.remove(path, "engine");
        });
    }

    private async remove(path: string, origin: Origin) {
        const file = this.entries.get(path);
        if (file) await this.removeFiles([file], origin);
    }

    private async removeFiles(
        files: Entry[],
        origin: Origin,
        folders?: FolderChanges
    ) {
        await this.commitFiles(
            [],
            (entries, bytes) => {
                for (const file of files) {
                    entries.delete(file.path);
                    bytes.delete(file.id);
                }
            },
            folders
        );
        for (const file of files) {
            this.entries.delete(file.path);
            this.byId.delete(file.id);
            this.totalBytes -= file.size;
        }
        this.onChange?.(
            files.map(({ path }) => ({ path })),
            origin
        );
    }

    star(path: string) {
        return this.serialize(async () => {
            const prior = this.entries.get(path);
            if (!prior) throw new Error("The file has moved or was deleted.");
            const entry = { ...prior, starred: !prior.starred };
            await this.db.put("entries", entry);
            this.index(entry);
            this.onChange?.([{ path }], "metadata");
        });
    }
}
