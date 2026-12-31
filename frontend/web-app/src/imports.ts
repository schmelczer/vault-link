import { writable } from "svelte/store";
import { normalizePath } from "sync-client/host";
import { inFolder } from "./files";
import { message } from "./forms.svelte";
import type { Entry } from "./storage";
import type { Workspace } from "./workspace.svelte";

let requestedPersistence = false;

export function requestPersistence(): void {
    if (!requestedPersistence) {
        requestedPersistence = true;

        if ("storage" in navigator && "persist" in navigator.storage) {
            void navigator.storage.persist().catch(() => false);
        }
    }
}

export class Imports {
    public readonly progress = writable<
        { done: number; total: number } | undefined
    >();
    public picker?: HTMLInputElement;
    public folderPicker?: HTMLInputElement;

    private pending = 0;
    private attachTo: string | undefined;

    public constructor(
        private readonly workspace: Workspace,
        private readonly insert: (path: string) => void,
        private readonly report: (error: unknown) => void
    ) {}

    public pick(kind: "files" | "folder" | "attach" = "files"): void {
        const input = kind === "folder" ? this.folderPicker : this.picker;

        if (input) {
            this.attachTo =
                kind === "attach" ? this.workspace.currentFile?.id : undefined;
            input.value = "";
            input.click();
        }
    }

    public selected = (event: Event): void => {
        if (event.currentTarget instanceof HTMLInputElement) {
            void this.importFiles(event.currentTarget.files, this.attachTo);
        }

        this.attachTo = undefined;
    };

    public drop(event: DragEvent, blocked: boolean): void {
        const data = event.dataTransfer;
        if (data?.types.includes("Files") !== true) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();

        if (event.type !== "drop" || !this.workspace.ready || blocked) {
            return;
        }

        if (
            Array.from(data.items).some(
                (item) =>
                    "webkitGetAsEntry" in item &&
                    item.webkitGetAsEntry()?.isDirectory === true
            )
        ) {
            this.report("Use Import folder to keep the folder structure.");

            return;
        }

        const note = this.workspace.current;

        void this.importFiles(
            data.files,
            note?.snapshot.text === undefined ? undefined : note.id
        );
    }

    public paste(event: ClipboardEvent, blocked: boolean): void {
        const { current, currentFile } = this.workspace;
        const files = event.clipboardData?.files;

        if (
            blocked ||
            !currentFile ||
            current?.snapshot.text === undefined ||
            !(files?.length ?? 0) ||
            !(event.target instanceof Element) ||
            !event.target.closest(".cm-content")
        ) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        void this.importFiles(files, current.id);
    }

    private async importFiles(
        list: FileList | null | undefined,
        target?: string
    ): Promise<void> {
        const { folder, generation } = this.workspace;
        const failures: string[] = [];
        const files = Array.from(list ?? [], (blob) => ({
            path: inFolder(
                folder,
                normalizePath(blob.webkitRelativePath || blob.name)
            ),
            blob
        }));

        if (!files.length) {
            return;
        }

        requestPersistence();
        this.pending++;

        this.progress.update((previous) => ({
            done: previous?.done ?? 0,
            total: (previous?.total ?? 0) + files.length
        }));

        try {
            const saved: Entry[] = [];
            await this.save(files, target, failures, saved);

            if (target === undefined && saved.length) {
                this.workspace.db.onUndo?.({
                    message:
                        "Imported " +
                        saved.length +
                        (saved.length === 1 ? " file" : " files"),
                    run: async () =>
                        this.workspace.db.deleteSelection(saved, false)
                });
            }
        } finally {
            this.pending--;

            if (this.pending === 0) {
                this.progress.set(undefined);
            }
        }

        if (
            target === undefined &&
            this.workspace.current &&
            generation === this.workspace.generation
        ) {
            await this.workspace.openFolder(folder);
        }

        if (failures.length) {
            this.report(
                failures.length > 5
                    ? [
                          `${failures.length.toLocaleString()} files could not be imported.`,
                          ...failures.slice(0, 5)
                      ].join("\n")
                    : failures.join("\n")
            );
        }
    }

    private advance(count: number): void {
        this.progress.update(
            (progress) =>
                progress && {
                    ...progress,
                    done: progress.done + count
                }
        );
    }

    private async save(
        files: { path: string; blob: File }[],
        target: string | undefined,
        failures: string[],
        saved: Entry[]
    ): Promise<void> {
        const { db } = this.workspace;

        const attach = (path: string): void => {
            if (
                target !== undefined &&
                this.workspace.currentFile?.id === target
            ) {
                this.insert(path);
            }
        };

        // Bound both request count and memory on browsers that store byte arrays.
        let i = 0;

        while (i < files.length) {
            const first = files[i++];
            if (!first) {
                continue;
            }

            const batch = [first];
            let { size } = first.blob;

            while (batch.length < 100) {
                const next = files[i];
                if (!next || size + next.blob.size > 16 * 1024 * 1024) {
                    break;
                }

                batch.push(next);
                size += next.blob.size;
                i++;
            }

            // Retry individually on failure so one duplicate doesn't block a batch.
            const imported =
                batch.length > 1
                    ? await db.createBatch(batch).catch(() => undefined)
                    : undefined;

            if (imported) {
                saved.push(...imported);

                for (const { path } of imported) {
                    attach(path);
                }

                this.advance(batch.length);
                continue;
            }

            for (const { path, blob } of batch) {
                try {
                    saved.push(await db.create(path, blob));
                    attach(path);
                } catch (error) {
                    failures.push(blob.name + " — " + message(error));
                }

                this.advance(1);
            }
        }
    }
}
