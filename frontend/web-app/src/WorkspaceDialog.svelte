<script lang="ts">
    import { tick, type Snippet } from "svelte";
    import type { Workspace } from "./workspace.svelte";
    import type { Entry, FolderSnapshot } from "./storage";
    import type { Submission } from "./forms.svelte";
    import { requestPersistence, type Imports } from "./imports";
    import { inFolder, titleOf } from "./files";
    import Upload from "@lucide/svelte/icons/upload";
    import X from "@lucide/svelte/icons/x";
    import SearchFiles from "./SearchFiles.svelte";
    import SyncActivity from "./SyncActivity.svelte";
    import SettingsForm from "./SettingsForm.svelte";
    import FileForm from "./FileForm.svelte";
    import FolderForm from "./FolderForm.svelte";
    import FileHistory from "./FileHistory.svelte";
    import RecentlyDeleted from "./RecentlyDeleted.svelte";

    type Modal =
        | { kind: "new"; folder: string; initial: string }
        | { kind: "rename" | "delete"; file: Entry }
        | { kind: "new-folder" | "edit-folder"; path: string }
        | { kind: "delete-folder"; snapshot: FolderSnapshot }
        | {
              kind:
                  | "activity"
                  | "settings"
                  | "search"
                  | "link"
                  | "history"
                  | "trash";
          };

    let {
        workspace,
        form,
        imports,
        fileDetails,
        storage,
        report,
        onOpen,
        attach
    }: {
        workspace: Workspace;
        form: Submission;
        imports: Imports;
        fileDetails: Snippet<[Entry, string]>;
        storage: { quota: number; usage: number } | undefined;
        report: (error: unknown) => void;
        onOpen: (kind: Modal["kind"]) => void;
        attach: (path: string) => void;
    } = $props();

    let {
        ready,
        db,
        current,
        currentFile,
        folder,
        folders,
        sync,
        openFile,
        openFolder
    } = $derived(workspace);
    let { client, online } = $derived(sync);
    let currentSync = $derived(sync.file);

    let modal = $state.raw<Modal>();
    let dialog: HTMLDialogElement;
    let pressedBackdrop = false;

    export function isOpen() {
        return modal !== undefined;
    }

    export function closeModal() {
        pressedBackdrop = false;
        dialog?.close();
        modal = undefined;
    }

    export async function openModal(
        next: Modal["kind"],
        path = folder,
        file = currentFile
    ) {
        if (!ready || form.busy) {
            return;
        }

        if (next === "settings" && !client && !sync.unavailable) {
            return;
        }

        if (
            next === "delete" ||
            next === "delete-folder" ||
            next === "rename"
        ) {
            const session = current;

            try {
                await session?.flush();
            } catch (error) {
                report(error);
                return;
            }

            if (session !== current || session?.dirty || modal) {
                return;
            }

            if (next === "delete-folder") {
                modal = { kind: next, snapshot: db.folderSnapshot(path) };
            } else {
                const target = file && db.entry(file.id);

                if (!target || target.path !== file?.path) {
                    report("The file has moved or was deleted.");
                    return;
                }

                modal = { kind: next, file: target };
            }
        } else if (next === "new") {
            const initial = titleOf(
                db.suggestPath(inFolder(path, "Untitled.md"))
            );
            modal = { kind: next, folder: path, initial };
        } else if (next === "new-folder" || next === "edit-folder") {
            modal = { kind: next, path };
        } else {
            modal = { kind: next };
        }

        form.error = "";
        onOpen(next);

        await tick();

        if (!dialog.open) {
            dialog.showModal();
        }

        if (next === "search" || next === "link") {
            dialog.querySelector("input")?.focus();
        }
    }

    function onBackdrop(event: MouseEvent) {
        if (event.target !== dialog || !dialog.open) {
            return false;
        }

        // The browser targets the dialog for both its padding and its backdrop.
        const { left, right, top, bottom } = dialog.getBoundingClientRect();
        return (
            event.clientX < left ||
            event.clientX >= right ||
            event.clientY < top ||
            event.clientY >= bottom
        );
    }

    async function saveAction(path: string) {
        const action = modal;

        switch (action?.kind) {
            case "new": {
                await current?.flush();
                requestPersistence();

                const file = await db.create(path, new Uint8Array());
                await openFile(file.id, true);
                break;
            }

            case "delete":
                await db.deleteFile(action.file.path, "local", action.file);
                break;

            case "rename":
                await db.rename(
                    action.file.path,
                    path,
                    "local",
                    action.file.id
                );
                break;

            case "new-folder":
                requestPersistence();
                await db.createFolder(path);
                await openFolder(path);
                break;

            case "edit-folder":
                await workspace.moveFolder(action.path, path);
                break;

            case "delete-folder":
                await db.deleteFolder(action.snapshot.path, action.snapshot);
                break;
        }
    }

    function linkFile(id: string) {
        const entry = db.entry(id);
        if (!entry) {
            return;
        }

        closeModal();
        attach(entry.path);
    }
