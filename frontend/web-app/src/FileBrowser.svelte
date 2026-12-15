<script lang="ts">
    import type { Snippet } from "svelte";
    import Folder from "@lucide/svelte/icons/folder";
    import FolderPlus from "@lucide/svelte/icons/folder-plus";
    import Ellipsis from "@lucide/svelte/icons/ellipsis";
    import type { FileDrag, BrowserItem } from "./file-drag";
    import Pencil from "@lucide/svelte/icons/pencil";
    import Trash2 from "@lucide/svelte/icons/trash-2";
    import Plus from "@lucide/svelte/icons/plus";
    import Upload from "@lucide/svelte/icons/upload";
    import Search from "@lucide/svelte/icons/search";
    import { basename, folderOf, titleOf } from "./files";
    import type { Entry } from "./storage";

    let {
        path,
        folders,
        files,
        row,
        open,
        create,
        importFiles,
        importFolder,
        newFolder,
        editFolder,
        deleteFolder,
        drag,
        showMenu,
        sort = $bindable("name")
    }: {
        path: string;
        folders: string[];
        files: Entry[];
        row: Snippet<[Entry]>;
        open: (path: string) => void;
        create: () => void;
        importFiles: () => void;
        importFolder: () => void;
        newFolder: () => void;
        editFolder: () => void;
        deleteFolder: () => void;
        drag: FileDrag;
        showMenu: (event: MouseEvent, item: BrowserItem) => void;
        sort?: string;
    } = $props();
    let filter = $state("");
    let query = $derived(filter.trim().toLowerCase());
    const matches = (item: string) =>
        folderOf(item) === path && basename(item).toLowerCase().includes(query);
    let children = $derived(folders.filter(matches));
    let contents = $derived(
        files
            .filter((file) => matches(file.path))
            .sort(
                (a, b) =>
                    (sort === "recent" ? b.modified - a.modified : 0) ||
                    a.path.localeCompare(b.path)
            )
    );
    let limit = $state(100);
</script>

{#snippet more(item: BrowserItem)}
    <button class="icon more" aria-label={"Actions for " + (item.id ? titleOf(item.path) : basename(item.path))}
        aria-haspopup="menu" onclick={event => showMenu(event, item)}>
        <Ellipsis size={17} />
    </button>
{/snippet}
<section class="canvas folders">
    <div class="folder-actions">
        <button class="primary" onclick={create}><Plus size={16} />New note</button>
        <button class="secondary" onclick={newFolder}><FolderPlus size={16} />New folder</button>
        <button class="secondary" onclick={importFiles}><Upload size={16} />Import files</button>
        <button class="secondary" onclick={importFolder}><Folder size={16} />Import folder</button>
        {#if path}
            <div class="heading-actions">
                <button class="icon" title="Rename or move folder" aria-label="Rename or move folder"
                    onclick={editFolder}><Pencil size={17} /></button>
                <button class="icon" title="Delete folder" aria-label="Delete folder"
                    onclick={deleteFolder}><Trash2 size={17} /></button>
            </div>
        {/if}
    </div>
    <div class="list-tools">
        <div class="inline-search">
            <Search size={16} /><input
                aria-label="Filter files and folders"
                placeholder="Filter this folder…"
                bind:value={filter}
                oninput={() => (limit = 100)}
            />
        </div>
        <select aria-label="Sort files" bind:value={sort}>
            <option value="name">Name A–Z</option>
            <option value="recent">Recently modified</option>
        </select>
    </div>
    {#if children.length || contents.length}
        <div class="file-list">
            {#each children.slice(0, limit) as folder (folder)}
                <div class="browser-row">
                    <button class="file-row" {...drag.item({path: folder})} {...drag.folder(folder)}
                        oncontextmenu={event => showMenu(event, { path: folder })} onclick={() => open(folder)}>
                        <span class="tile small ochre"><Folder size={19} /></span>
                        <span class="row-copy"><strong>{basename(folder)}</strong></span>
                    </button>
                    {@render more({ path: folder })}
                </div>
            {/each}
            {#each contents.slice(0, Math.max(0, limit - children.length)) as file (file.id)}
                <div class="browser-row">{@render row(file)}{@render more(file)}</div>
            {/each}
            {#if children.length + contents.length > limit}
                <button class="secondary" onclick={() => (limit += 100)}>Show more items</button>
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

<style>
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
    .browser-row :global(.file-row) { flex: 1; border: none; }
    .more { margin-right: 4px; }
    .heading-actions { margin-left: auto; }
</style>
