import type { LinkIndex } from "./links";
import type { WikiIndex } from "./wiki-index";
import { PropertyIndex } from "./property-index";
import { indexedPersistence } from "./checkpoint";
import type { IDBPDatabase } from "idb";
import {
    asBlob,
    asBytes,
    openDatabase,
    recoveryBin,
    FileStore,
    type Entry,
    type Schema,
    type Change
} from "./vault-database";
import {
    type RecoveryBin,
    SyncError,
    type FileListing,
    type FileListOptions,
    type FileStat,
    type FolderChanges,
    suggestPath,
    tryDecodeText,
    validatePath,
    type FileSnapshot,
    type MetadataPersistenceProvider,
    type RecordPublication
} from "sync-client";
import {
    folderOf,
    inFolder,
    folderChain,
    basename,
    isNote,
    mimeFor
} from "./files";
import {
    planSelection,
    planFolder,
    planMove,
    type OriginalLinks
} from "./vault-moves";
import { VaultIndex, type Origin, type FolderSnapshot } from "./vault-index";
import { VaultTransactions } from "./vault-transactions";
import { VaultUndo, type UndoAction } from "./vault-undo";

export type { FolderSnapshot } from "./vault-index";
export type { UndoAction } from "./vault-undo";
export type { Change, Entry, Schema } from "./vault-database";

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

export interface VaultSnapshot {
    entry: Entry;
    blob: Blob;
    text: string | undefined;
}

export class Vault {
    public readonly recovery: RecoveryBin;
    public readonly properties = new PropertyIndex(this);
    public readonly persistence: MetadataPersistenceProvider;
    public onUndo?: (action: UndoAction) => void;
    public onChange?: (changes: Change[], origin: Origin | "metadata") => void;

    private readonly index = new VaultIndex((entry, removed) => {
        this.links?.forget(entry.path);

        if (removed) {
            this.properties.forget(entry.id);
        }
    });

    private readonly transactions: VaultTransactions;
    private readonly undo: VaultUndo;
    private readonly store: FileStore;
    private links?: LinkIndex;

    private constructor(private readonly db: IDBPDatabase<Schema>) {
        this.persistence = indexedPersistence(db);
        this.recovery = recoveryBin(db, async (path) => this.read(path));

        this.store = new FileStore(db, this.index.byId);
        this.transactions = new VaultTransactions(
            this.index,
            this.store,
            (changes, origin) => {
                this.onChange?.(changes, origin);
            }
        );
        this.undo = new VaultUndo(this.index, this.store, this.transactions);
    }

    public get files(): Entry[] {
        return this.index.files;
    }

    public get folders(): string[] {
        return this.index.folders;
    }

    public get used(): number {
        return this.index.used;
    }

    public static async open(name = "vaultlink-web"): Promise<Vault> {
        const db = await openDatabase(name);
        const vault = new Vault(db);

        vault.index.load(
            await db.getAll("entries"),
            await db.getAllKeys("folders")
        );

        return vault;
    }

    public async close(): Promise<void> {
        await this.transactions.close();

        delete this.onChange;
        delete this.onUndo;
        this.db.close();
    }

    public entry(id: string): Entry | undefined {
        return this.index.entry(id);
    }