</script>

<svelte:window
    onpointerdown={(event) =>
        (pressedBackdrop = event.button === 0 && onBackdrop(event))}
    onclick={(event) => {
        if (pressedBackdrop && onBackdrop(event)) {
            closeModal();
        }

        pressedBackdrop = false;
    }}
/>

<dialog
    class:history-dialog={modal?.kind === "history" || modal?.kind === "trash"}
    aria-labelledby="dialog-title"
    bind:this={dialog}
    oncancel={(e) => {
        if (form.busy) {
            e.preventDefault();
        } else {
            closeModal();
        }
    }}
>
    {#if modal}
        <div class="modal-head">
            <h2 id="dialog-title">
                {{
                    new: "New note",
                    delete: "Delete file?",
                    rename: "Rename file",
                    "new-folder": "New folder",
                    "edit-folder": "Rename or move folder",
                    "delete-folder": "Delete folder?",
                    history: "File history",
                    trash: "Recently deleted",
                    activity: "Sync activity",
                    settings: "Workspace settings",
                    search: "Search workspace",
                    link: "Link a file"
                }[modal.kind]}
            </h2>
            <button
                class="icon"
                aria-label="Close dialog"
                disabled={form.busy}
                onclick={closeModal}
            >
                <X size={19} />
            </button>
        </div>
        {#if modal.kind === "link" || modal.kind === "search"}
            {#if modal.kind === "link"}
                <button
                    class="secondary"
                    onclick={() => {
                        closeModal();
                        imports.pick("attach");
                    }}
                >
                    <Upload size={16} />Import a file
                </button>
            {/if}
            <SearchFiles
                vault={db}
                recent={workspace.recent}
                folders={modal.kind === "search" ? folders : []}
                placeholder={modal.kind === "search"
                    ? "Search files, folders and note text"
                    : "Search files and note text"}
                openFolder={modal.kind === "search" ? openFolder : undefined}
                {fileDetails}
                open={modal.kind === "link" ? linkFile : openFile}
            />
        {:else if modal.kind === "history"}
            {#if !sync.enabled || !client}
                <p>
                    Connect this workspace to a sync server to see file history.
                </p>
            {:else if !online}
                <p>Reconnect to the server to see file history.</p>
            {:else if currentSync?.document && currentFile}
                {#key currentSync.document.documentId}
                    <FileHistory
                        {client}
                        path={currentFile.path}
                        documentId={currentSync.document.documentId}
                        contentVersion={currentSync.document.contentVersion}
                        canRestore={!!currentSync?.synced}
                        bind:busy={form.busy}
                    />
                {/key}
            {:else}
                <p>History will appear after this file syncs to the server.</p>
            {/if}
        {:else if modal.kind === "trash"}
            {#if client && sync.enabled && online}
                <RecentlyDeleted {client} {db} {form} />
            {:else}
                <p>Reconnect to the server to see recently deleted files.</p>
            {/if}
        {:else if modal.kind === "activity"}
            <SyncActivity {workspace} settings={() => openModal("settings")} />
        {:else if modal.kind === "settings"}
            <SettingsForm
                {client}
                bound={sync.bound}
                stateLabel={sync.label}
                {storage}
                used={workspace.used}
                lastError={sync.unavailable ||
                    (sync.attempt === "failed" ? sync.lastError : "")}
                persist={requestPersistence}
                close={closeModal}
                {form}
            />
        {:else if modal.kind === "new-folder" || modal.kind === "edit-folder" || modal.kind === "delete-folder"}
            <FolderForm
                kind={modal.kind}
                source={modal.kind === "delete-folder"
                    ? modal.snapshot.path
                    : modal.path}
                {folders}
                fileCount={modal.kind === "delete-folder"
                    ? modal.snapshot.files.length
                    : 0}
                save={saveAction}
                close={closeModal}
                {form}
            />
        {:else if modal.kind === "new" || "file" in modal}
            <FileForm
                kind={modal.kind}
                folder={modal.kind === "new" ? modal.folder : ""}
                initial={modal.kind === "new" ? modal.initial : modal.file.path}
                save={saveAction}
                close={closeModal}
                {form}
            />
        {/if}
    {/if}
</dialog>
