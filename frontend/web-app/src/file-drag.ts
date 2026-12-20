import type { HTMLAttributes } from "svelte/elements";
import { basename, folderOf, inFolder } from "./files";
import type { Entry } from "./storage";
import type { Workspace } from "./workspace.svelte";

export interface BrowserItem {
    path: string;
    id?: string;
}

// The payload is only a marker. Never accept a file id or path from another window.
const type = "application/x-vaultlink-file";

export class FileDrag {
    private source: (BrowserItem & { selection?: Entry[] }) | undefined;
    private highlight: HTMLElement | undefined;

    public constructor(
        private readonly workspace: Workspace,
        private readonly report: (error: unknown) => void
    ) {}

    public item(
        item: BrowserItem,
        selection?: () => Entry[]
    ): Pick<
        HTMLAttributes<HTMLElement>,
        "draggable" | "ondragstart" | "ondragend"
    > {
        return {
            draggable: true,
            ondragstart: (event: DragEvent): void => {
                if (event.dataTransfer) {
                    const files = selection?.();

                    this.source =
                        files?.some((file) => file.id === item.id) === true
                            ? { ...item, selection: files }
                            : item;
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData(type, "move");
                }
            },
            ondragend: (): void => {
                this.end();
            }
        };
    }

    public folder(
        path: string
    ): Pick<
        HTMLAttributes<HTMLElement>,
        "ondragover" | "ondragleave" | "ondrop"
    > {
        return {
            ondragover: (event: DragEvent): void => {
                if (
                    !this.source ||
                    event.dataTransfer?.types.includes(type) !== true
                ) {
                    return;
                }

                event.preventDefault();
                const allowed = this.allowed(this.source, path);
                event.dataTransfer.dropEffect = allowed ? "move" : "none";

                if (
                    allowed &&
                    event.currentTarget instanceof HTMLElement &&
                    this.highlight !== event.currentTarget
                ) {
                    this.highlight?.classList.remove("drop-target");
                    this.highlight = event.currentTarget;
                    this.highlight.classList.add("drop-target");
                }
            },
            ondragleave: (event: DragEvent): void => {
                if (
                    event.currentTarget === this.highlight &&
                    !(
                        event.relatedTarget instanceof Node &&
                        this.highlight.contains(event.relatedTarget)
                    )
                ) {
                    this.highlight.classList.remove("drop-target");
                    this.highlight = undefined;
                }
            },
            ondrop: (event: DragEvent): void => {
                if (
                    !this.source ||
                    event.dataTransfer?.types.includes(type) !== true
                ) {
                    return;
                }

                event.preventDefault();
                const { source } = this;
                this.end();

                if (this.allowed(source, path)) {
                    void this.move(source, path).catch(this.report);
                }
            }
        };
    }

    private allowed(source: BrowserItem, target: string): boolean {
        return (
            folderOf(source.path) !== target &&
            (source.id !== undefined ||
                (target !== source.path &&
                    !target.startsWith(source.path + "/")))
        );
    }

    private end(): void {
        this.highlight?.classList.remove("drop-target");
        this.highlight = undefined;
        this.source = undefined;
    }

    private async move(
        source: BrowserItem & { selection?: Entry[] },
        folder: string
    ): Promise<void> {
        const destination = inFolder(folder, basename(source.path));

        if (folder && !this.workspace.folders.includes(folder)) {
            throw new Error("The destination folder has moved or was deleted.");
        }

        if (source.id === undefined) {
            await this.workspace.moveFolder(source.path, destination);
            return;
        }

        // A move may also rewrite links in the open draft.
        await this.workspace.current?.flush();

        if (source.selection && source.selection.length > 0) {
            await this.workspace.db.moveSelection(source.selection, folder);
            return;
        }

        await this.workspace.db.rename(
            source.path,
            destination,
            "local",
            source.id
        );
    }
}
