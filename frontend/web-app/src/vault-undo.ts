import { validatePath, type FolderChanges } from "sync-client/host";
import { basename, folderOf } from "./files";
import {
    asBlob,
    type ContentUpdate,
    type Entry,
    type FileStore
} from "./vault-database";
import type { VaultIndex } from "./vault-index";
import {
    checkReverseMove,
    type OriginalLinks,
    type MovePlan
} from "./vault-moves";
import type { VaultTransactions } from "./vault-transactions";

export interface UndoAction {
    folderMove?: { from: string; to: string };
    message: string;
    run: () => Promise<void>;
}

export class VaultUndo {
    public constructor(
        private readonly index: VaultIndex,
        private readonly store: FileStore,
        private readonly transactions: VaultTransactions
    ) {}

    public createdFolder(path: string, created: string[]): UndoAction {
        return {
            message: "Created folder " + basename(path),
            run: async () =>
                this.transactions.run(async () => {
                    const snapshot = this.index.folderSnapshot(path);

                    if (
                        snapshot.files.length ||
                        snapshot.folders.length !== 1 ||
                        !this.index.explicitFolders.has(path)
                    ) {
                        throw new Error(
                            "This folder changed. Review its contents before deleting it."
                        );
                    }

                    await this.transactions.commit("metadata", {
                        folders: { remove: created, add: [] }
                    });
                })
        };
    }

    public stars(changes: Entry[], starred: boolean): UndoAction {
        return {
            message: (starred ? "Starred " : "Unstarred ") + describe(changes),
            run: async () =>
                this.transactions.run(async () => {
                    this.index.checkSelection(changes);

                    await this.transactions.commit("metadata", {
                        entries: changes.map((file) => ({
                            ...file,
                            starred: !starred
                        }))
                    });
                })
        };
    }

    public move(
        moves: ReadonlyMap<string, string>,
        folder: UndoAction["folderMove"],
        { moved, inverse, originals }: MovePlan,
        restore: (
            reverse: ReadonlyMap<string, string>,
            folders: FolderChanges | undefined,
            links: OriginalLinks
        ) => Promise<void>
    ): UndoAction | undefined {
        const after = moved.map((file) => this.index.existing(file.path));
        const reverse = new Map(Array.from(moves, ([from, to]) => [to, from]));
        const first = moves.entries().next().value;
        const path = folder?.to ?? first?.[1];
        const source = folder?.from ?? first?.[0];
        if (path === undefined || source === undefined) {
            return;
        }

        const name = folder ? basename(path) : describe(after);
        const destination = folderOf(path) || "Files";
        const renamed = folderOf(source) === folderOf(path);

        return {
            ...(folder && { folderMove: folder }),
            message: renamed
                ? "Renamed to " + name
                : "Moved " + name + " to " + destination,
            run: async () =>
                this.transactions.run(async () => {
                    checkReverseMove(
                        this.index,
                        after,
                        reverse,
                        folder,
                        inverse
                    );

                    await restore(reverse, inverse, originals);
                })
        };
    }

    // Capture bytes before deletion, but only publish the action after commit.
    public async deletion(
        files: Entry[],
        folders: FolderChanges | undefined,
        folder: string | undefined
    ): Promise<UndoAction> {
        const deleted: ContentUpdate[] = [];
        const restore =
            folders?.remove.filter((p) => this.index.explicitFolders.has(p)) ??
            [];

        for (const entry of files) {
            deleted.push({
                entry: this.index.existing(entry.path),
                blob: asBlob(await this.store.contents(entry))
            });
        }

        return {
            message:
                "Deleted " +
                (folder !== undefined ? basename(folder) : describe(files)),
            run: async () =>
                this.transactions.run(async () => {
                    if (folder !== undefined && this.index.hasFolder(folder)) {
                        throw new Error("A folder with that name now exists.");
                    }

                    for (const path of restore) {
                        validatePath(
                            path,
                            this.index.entries.keys(),
                            this.index.explicitFolders
                        );
                    }

                    for (const { entry } of deleted) {
                        if (this.index.byId.has(entry.id)) {
                            throw new Error("This file already exists.");
                        }

                        validatePath(
                            entry.path,
                            this.index.entries.keys(),
                            this.index.explicitFolders
                        );
                    }

                    await this.transactions.commit("local", {
                        updates: deleted,
                        folders: { add: restore, remove: [] }
                    });
                })
        };
    }
}

function describe(files: Entry[]): string {
    return files.length === 1 && files[0]
        ? basename(files[0].path)
        : files.length + " files";
}
