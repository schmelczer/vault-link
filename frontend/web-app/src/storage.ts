import type { LinkIndex } from "./links";
import type { WikiIndex } from "./wiki-index";
import { PropertyIndex } from "./property-index";
import { openDB, unwrap, type DBSchema, type IDBPDatabase } from "idb";
import {
    FileKind,
    LocalChangesDuringReconciliation,
    PortablePathIndex,
    type FileListing,
    type FileListOptions,
    type FileStat,
    type FolderChanges,
    suggestPath,
    validatePath,
    type FileSnapshot,
    type StoredClient,
    type MetadataPersistenceProvider,
    type RecordPublication
} from "sync-client";
import {
    decodeNote,
    folderOf,
    inFolder,
    folderChain,
    basename,
    isNote,
    mimeFor
} from "./files";

export async function estimateStorage(): Promise<
    { usage: number; quota: number } | undefined
> {
    try {
        const estimate = await navigator.storage.estimate();
        const { usage, quota } = estimate;

        if (
            typeof usage === "number" &&
            Number.isFinite(usage) &&
            usage >= 0 &&
            typeof quota === "number" &&
            Number.isFinite(quota) &&
            quota >= 0
        ) {
            return { usage, quota };
        }
    } catch {
        // IndexedDB still enforces its quota when the estimate is unavailable.
    }

    return undefined;
}

// WebKit can store byte arrays instead of blobs. Read those directly.
async function asBytes(content: Uint8Array | Blob): Promise<Uint8Array> {
    return content instanceof Uint8Array
        ? content
        : new Uint8Array(await content.arrayBuffer());
}