    public entryAtPath(path: string): Entry | undefined {
        return this.index.entryAtPath(path);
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

    public async listFilesRecursively(
        options: FileListOptions = {}
    ): Promise<FileListing> {
        await this.transactions.idle;

        return this.index.listFilesRecursively(options);
    }

    public async stat(path: string): Promise<FileStat | undefined> {
        await this.transactions.idle;

        return this.index.stat(path);
    }

    public async listPortablePaths(path: string): Promise<{
        files: Iterable<string>;
        folders: Iterable<string>;
    }> {
        await this.transactions.idle;

        return this.index.listPortablePaths(path);
    }

    public async read(path: string): Promise<FileSnapshot | undefined> {
        await this.transactions.idle;

        const file = this.index.entries.get(path);
        if (!file) {
            return undefined;
        }

        return { content: await asBytes(await this.store.contents(file)) };
    }

    public async readText(
        id: string,
        revision: string
    ): Promise<string | undefined> {
        return this.transactions.run(async () => {
            const entry = this.entry(id);
            if (entry?.revision !== revision) {
                return;
            }

            return tryDecodeText(
                await asBytes(await this.store.contents(entry))
            );
        });
    }

    public async snapshot(id: string): Promise<VaultSnapshot | undefined> {
        return this.transactions.run(async () => {
            const entry = this.entry(id);
            if (!entry) {
                return undefined;
            }

            const content = await this.store.contents(entry);
            const blob = asBlob(content, mimeFor(entry.path));
            const text = isNote(entry.path)
                ? tryDecodeText(await asBytes(content))
                : undefined;

            return { entry, blob, text };
        });
    }

    public async createDirectory(path: string): Promise<void> {
        await this.transactions.idle;

        // Sync creates directories implicitly through the files it writes.
        const parts = path.split("/");

        while (parts.length) {
            if (this.index.entries.has(parts.join("/"))) {
                throw new Error("A file occupies this directory.");
            }

            parts.pop();
        }
    }

    public async removeEmptyDirectory(path: string): Promise<boolean> {
        await this.transactions.idle;

        return !this.index.hasFolder(path) && !this.index.entries.has(path);
    }

    public async write(path: string, snapshot: FileSnapshot): Promise<void> {
        return this.transactions.run(async () => {
            await this.transactions.put(path, snapshot.content, "engine");
        });
    }

    public async writeIfUnchanged(
        path: string,
        expected: Uint8Array | undefined,
        replacement: FileSnapshot,
        folders?: FolderChanges,
        recordPublication?: RecordPublication
    ): Promise<FileStat> {
        return this.transactions.run(async () => {
            await this.transactions.compareBytes(path, expected);

            const entry = await this.transactions.put(
                path,
                replacement.content,
                "engine",
                folders,
                recordPublication
            );
            return this.index.fileStat(entry);
        });
    }

    public suggestPath(
        path: string,
        suffix: string | ((attempt: number) => string) = ""
    ): string {
        return suggestPath(
            path,
            this.index.entries.keys(),
            this.index.explicitFolders,
            suffix
        );
    }

    public async saveDraft(note: string, text: string): Promise<Entry> {
        return this.transactions.run(async () => {
            const filename = basename(note).replace(/\.[^.]+$/u, "") + ".md";
            const path = this.suggestPath(
                inFolder(folderOf(note), filename),
                (n) => (n === 1 ? " (draft)" : ` (draft ${n})`)
            );

            return this.transactions.put(path, new Blob([text]), "local");
        });
    }

    public async create(
        path: string,
        content: Uint8Array | Blob
    ): Promise<Entry> {
        return this.transactions.run(async () => {
            if (this.index.entries.has(path)) {
                throw new Error("A file with that name already exists.");
            }

            return this.transactions.put(path, content, "local");
        });
    }

    public async createBatch(
        files: { path: string; blob: Blob }[]
    ): Promise<Entry[]> {
        return this.transactions.createBatch(files);
    }

    public async createFolder(path: string): Promise<void> {
        return this.transactions.run(async () => {
            validatePath(
                path,
                this.index.entries.keys(),
                this.index.explicitFolders
            );

            const created = folderChain(path).filter(
                (dir) => !this.index.explicitFolders.has(dir)
            );

            await this.transactions.commit("metadata", {
                folders: { add: created, remove: [] }
            });

            this.onUndo?.(this.undo.createdFolder(path, created));
        });
    }

    public async moveSelection(files: Entry[], folder: string): Promise<void> {
        return this.transactions.run(async () => {
            const moves = planSelection(this.index, files, folder);

            if (moves.size) {
                await this.moveFiles(moves, "local");
            }
        });
    }

    public async deleteSelection(files: Entry[], record = true): Promise<void> {
        return this.transactions.run(async () => {
            this.index.checkSelection(files);
            await this.removeFiles(files, "local", undefined, record);
        });
    }

    public async moveFolder(from: string, to: string): Promise<void> {
        return this.relocateFolder(from, to, "local");
    }

    public async renameDirectory(from: string, to: string): Promise<void> {
        return this.relocateFolder(from, to, "engine");
    }

    public folderSnapshot(path: string): FolderSnapshot {
        return this.index.folderSnapshot(path);
    }

    public async deleteFolder(
        path: string,
        expected = this.folderSnapshot(path)
    ): Promise<void> {
        return this.transactions.run(async () => {
            const { files, folders } = this.folderSnapshot(path);

            if (
                !folders.length ||
                path !== expected.path ||
                files.length !== expected.files.length ||
                folders.length !== expected.folders.length ||
                folders.some((dir, i) => dir !== expected.folders[i]) ||
                expected.files.some((file) => !this.index.matches(file))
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
        return this.transactions.run(async () => {
            const entry = this.entry(id);
            if (entry?.revision !== expected) {
                throw new Error(
                    "This note changed elsewhere. Save your draft as a new note to keep both versions."
                );
            }

            return this.transactions.put(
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
        return this.transactions.run(async () =>
            this.move(from, to, origin, expectedId)
        );
    }

    public async renameIfUnchanged(
        from: string,
        to: string,
        expected: Pick<FileStat, "localId" | "fingerprint">,
        folders?: FolderChanges
    ): Promise<FileStat | undefined> {
        return this.transactions.run(async () => {
            const file = this.index.entries.get(from);

            if (
                !file ||
                ((expected.localId ?? "") && file.id !== expected.localId) ||
                ((expected.fingerprint ?? "") &&
                    file.revision !== expected.fingerprint)
            ) {
                throw SyncError.localChange(from);
            }

            await this.move(from, to, "engine", file.id, folders);

            // An engine move preserves the revision. Only a verified revision can reuse the hash.
            return expected.fingerprint === file.revision
                ? this.index.fileStat(file)
                : undefined;
        });
    }

    public async deleteFile(
        path: string,
        origin: Origin = "engine",
        expected = this.index.entries.get(path)
    ): Promise<void> {
        return this.transactions.run(async () => {
            if (
                origin === "local" &&
                (expected?.path !== path || !this.index.matches(expected))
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
        return this.transactions.run(async () => {
            await this.transactions.compareBytes(path, expected);
            await this.remove(path, "engine");
        });
    }

    public async star(path: string): Promise<void> {
        const file = this.index.existing(path);

        return this.starSelection([file], !file.starred);
    }

    public async starSelection(
        files: Entry[],
        starred: boolean
    ): Promise<void> {
        return this.transactions.run(async () => {
            this.index.checkSelection(files);

            const changes = files
                .map((file) => this.index.existing(file.path))
                .filter((file) => (starred ? !file.starred : file.starred))
                .map((file) => ({ ...file, starred }));

            if (!changes.length) {
                return;
            }

            await this.transactions.commit("metadata", { entries: changes });

            this.onUndo?.(this.undo.stars(changes, starred));
        });
    }

    private async linkIndex(): Promise<LinkIndex> {
        // Keep the Markdown parser in the lazy editor bundle.
        const { LinkIndex } = await import("./links");
        return (this.links ??= new LinkIndex(this));
    }

    private async relocateFolder(
        from: string,
        to: string,
        origin: Origin
    ): Promise<void> {
        return this.transactions.run(async () => {
            const plan = planFolder(this.index, from, to);

            if (plan) {
                await this.moveFiles(plan.moves, origin, plan.folders, {
                    from,
                    to
                });
            }
        });
    }

    private async move(
        from: string,
        to: string,
        origin: Origin,
        expectedId?: string,
        folders?: FolderChanges
    ): Promise<void> {
        this.index.existing(from, expectedId);

        if (from === to) {
            return;
        }

        this.index.validateDestination(to, origin, folders, from);

        await this.moveFiles(new Map([[from, to]]), origin, folders);
    }

    private async moveFiles(
        moves: ReadonlyMap<string, string>,
        origin: Origin,
        folders?: FolderChanges,
        folder?: UndoAction["folderMove"],
        restoreLinks?: OriginalLinks
    ): Promise<void> {
        const links =
            origin === "local" && moves.size
                ? await this.linkIndex()
                : undefined;
        const plan = await planMove(
            this.index,
            this.store,
            moves,
            folders,
            links,
            restoreLinks
        );

        await this.transactions.commit(origin, {
            entries: plan.moved,
            updates: plan.updates,
            folders
        });

        if (!restoreLinks && origin === "local" && this.onUndo) {
            const action = this.undo.move(
                moves,
                folder,
                plan,
                async (reverse, inverse, originals) =>
                    this.moveFiles(
                        reverse,
                        "local",
                        inverse,
                        undefined,
                        originals
                    )
            );

            if (action) {
                this.onUndo(action);
            }
        }
    }

    private async remove(path: string, origin: Origin): Promise<void> {
        const file = this.index.entries.get(path);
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
        const action =
            origin === "local" && this.onUndo && record
                ? await this.undo.deletion(files, folders, folder)
                : undefined;

        await this.transactions.commit(origin, { removed: files, folders });

        if (action) {
            this.onUndo?.(action);
        }
    }
}
