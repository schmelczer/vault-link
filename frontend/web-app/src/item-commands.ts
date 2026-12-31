import type { Workspace } from "./workspace.svelte";
import type { BrowserItem } from "./file-drag";
import type { Entry, UndoAction } from "./storage";
import { basename, downloadFile } from "./files";

type DialogCommand =
    | "rename"
    | "delete"
    | "new"
    | "new-folder"
    | "edit-folder"
    | "delete-folder";

export type MenuCommand =
    | DialogCommand
    | "preview"
    | "open"
    | "duplicate"
    | "star"
    | "copy"
    | "download";

interface CommandOptions {
    workspace: Workspace;
    look: (id: string) => void;
    report: (error: unknown) => void;
    offer: (action: UndoAction) => void;
    openModal: (
        command: DialogCommand,
        path: string,
        file: Entry | undefined
    ) => Promise<void>;
}

export function createItemCommands({
    workspace,
    look,
    report,
    offer,
    openModal
}: CommandOptions): (command: MenuCommand, item: BrowserItem) => Promise<void> {
    return async function runCommand(
        command: MenuCommand,
        item: BrowserItem
    ): Promise<void> {
        const { db, openFile, openFolder } = workspace;

        const file = item.id !== undefined ? db.entry(item.id) : undefined;
        if (
            item.id !== undefined
                ? file?.path !== item.path
                : item.path !== "" && !workspace.folders.includes(item.path)
        ) {
            throw new Error("This item has moved or was deleted.");
        }

        if (command === "preview" && file) {
            look(file.id);
            return;
        }

        if (command === "open" || command === "preview") {
            return file ? openFile(file.id) : openFolder(item.path);
        }

        if (command === "copy") {
            const url = new URL(location.href);
            url.hash = file
                ? "file=" + file.id
                : item.path
                  ? "folder=" + encodeURIComponent(item.path)
                  : "";

            await navigator.clipboard.writeText(url.href);
            report("Link copied");

            return;
        }

        if (command === "star") {
            return db.star(item.path);
        }

        if (command === "duplicate" || command === "download") {
            if (!file) {
                return;
            }

            if (workspace.current?.id === file.id) {
                await workspace.current.flush();
            }

            const snapshot = await db.snapshot(file.id);
            if (snapshot?.entry.path !== file.path) {
                throw new Error("The file has moved or was deleted.");
            }

            if (command === "download") {
                downloadFile(file.path, snapshot.blob);
                return;
            }

            const next = db.suggestPath(file.path, " copy");
            const copy = await db.create(next, snapshot.blob);
            offer({
                message: "Created " + basename(next),
                run: async () => db.deleteSelection([copy], false)
            });

            return;
        }

        await openModal(command, item.path, file);
    };
}
