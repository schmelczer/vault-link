<script lang="ts">
    import FileModification from "./FileModification.svelte";
    import type { Snippet } from "svelte";
    import Folder from "@lucide/svelte/icons/folder";
    import FolderPlus from "@lucide/svelte/icons/folder-plus";
    import Table from "@lucide/svelte/icons/table-2";
    import Ellipsis from "@lucide/svelte/icons/ellipsis";
    import type { FileDrag, BrowserItem } from "./file-drag";
    import Pencil from "@lucide/svelte/icons/pencil";
    import Trash2 from "@lucide/svelte/icons/trash-2";
    import Plus from "@lucide/svelte/icons/plus";
    import Upload from "@lucide/svelte/icons/upload";
    import Search from "@lucide/svelte/icons/search";
    import { basename, folderOf, titleOf } from "./files";
    import type { Entry } from "./storage";
    import type { Workspace } from "./workspace.svelte";
    import type { Imports } from "./imports";
    import { SvelteSet } from "svelte/reactivity";
    import { Submission } from "./forms.svelte";
    import Star from "@lucide/svelte/icons/star";
    import FolderInput from "@lucide/svelte/icons/folder-input";
    import Download from "@lucide/svelte/icons/download";
    import X from "@lucide/svelte/icons/x";
    import Eye from "@lucide/svelte/icons/eye";

    let {
        workspace,
        imports,
        openModal,
        report,
        look,
        fileDetails,
        drag,
        showMenu,
        sort = $bindable("name")
    }: {
        workspace: Workspace;
        imports: Imports;
        openModal: (
            kind: "new" | "new-folder" | "edit-folder" | "delete-folder"
        ) => void;
        look: (id: string) => void;
        report: (e: unknown) => void;
        fileDetails: Snippet<[Entry]>;
        drag: FileDrag;
        showMenu: (event: MouseEvent, item: BrowserItem) => void;
        sort?: string;
    } = $props();

    let { folder: path, db, folders, recent } = $derived(workspace);
    let filter = $state("");
    let query = $derived(filter.trim().toLowerCase());

    export function ordered() {
        return contents;
    }

    export function activeId() {
        return (
            selectedFiles.find((f) => f.id === anchor)?.id ??
            selectedFiles[0]?.id
        );
    }

    const matches = (item: string) =>
        folderOf(item) === path && basename(item).toLowerCase().includes(query);

    let latest = $derived.by(() => {
        // This snapshot is rebuilt as a whole when recent files change.
        // eslint-disable-next-line svelte/prefer-svelte-reactivity
        const byFolder = new Map<string, Entry>();

        // Newest first, so a folder and its ancestors only need to be set once.
        for (const file of recent) {
            for (
                let dir = folderOf(file.path);
                dir && !byFolder.has(dir);
                dir = folderOf(dir)
            ) {
                byFolder.set(dir, file);
            }
        }

        return byFolder;
    });

    let children = $derived.by(() => {
        const result = folders.filter(matches);

        if (sort === "recent") {
            result.sort(
                (a, b) =>
                    (latest.get(b)?.modified ?? -1) -
                    (latest.get(a)?.modified ?? -1)
            );
        }

        return result;
    });

    let contents = $derived.by(() => {
        const result = recent.filter((file) => matches(file.path));

        return sort === "recent"
            ? result
            : result.sort((a, b) => a.path.localeCompare(b.path));
    });

    let limit = $state(100);

    const selected = new SvelteSet<string>();
    let selectedFiles = $derived(
        contents.filter((file) => selected.has(file.id))
    );
    let allStarred = $derived(selectedFiles.every((item) => item.starred));
    let anchor = $state("");

    let confirm: HTMLDialogElement;
    let action = $state<"move" | "delete">("move");
    let batch = $state.raw<Entry[]>([]);
    let destination = $state("");
    const form = new Submission();
    let working = $state(false);

    function previewSelection() {
        const id = activeId();

        if (id) {
            look(id);
        }
    }

    function clear() {
        selected.clear();
        anchor = "";
    }

    function toggle(file: Entry, shift: boolean) {
        const start = contents.findIndex((f) => f.id === anchor);

        if (shift && start >= 0) {
            const end = contents.indexOf(file);

            for (const entry of contents.slice(
                Math.min(start, end),
                Math.max(start, end) + 1
            )) {
                selected.add(entry.id);
            }
        } else {
            if (selected.has(file.id)) {
                selected.delete(file.id);
            } else {
                selected.add(file.id);
            }

            anchor = file.id;
        }
    }

    function activate(e: MouseEvent, file: Entry) {
        if (e.metaKey || e.ctrlKey || e.shiftKey || selectedFiles.length) {
            toggle(file, e.shiftKey);
        } else {
            void workspace.openFile(file.id);
        }
    }

    function selectAll() {
        for (const file of contents) {
            selected.add(file.id);
        }
    }

    function promptBatch(next: "move" | "delete") {
        action = next;
        form.error = "";
        batch = selectedFiles;
        destination = path ? "" : (folders[0] ?? "");
        confirm.showModal();
    }

    function applyBatch() {
        void form.run(async () => {
            if (action === "move") {
                await db.moveSelection(batch, destination);
            } else {
                await db.deleteSelection(batch);
            }

            confirm.close();
            clear();
        });
    }

    async function run(kind: "star" | "download") {
        const items = selectedFiles;
        working = true;

        try {
            if (kind === "star") {
                await db.starSelection(items, !allStarred);
                clear();
            } else {
                const { downloadSelection } = await import(
                    "./download-selection"
                );
                await downloadSelection(db, items);
            }
        } catch (e) {
            report(e);
        } finally {
            working = false;
        }
    }

    function keyboard(e: KeyboardEvent) {
        if (
            e.defaultPrevented ||
            document.querySelector("dialog[open], .item-menu") ||
            !(e.target instanceof HTMLElement) ||
            e.target.closest(
                "input, select, textarea, [contenteditable], aside"
            )
        ) {
            return;
        }

        if (
            (e.metaKey || e.ctrlKey) &&
            e.key.toLowerCase() === "a" &&
            contents.length
        ) {
            e.preventDefault();
            selectAll();
        } else if (e.key === "Escape") {
            clear();
        } else if (e.key === "Delete" && selectedFiles.length) {
            promptBatch("delete");
        }
    }