function asBlob(content: Uint8Array | Blob, type?: string): Blob {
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

export interface Entry {
    id: string;
    path: string;
    revision: string;
    publicationId?: string;
    modified: number;
    size: number;
    starred: boolean;
}

export interface VaultSnapshot {
    entry: Entry;
    blob: Blob;
    text: string | undefined;
}

export interface Schema extends DBSchema {
    entries: { key: string; value: Entry };
    bytes: { key: string; value: Blob | Uint8Array };
    client: { key: string; value: StoredClient };
    folders: { key: string; value: string };
}

export interface UndoAction {
    folderMove?: { from: string; to: string };
    message: string;
    run: () => Promise<void>;
}

function describe(files: Entry[]): string {
    return files.length === 1 && files[0]
        ? basename(files[0].path)
        : files.length + " files";
}

export interface Change {
    path: string;
    oldPath?: string;
    content?: Entry;
}

type Origin = "local" | "engine";

interface ContentUpdate {
    entry: Entry;
    blob: Blob;
}

export interface FolderSnapshot {
    path: string;
    files: Entry[];
    folders: string[];
}

export class Vault {
    public readonly properties = new PropertyIndex(this);
    public onUndo?: (action: UndoAction) => void;
    public onChange?: (changes: Change[], origin: Origin | "metadata") => void;

    private readonly entries = new Map<string, Entry>();
    private readonly filePaths = new PortablePathIndex("file");
    private readonly folderPaths = new PortablePathIndex("folder");
    private explicitFolders = new Set<string>();
    private tail = Promise.resolve();
    private closed = false;
    private readonly byId = new Map<string, Entry>();
    private totalBytes = 0;
    private supportsBlobs?: boolean;
    private links?: LinkIndex;

    private constructor(private readonly db: IDBPDatabase<Schema>) {}

    public get files(): Entry[] {
        return [...this.entries.values()];
    }

    public get folders(): string[] {
        const paths = new Set(this.explicitFolders);

        for (const path of this.entries.keys()) {
            for (
                let dir = folderOf(path);
                dir && !paths.has(dir);
                dir = folderOf(dir)
            ) {
                paths.add(dir);
            }
        }

        return [...paths].sort((a, b) => a.localeCompare(b));
    }

    public get used(): number {
        return this.totalBytes;
    }

    public get persistence(): MetadataPersistenceProvider {
        return {
            load: async (): Promise<StoredClient> => {
                const stored = await this.db.get("client", "metadata");

                // IndexedDB enforces capacity for this vault.
                return {
                    ...stored,
                    settings: { ...stored?.settings, maxFileSizeMB: Infinity }
                };
            },
            save: async (value): Promise<void> => {
                await this.db.put("client", value, "metadata");
            }
        };
    }

    public static async open(name = "vaultlink-web"): Promise<Vault> {
        const db = await openDB<Schema>(name, 1, {
            upgrade(database) {
                database.createObjectStore("entries", { keyPath: "path" });
                database.createObjectStore("bytes");
                database.createObjectStore("client");
                database.createObjectStore("folders");
            }
        });

        const vault = new Vault(db);

        for (const entry of await db.getAll("entries")) {
            vault.index(entry);
        }

        vault.explicitFolders = new Set(await db.getAllKeys("folders"));
        for (const path of vault.explicitFolders) {
            vault.folderPaths.add(path);
        }

        return vault;
    }

    public async close(): Promise<void> {
        this.closed = true;
        await this.tail;

        delete this.onChange;
        delete this.onUndo;
        this.db.close();
    }

    public entry(id: string): Entry | undefined {
        return this.byId.get(id);
    }

    public entryAtPath(path: string): Entry | undefined {
        return this.entries.get(path);
    }

    public async backlinks(
        target: Entry,
        files: Entry[],
        wiki: WikiIndex,
        signal: AbortSignal
    ): Promise<Entry[]> {
        const links = await this.linkIndex();
        return links.find(target, files, wiki, signal);
    }

    public async listFilesRecursively({
        root = "",
        skip
    }: FileListOptions = {}): Promise<FileListing> {
        await this.tail;

        const files: FileListing["files"] = [];

        for (const file of this.entries.values()) {
            if (
                (root && !file.path.startsWith(root + "/")) ||
                (skip?.(file.path) ?? false)
            ) {
                continue;
            }

            files.push({ path: file.path, stat: this.fileStat(file) });
        }

        return { files, blocked: [] };
    }

    public async stat(path: string): Promise<FileStat | undefined> {
        await this.tail;

        const file = this.entries.get(path);
        if (file) {
            return this.fileStat(file);
        }

        if (this.hasFolder(path)) {
            return { kind: FileKind.Directory, size: 0 };
        }

        return undefined;
    }

    public async listPortablePaths(path: string): Promise<{
        files: Iterable<string>;
        folders: Iterable<string>;
    }> {
        await this.tail;

        return {
            files: this.filePaths.candidates(path),
            folders: this.folderPaths.candidates(path)
        };
    }

    public async read(path: string): Promise<FileSnapshot | undefined> {
        await this.tail;

        const file = this.entries.get(path);
        if (!file) {
            return undefined;
        }

        return { content: await asBytes(await this.contents(file)) };
    }

    public async readText(
        id: string,
        revision: string
    ): Promise<string | undefined> {
        return this.serialize(async () => {
            const entry = this.entry(id);
            if (entry?.revision !== revision) {
                return;
            }

            return decodeNote(await asBytes(await this.contents(entry)));
        });
    }

    public async snapshot(id: string): Promise<VaultSnapshot | undefined> {
        return this.serialize(async () => {
            const entry = this.entry(id);
            if (!entry) {
                return undefined;
            }

            const content = await this.contents(entry);
            const blob = asBlob(content, mimeFor(entry.path));
            const text = isNote(entry.path)
                ? decodeNote(await asBytes(content))
                : undefined;

            return { entry, blob, text };
        });
    }

    public async createDirectory(path: string): Promise<void> {
        await this.tail;

        // Sync creates directories implicitly through the files it writes.
        const parts = path.split("/");

        while (parts.length) {
            if (this.entries.has(parts.join("/"))) {
                throw new Error("A file occupies this directory.");
            }

            parts.pop();
        }
    }

    public async removeEmptyDirectory(path: string): Promise<boolean> {
        await this.tail;

        return !this.hasFolder(path) && !this.entries.has(path);
    }

    public async write(path: string, snapshot: FileSnapshot): Promise<void> {
        return this.serialize(async () => {
            await this.put(path, snapshot.content, "engine");
        });
    }

    public async writeIfUnchanged(
        path: string,
        expected: Uint8Array | undefined,
        replacement: FileSnapshot,
        folders?: FolderChanges,
        recordPublication?: RecordPublication
    ): Promise<FileStat> {
        return this.serialize(async () => {
            await this.compareBytes(path, expected);

            const entry = await this.put(
                path,
                replacement.content,
                "engine",
                folders,
                recordPublication
            );
            return this.fileStat(entry);
        });
    }

    public suggestPath(
        path: string,
        suffix: string | ((attempt: number) => string) = ""
    ): string {
        return suggestPath(
            path,
            this.entries.keys(),
            this.explicitFolders,
            suffix
        );
    }

    public async saveDraft(note: string, text: string): Promise<Entry> {
        return this.serialize(async () => {
            const filename = basename(note).replace(/\.[^.]+$/u, "") + ".md";
            const path = this.suggestPath(
                inFolder(folderOf(note), filename),
                (n) => (n === 1 ? " (draft)" : ` (draft ${n})`)
            );

            return this.put(path, new Blob([text]), "local");
        });
    }

    public async create(
        path: string,
        content: Uint8Array | Blob
    ): Promise<Entry> {
        return this.serialize(async () => {
            if (this.entries.has(path)) {
                throw new Error("A file with that name already exists.");
            }

            return this.put(path, content, "local");
        });
    }

    /** Commit a bounded batch together. The importer retries individual files on failure. */
    public async createBatch(
        files: { path: string; blob: Blob }[]
    ): Promise<Entry[]> {
        return this.serialize(async () => {
            const paths = new Set(this.entries.keys());

            const updates = files.map(({ path, blob }) => {
                validatePath(path, paths, this.explicitFolders);
                paths.add(path);

                return { entry: this.nextEntry(path, blob), blob };
            });

            await this.commitFiles("local", { updates });

            return updates.map(({ entry }) => entry);
        });
    }

    public async createFolder(path: string): Promise<void> {
        return this.serialize(async () => {
            validatePath(path, this.entries.keys(), this.explicitFolders);

            const created = folderChain(path).filter(
                (dir) => !this.explicitFolders.has(dir)
            );

            await this.commitFiles("metadata", {
                folders: { add: created, remove: [] }
            });

            this.onUndo?.({
                message: "Created folder " + basename(path),
                run: async () =>
                    this.serialize(async () => {
                        const snapshot = this.folderSnapshot(path);

                        if (
                            snapshot.files.length ||
                            snapshot.folders.length !== 1 ||
                            !this.explicitFolders.has(path)
                        ) {
                            throw new Error(
                                "This folder changed. Review its contents before deleting it."
                            );
                        }

                        await this.commitFiles("metadata", {
                            folders: { remove: created, add: [] }
                        });
                    })
            });
        });
    }

    public async moveSelection(files: Entry[], folder: string): Promise<void> {
        return this.serialize(async () => {
            this.checkSelection(files);

            if (folder && !this.hasFolder(folder)) {
                throw new Error(
                    "The destination folder has moved or was deleted."
                );
            }

            const moves = new Map<string, string>();
            const paths = new Set(this.entries.keys());

            for (const file of files) {
                const next = inFolder(folder, basename(file.path));
                if (next !== file.path) {
                    validatePath(next, paths, this.explicitFolders);
                    paths.add(next);
                    moves.set(file.path, next);
                }
            }

            if (moves.size) {
                await this.moveFiles(moves, "local");
            }
        });
    }

    public async deleteSelection(files: Entry[], record = true): Promise<void> {
        return this.serialize(async () => {
            this.checkSelection(files);
            await this.removeFiles(files, "local", undefined, record);
        });
    }

    public async moveFolder(from: string, to: string): Promise<void> {
        return this.serialize(async () => {
            if (!this.hasFolder(from)) {
                throw new Error("The folder has moved or was deleted.");
            }

            if (from === to) {
                return;
            }

            if (this.hasFolder(to)) {
                throw new Error("A folder with that name already exists.");
            }

            const inside = (path: string): boolean =>
                path === from || path.startsWith(from + "/");

            const newPath = (path: string): string =>
                to + path.slice(from.length);

            const paths = [...this.entries.keys()];

            validatePath(to, paths, this.explicitFolders, from);

            const moves = new Map<string, string>();

            for (const path of paths.filter(inside)) {
                const next = newPath(path);
                validatePath(next);
                moves.set(path, next);
            }

            const remove = [...this.explicitFolders].filter(inside);
            const add = [
                ...new Set([...folderChain(to), ...remove.map(newPath)])
            ];

            for (const path of add) {
                validatePath(path);
            }

            await this.moveFiles(moves, "local", { add, remove }, { from, to });
        });
    }

    public folderSnapshot(path: string): FolderSnapshot {
        const prefix = path + "/";

        return {
            path,
            files: this.files.filter((file) => file.path.startsWith(prefix)),
            folders: this.folders.filter(
                (dir) => dir === path || dir.startsWith(prefix)
            )
        };
    }

    public async deleteFolder(
        path: string,
        expected = this.folderSnapshot(path)
    ): Promise<void> {
        return this.serialize(async () => {
            const { files, folders } = this.folderSnapshot(path);

            if (
                !folders.length ||
                path !== expected.path ||
                files.length !== expected.files.length ||
                folders.length !== expected.folders.length ||
                folders.some((dir, i) => dir !== expected.folders[i]) ||
                expected.files.some((file) => !this.matches(file))
            ) {
                throw new Error(
                    "The folder changed. Review its contents before deleting it."
                );
            }

            await this.removeFiles(
                files,
                "local",
                {
                    add: [],
                    remove: folders
                },
                true,
                path
            );
        });
    }

    public async edit(
        id: string,
        expected: string,
        next: string | Blob
    ): Promise<Entry> {
        return this.serialize(async () => {
            const entry = this.entry(id);
            if (entry?.revision !== expected) {
                throw new Error(
                    "This note changed elsewhere. Save your draft as a new note to keep both versions."
                );
            }

            return this.put(
                entry.path,
                typeof next === "string" ? new Blob([next]) : next,
                "local"
            );
        });
    }

    public async rename(
        from: string,
        to: string,
        origin: Origin = "engine",
        expectedId?: string
    ): Promise<void> {
        return this.serialize(async () =>
            this.move(from, to, origin, expectedId)
        );
    }

    public async renameIfUnchanged(
        from: string,
        to: string,
        expected: Pick<FileStat, "localId" | "fingerprint">,
        folders?: FolderChanges
    ): Promise<FileStat | undefined> {
        return this.serialize(async () => {
            const file = this.entries.get(from);

            if (
                !file ||
                ((expected.localId ?? "") && file.id !== expected.localId) ||
                ((expected.fingerprint ?? "") &&
                    file.revision !== expected.fingerprint)
            ) {
                throw new LocalChangesDuringReconciliation(from);
            }

            await this.move(from, to, "engine", file.id, folders);

            // An engine move preserves the revision. Only a verified revision can reuse the hash.
            return expected.fingerprint === file.revision
                ? this.fileStat(file)
                : undefined;
        });
    }

    public async deleteFile(
        path: string,
        origin: Origin = "engine",
        expected = this.entries.get(path)
    ): Promise<void> {
        return this.serialize(async () => {
            if (
                origin === "local" &&
                (expected?.path !== path || !this.matches(expected))
            ) {
                throw new Error(
                    "The file changed. Review it before deleting it."
                );
            }

            await this.remove(path, origin);
        });
    }

    public async deleteIfUnchanged(
        path: string,
        expected: Uint8Array
    ): Promise<void> {
        return this.serialize(async () => {
            await this.compareBytes(path, expected);
            await this.remove(path, "engine");
        });
    }

    public async star(path: string): Promise<void> {
        const file = this.existing(path);

        return this.starSelection([file], !file.starred);
    }

    public async starSelection(
        files: Entry[],
        starred: boolean
    ): Promise<void> {
        return this.serialize(async () => {
            this.checkSelection(files);

            const changes = files
                .map((file) => this.existing(file.path))
                .filter((file) => (starred ? !file.starred : file.starred))
                .map((file) => ({ ...file, starred }));

            if (!changes.length) {
                return;
            }

            await this.commitFiles("metadata", { entries: changes });

            this.onUndo?.({
                message:
                    (starred ? "Starred " : "Unstarred ") + describe(changes),
                run: async () =>
                    this.serialize(async () => {
                        this.checkSelection(changes);

                        await this.commitFiles("metadata", {
                            entries: changes.map((file) => ({
                                ...file,
                                starred: !starred
                            }))
                        });
                    })
            });
        });
    }

    private checkSelection(files: Entry[]): void {
        if (!files.length || files.some((file) => !this.matches(file))) {
            throw new Error(
                "The selection changed. Review the files and try again."
            );
        }
    }

    private existing(path: string, expectedId?: string): Entry {
        const file = this.entries.get(path);

        if (!file || (expectedId !== undefined && file.id !== expectedId)) {
            throw new Error("The file has moved or was deleted.");
        }

        return file;
    }

    private validateDestination(
        path: string,
        origin: Origin,
        changes?: FolderChanges,
        from?: string
    ): void {
        // A local edit may have changed the folder records since sync chose this path.
        const paths = new Set(this.filePaths.candidates(path));
        if (from !== undefined) {
            paths.delete(from);
        }

        const folders = new Set(this.folderPaths.candidates(path));
        if (changes) {
            for (const oldPath of changes.remove) {
                if (!folders.delete(oldPath)) {
                    throw new LocalChangesDuringReconciliation(path);
                }
            }

            for (const newPath of changes.add) {
                folders.add(newPath);
            }
        }

        try {
            validatePath(path, paths, folders);
        } catch (error) {
            if (origin === "engine") {
                throw new LocalChangesDuringReconciliation(path);
            }

            throw error;
        }
    }

    private matches(expected: Entry): boolean {
        const file = this.entries.get(expected.path);
        return file?.id === expected.id && file.revision === expected.revision;
    }

    private async linkIndex(): Promise<LinkIndex> {
        // Keep the Markdown parser in the lazy editor bundle.
        const { LinkIndex } = await import("./links");
        return (this.links ??= new LinkIndex(this));
    }

    private index(entry: Entry): void {
        const prior = this.byId.get(entry.id);

        if (
            prior &&
            (prior.path !== entry.path || prior.revision !== entry.revision)
        ) {
            this.links?.forget(prior.path);
        }

        if (prior?.path !== entry.path) {
            this.filePaths.add(entry.path);
        }

        this.totalBytes += entry.size - (prior?.size ?? 0);
        this.entries.set(entry.path, entry);
        this.byId.set(entry.id, entry);
    }

    private async serialize<T>(operation: () => Promise<T>): Promise<T> {
        if (this.closed) {
            throw new Error("This workspace is active in another tab.");
        }

        const result = this.tail.then(operation);

        this.tail = result.then(
            () => undefined,
            () => undefined
        );

        return result;
    }

    private fileStat(file: Entry): FileStat {
        return {
            kind: FileKind.File,
            size: file.size,
            fingerprint: file.revision,
            ...(file.publicationId !== undefined && {
                publicationId: file.publicationId
            }),
            localId: file.id
        };
    }

    private hasFolder(path: string): boolean {
        return this.explicitFolders.has(path) || this.hasChildren(path);
    }

    private hasChildren(
        path: string,
        except?: ReadonlyMap<string, string>
    ): boolean {
        const prefix = path + "/";

        for (const file of this.entries.keys()) {
            if (file.startsWith(prefix) && except?.has(file) !== true) {
                return true;
            }
        }

        return false;
    }

    private async contents(file: Entry): Promise<Blob | Uint8Array> {
        const bytes = await this.db.get("bytes", file.id);
        if (!bytes) {
            throw new Error(`Missing stored content for “${file.path}”.`);
        }

        return bytes;
    }

    private async compareBytes(
        path: string,
        expected: Uint8Array | undefined
    ): Promise<void> {
        const file = this.entries.get(path);
        if (!file && !expected) {
            return;
        }

        if (file && file.size === expected?.length) {
            const bytes = await asBytes(await this.contents(file));

            if (bytes.every((byte, i) => byte === expected[i])) {
                return;
            }
        }

        throw new LocalChangesDuringReconciliation(path);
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

    private async commitFiles(
        origin: Origin | "metadata",
        {
            entries = [],
            updates = [],
            removed = [],
            folders
        }: {
            entries?: Entry[];
            updates?: ContentUpdate[];
            removed?: Entry[];
            folders?: FolderChanges | undefined;
        }
    ): Promise<void> {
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

        if (folders) {
            for (const path of folders.remove) {
                this.explicitFolders.delete(path);
                this.folderPaths.delete(path);
            }

            for (const path of folders.add) {
                this.explicitFolders.add(path);
                this.folderPaths.add(path);
            }
        }

        // Vacate all old spellings before indexing a batch of folder moves.
        for (const { oldPath } of changes) {
            if (oldPath !== undefined) {
                this.entries.delete(oldPath);
                this.filePaths.delete(oldPath);
            }
        }

        for (const file of removed) {
            this.links?.forget(file.path);
            this.properties.forget(file.id);
            this.entries.delete(file.path);
            this.filePaths.delete(file.path);
            this.byId.delete(file.id);
            this.totalBytes -= file.size;
        }

        for (const entry of changed.values()) {
            this.index(entry);
        }

        this.onChange?.(changes, origin);
    }

    private nextEntry(path: string, blob: Blob, prior?: Entry): Entry {
        return {
            id: prior?.id ?? crypto.randomUUID(),
            ...(prior?.publicationId !== undefined && {
                publicationId: prior.publicationId
            }),
            starred: prior?.starred ?? false,
            path,
            revision: crypto.randomUUID(),
            size: blob.size,
            modified: Date.now()
        };
    }

    private async put(
        path: string,
        content: Uint8Array | Blob,
        origin: Origin,
        folders?: FolderChanges,
        recordPublication?: RecordPublication
    ): Promise<Entry> {
        const prior = this.entries.get(path);
        if (!prior) {
            this.validateDestination(path, origin, folders);
        }

        const blob = asBlob(content);
        const entry = this.nextEntry(path, blob, prior);

        if (recordPublication) {
            entry.publicationId = entry.revision;
            await recordPublication(entry.publicationId);
        }

        await this.commitFiles(origin, { updates: [{ entry, blob }], folders });

        return entry;
    }

    private async move(
        from: string,
        to: string,
        origin: Origin,
        expectedId?: string,
        folders?: FolderChanges
    ): Promise<void> {
        this.existing(from, expectedId);

        if (from === to) {
            return;
        }

        this.validateDestination(to, origin, folders, from);

        await this.moveFiles(new Map([[from, to]]), origin, folders);
    }

    private async moveFiles(
        moves: ReadonlyMap<string, string>,
        origin: Origin,
        folders?: FolderChanges,
        folder?: { from: string; to: string },
        restoreLinks?: ReadonlyMap<string, { revision: string; blob: Blob }>
    ): Promise<void> {
        // Invert only the folder records this operation actually changed.
        const inverse = folders && {
            remove: folders.add.filter(
                (path) => !this.explicitFolders.has(path)
            ),
            add: folders.remove.filter((path) => this.explicitFolders.has(path))
        };

        const moved = Array.from(moves, ([from, path]) => ({
            ...this.existing(from),
            path
        }));

        const originals = new Map<string, { revision: string; blob: Blob }>();
        let updates: ContentUpdate[] = [];

        if (origin === "local" && moves.size) {
            const links = await this.linkIndex();

            updates = await links.plan(
                this.entries,
                moves,
                async (entry) => asBlob(await this.contents(entry)),
                (blob, entry) => {
                    originals.set(entry.id, { blob, revision: entry.revision });
                }
            );

            // Restore the exact link spelling for unchanged notes. Recalculate
            // links against the latest text of notes edited since the move.
            if (restoreLinks) {
                const planned = new Map(
                    updates.map((update) => [update.entry.id, update])
                );

                for (const [id, original] of restoreLinks) {
                    const current = this.entry(id);
                    if (current?.revision !== original.revision) {
                        continue;
                    }

                    // A link may no longer resolve or need rewriting in the
                    // reverse direction. Undo still owns this exact revision.
                    planned.set(id, {
                        entry: {
                            ...current,
                            path: moves.get(current.path) ?? current.path,
                            revision: crypto.randomUUID(),
                            modified: Date.now(),
                            size: original.blob.size
                        },
                        blob: original.blob
                    });
                }

                updates = [...planned.values()];
            }
        }

        await this.commitFiles(origin, { entries: moved, updates, folders });

        if (!restoreLinks && origin === "local" && this.onUndo) {
            const after = moved.map((file) => this.existing(file.path));
            const reverse = new Map(
                Array.from(moves, ([from, to]) => [to, from])
            );
            const first = moves.entries().next().value;
            const path = folder?.to ?? first?.[1];
            const source = folder?.from ?? first?.[0];
            if (path === undefined || source === undefined) {
                return;
            }

            const name = folder ? basename(path) : describe(after);
            const destination = folderOf(path) || "Files";
            const renamed = folderOf(source) === folderOf(path);

            this.onUndo({
                ...(folder && { folderMove: folder }),
                message: renamed
                    ? "Renamed to " + name
                    : "Moved " + name + " to " + destination,
                run: async () =>
                    this.serialize(async () => {
                        if (after.length) {
                            this.checkSelection(after);
                        }

                        if (
                            folder &&
                            (!this.hasFolder(folder.to) ||
                                this.hasFolder(folder.from) ||
                                this.hasChildren(folder.to, reverse) ||
                                [...this.explicitFolders].some(
                                    (dir) =>
                                        dir.startsWith(folder.to + "/") &&
                                        inverse?.remove.includes(dir) !== true
                                ))
                        ) {
                            throw new Error(
                                "The folder changed. Undo would affect other items."
                            );
                        }

                        const paths = [...this.entries.keys()].filter(
                            (p) => !reverse.has(p)
                        );
                        const dirs = new Set(this.explicitFolders);

                        for (const dir of inverse?.remove ?? []) {
                            dirs.delete(dir);
                        }

                        for (const dir of inverse?.add ?? []) {
                            validatePath(dir, paths, dirs);
                        }

                        for (const target of reverse.values()) {
                            validatePath(target, paths, dirs);
                        }

                        await this.moveFiles(
                            reverse,
                            "local",
                            inverse,
                            undefined,
                            originals
                        );
                    })
            });
        }
    }

    private async remove(path: string, origin: Origin): Promise<void> {
        const file = this.entries.get(path);
        if (file) {
            await this.removeFiles([file], origin);
        }
    }

    private async removeFiles(
        files: Entry[],
        origin: Origin,
        folders?: FolderChanges,
        record = true,
        folder?: string
    ): Promise<void> {
        const deleted: ContentUpdate[] = [];
        const restore =
            folders?.remove.filter((p) => this.explicitFolders.has(p)) ?? [];

        if (origin === "local" && this.onUndo && record) {
            for (const entry of files) {
                deleted.push({
                    entry: this.existing(entry.path),
                    blob: asBlob(await this.contents(entry))
                });
            }
        }

        await this.commitFiles(origin, { removed: files, folders });

        if (origin === "local" && record) {
            this.onUndo?.({
                message:
                    "Deleted " +
                    (folder !== undefined ? basename(folder) : describe(files)),
                run: async () =>
                    this.serialize(async () => {
                        if (folder !== undefined && this.hasFolder(folder)) {
                            throw new Error(
                                "A folder with that name now exists."
                            );
                        }

                        for (const path of restore) {
                            validatePath(
                                path,
                                this.entries.keys(),
                                this.explicitFolders
                            );
                        }

                        for (const { entry } of deleted) {
                            if (this.byId.has(entry.id)) {
                                throw new Error("This file already exists.");
                            }

                            validatePath(
                                entry.path,
                                this.entries.keys(),
                                this.explicitFolders
                            );
                        }

                        await this.commitFiles("local", {
                            updates: deleted,
                            folders: { add: restore, remove: [] }
                        });
                    })
            });
        }
    }
}
