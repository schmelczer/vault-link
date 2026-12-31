import { validatePath, type FolderChanges } from "sync-client/host";
import { basename, folderChain, inFolder } from "./files";
import type { LinkIndex } from "./links";
import {
    asBlob,
    type ContentUpdate,
    type Entry,
    type FileStore
} from "./vault-database";
import type { VaultIndex } from "./vault-index";

export type OriginalLinks = ReadonlyMap<
    string,
    { revision: string; blob: Blob }
>;

export interface MovePlan {
    moved: Entry[];
    inverse: FolderChanges | undefined;
    originals: OriginalLinks;
    updates: ContentUpdate[];
}

export function planSelection(
    index: VaultIndex,
    files: Entry[],
    folder: string
): Map<string, string> {
    index.checkSelection(files);

    if (folder && !index.hasFolder(folder)) {
        throw new Error("The destination folder has moved or was deleted.");
    }

    const moves = new Map<string, string>();
    const paths = new Set(index.entries.keys());

    for (const file of files) {
        const next = inFolder(folder, basename(file.path));
        if (next !== file.path) {
            validatePath(next, paths, index.explicitFolders);
            paths.add(next);
            moves.set(file.path, next);
        }
    }

    return moves;
}

export function planFolder(
    index: VaultIndex,
    from: string,
    to: string
): { moves: Map<string, string>; folders: FolderChanges } | undefined {
    if (!index.hasFolder(from)) {
        throw new Error("The folder has moved or was deleted.");
    }

    if (from === to) {
        return;
    }

    if (index.hasFolder(to)) {
        throw new Error("A folder with that name already exists.");
    }

    const inside = (path: string): boolean =>
        path === from || path.startsWith(from + "/");

    const newPath = (path: string): string => to + path.slice(from.length);

    const paths = [...index.entries.keys()];

    validatePath(to, paths, index.explicitFolders, from);

    const moves = new Map<string, string>();

    for (const path of paths.filter(inside)) {
        const next = newPath(path);
        validatePath(next);
        moves.set(path, next);
    }

    const remove = [...index.explicitFolders].filter(inside);
    const add = [...new Set([...folderChain(to), ...remove.map(newPath)])];

    for (const path of add) {
        validatePath(path);
    }

    return { moves, folders: { add, remove } };
}

export async function planMove(
    index: VaultIndex,
    store: FileStore,
    moves: ReadonlyMap<string, string>,
    folders: FolderChanges | undefined,
    links: LinkIndex | undefined,
    restoreLinks: OriginalLinks | undefined
): Promise<MovePlan> {
    // Invert only the folder records this operation actually changed.
    const inverse = folders && {
        remove: folders.add.filter((path) => !index.explicitFolders.has(path)),
        add: folders.remove.filter((path) => index.explicitFolders.has(path))
    };

    const moved = Array.from(moves, ([from, path]) => ({
        ...index.existing(from),
        path
    }));

    const originals = new Map<string, { revision: string; blob: Blob }>();
    let updates: ContentUpdate[] = [];

    if (links) {
        updates = await links.plan(
            index.entries,
            moves,
            async (entry) => asBlob(await store.contents(entry)),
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
                const current = index.entry(id);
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

    return { moved, inverse, originals, updates };
}

export function checkReverseMove(
    index: VaultIndex,
    after: Entry[],
    reverse: ReadonlyMap<string, string>,
    folder: { from: string; to: string } | undefined,
    inverse: FolderChanges | undefined
): void {
    if (after.length) {
        index.checkSelection(after);
    }

    if (
        folder &&
        (!index.hasFolder(folder.to) ||
            index.hasFolder(folder.from) ||
            index.hasChildren(folder.to, reverse) ||
            [...index.explicitFolders].some(
                (dir) =>
                    dir.startsWith(folder.to + "/") &&
                    inverse?.remove.includes(dir) !== true
            ))
    ) {
        throw new Error("The folder changed. Undo would affect other items.");
    }

    const paths = [...index.entries.keys()].filter((p) => !reverse.has(p));
    const dirs = new Set(index.explicitFolders);

    for (const dir of inverse?.remove ?? []) {
        dirs.delete(dir);
    }

    for (const dir of inverse?.add ?? []) {
        validatePath(dir, paths, dirs);
    }

    for (const target of reverse.values()) {
        validatePath(target, paths, dirs);
    }
}