</script>

<svelte:window onkeydown={keyboard} />

{#snippet more(item: BrowserItem)}
    <button
        class="icon more"
        aria-label={"Actions for " +
            (item.id ? titleOf(item.path) : basename(item.path))}
        aria-haspopup="menu"
        onclick={(event) => showMenu(event, item)}
    >
        <Ellipsis size={17} />
    </button>
{/snippet}

<section class="canvas folders">
    <div class="folder-actions">
        <button class="primary" onclick={() => openModal("new")}>
            <Plus size={16} />New note
        </button>
        <button class="secondary" onclick={() => openModal("new-folder")}>
            <FolderPlus size={16} />New folder
        </button>
        <button class="secondary" onclick={() => imports.pick()}>
            <Upload size={16} />Import files
        </button>
        <button class="secondary" onclick={() => imports.pick("folder")}>
            <Folder size={16} />Import folder
        </button>
        <button class="secondary" onclick={() => workspace.openTable(path)}>
            <Table size={16} />View as table
        </button>
        {#if path}
            <div class="heading-actions">
                <button
                    class="icon"
                    title="Rename or move folder"
                    aria-label="Rename or move folder"
                    onclick={() => openModal("edit-folder")}
                >
                    <Pencil size={17} />
                </button>
                <button
                    class="icon"
                    title="Delete folder"
                    aria-label="Delete folder"
                    onclick={() => openModal("delete-folder")}
                >
                    <Trash2 size={17} />
                </button>
            </div>
        {/if}
    </div>

    <div class="list-tools">
        <div class="inline-search">
            <Search size={16} /><input
                aria-label="Filter files and folders"
                placeholder="Filter this folder…"
                bind:value={filter}
                oninput={() => {
                    clear();
                    limit = 100;
                }}
            />
        </div>
        <select aria-label="Sort files" bind:value={sort}>
            <option value="name">Name A–Z</option>
            <option value="recent">Recently modified</option>
        </select>
    </div>

    {#if selectedFiles.length}
        <div class="selection" role="group" aria-label="Selected files">
            <strong>{selectedFiles.length} selected</strong>
            <button class="text-btn" onclick={selectAll}>Select all</button>
            <div class="flex-space"></div>
            <button
                class="icon"
                title="Quick Look"
                aria-label="Quick Look"
                onclick={previewSelection}
            >
                <Eye size={17} />
            </button>
            <button
                class="icon"
                title="Move selected files"
                aria-label="Move selected files"
                disabled={!folders.length || working}
                onclick={() => promptBatch("move")}
            >
                <FolderInput size={17} />
            </button>
            <button
                class="icon"
                disabled={working}
                aria-label={allStarred
                    ? "Unstar selected files"
                    : "Star selected files"}
                title={allStarred
                    ? "Unstar selected files"
                    : "Star selected files"}
                onclick={() => run("star")}
            >
                <Star size={17} fill={allStarred ? "currentColor" : "none"} />
            </button>
            <button
                class="icon"
                disabled={working}
                title="Download selected files"
                aria-label="Download selected files"
                onclick={() => run("download")}
            >
                <Download size={17} />
            </button>
            <button
                class="icon"
                disabled={working}
                title="Delete selected files"
                aria-label="Delete selected files"
                onclick={() => promptBatch("delete")}
            >
                <Trash2 size={17} />
            </button>
            <button
                class="icon"
                aria-label="Clear selection"
                title="Clear selection"
                onclick={clear}
            >
                <X size={17} />
            </button>
        </div>
    {/if}

    {#if children.length || contents.length}
        <div class="file-list">
            {#each children.slice(0, limit) as folder (folder)}
                {@const newest = latest.get(folder)}
                <div class="browser-row">
                    <button
                        class="file-row"
                        {...drag.item({ path: folder })}
                        {...drag.folder(folder)}
                        aria-label={basename(folder)}
                        aria-describedby={newest && "modified-" + newest.id}
                        oncontextmenu={(event) =>
                            showMenu(event, { path: folder })}
                        onclick={() => workspace.openFolder(folder)}
                    >
                        <span class="tile small ochre">
                            <Folder size={19} />
                        </span>
                        <span class="row-copy">
                            <strong>{basename(folder)}</strong>
                        </span>
                        {#if newest}<FileModification
                                {workspace}
                                file={newest}
                            />{/if}
                    </button>
                    {@render more({ path: folder })}
                </div>
            {/each}
            {#each contents.slice(0, Math.max(0, limit - children.length)) as file (file.id)}
                <div class="browser-row" class:chosen={selected.has(file.id)}>
                    <input
                        class="pick"
                        type="checkbox"
                        aria-label={"Select " + basename(file.path)}
                        checked={selected.has(file.id)}
                        onclick={(e) => toggle(file, e.shiftKey)}
                    />
                    <button
                        class="file-row"
                        data-file-id={file.id}
                        {...drag.item(file, () => selectedFiles)}
                        oncontextmenu={(event) => showMenu(event, file)}
                        onclick={(event) => activate(event, file)}
                    >
                        {@render fileDetails(file)}
                    </button>
                    {@render more(file)}
                </div>
            {/each}
            {#if children.length + contents.length > limit}
                <button class="secondary" onclick={() => (limit += 100)}>
                    Show more items
                </button>
            {/if}
        </div>
    {:else}
        <div class="empty">
            <Folder size={32} />
            <h2>
                {query
                    ? "No matching items"
                    : path
                      ? "This folder is empty"
                      : "Your workspace is empty"}
            </h2>
        </div>
    {/if}
</section>

<dialog
    bind:this={confirm}
    aria-labelledby="batch-heading"
    oncancel={(event) => {
        if (form.busy) {
            event.preventDefault();
        }
    }}
>
    <form
        onsubmit={(e) => {
            e.preventDefault();
            applyBatch();
        }}
    >
        <div class="modal-head">
            <h2 id="batch-heading">
                {action === "move" ? "Move" : "Delete"}
                {batch.length}
                {batch.length === 1 ? "file" : "files"}{action === "delete"
                    ? "?"
                    : ""}
            </h2>
        </div>
        {#if action === "move"}
            <label>
                Destination folder
                <select bind:value={destination}>
                    {#if path}<option value="">Files</option>{/if}
                    {#each folders as folder (folder)}
                        {#if folder !== path}<option value={folder}>
                                {folder}
                            </option>{/if}
                    {/each}
                </select>
            </label>
        {:else}
            <p>
                Deleting these files will also remove them from your connected
                vault.
            </p>
        {/if}
        <ul>
            {#each batch.slice(0, 5) as file (file.id)}<li class="ellip">
                    {basename(file.path)}
                </li>{/each}
            {#if batch.length > 5}<li>and {batch.length - 5} more</li>{/if}
        </ul>
        {#if form.error}<p class="notice" role="alert">{form.error}</p>{/if}
        <div class="actions">
            <div class="flex-space"></div>
            <button
                type="button"
                class="secondary"
                disabled={form.busy}
                onclick={() => confirm.close()}
            >
                Cancel
            </button>
            <button class="primary" disabled={form.busy}>
                {action === "move" ? "Move files" : "Delete files"}
            </button>
        </div>
    </form>
</dialog>

<style>
    dialog select {
        display: block;
        margin-top: 8px;
        width: 100%;
        max-width: none;
    }
    ul {
        padding: 0;
        margin: 14px 0;
        font-size: 13px;
        color: var(--dim);
    }
    .pick {
        flex: none;
        cursor: pointer;
        width: 15px;
        height: 15px;
        margin: 0 5px 0 9px;
        accent-color: var(--accent);
    }

    .selection {
        position: sticky;
        top: 6px;
        z-index: 1;
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 4px;
        margin-bottom: 8px;
        border: 1px solid var(--line);
        background: var(--paper);
        padding: 5px 8px;
        border-radius: 9px;
        font-size: 13px;
        box-shadow: 0 2px 8px #2119120d;
    }

    .selection strong {
        margin-inline: 6px;
    }
    .chosen {
        background: var(--light-coral);
    }

    .browser-row:has(.ochre) {
        padding-left: 29px;
    }

    @media (max-width: 530px) {
        .selection .flex-space {
            flex-basis: 100%;
        }
    }

    .folder-actions {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
        margin-bottom: 18px;
    }

    .browser-row {
        display: flex;
        align-items: center;
        border-bottom: 1px solid var(--line);
    }

    .browser-row .file-row {
        min-width: 0;
        flex: 1;
        border: none;
    }
    .more {
        margin-right: 4px;
    }
    .heading-actions {
        margin-left: auto;
    }
</style>
