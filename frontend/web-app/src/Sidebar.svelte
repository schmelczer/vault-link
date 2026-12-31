<script lang="ts">
    import Plus from "@lucide/svelte/icons/plus";
    import Search from "@lucide/svelte/icons/search";
    import HardDrive from "@lucide/svelte/icons/hard-drive";
    import Trash2 from "@lucide/svelte/icons/trash-2";
    import Settings2 from "@lucide/svelte/icons/settings-2";
    import FileIcon from "./FileIcon.svelte";
    import FileTree from "./FileTree.svelte";
    import type { Workspace } from "./workspace.svelte";
    import type { FileDrag, BrowserItem } from "./file-drag";
    import type { Entry } from "./storage";
    import { formatBytes } from "sync-client/presentation";
    import { titleOf, withoutExtension } from "./files";

    let {
        workspace,
        drag,
        showMenu,
        openModal,
        storage
    }: {
        workspace: Workspace;
        drag: FileDrag;
        showMenu: (event: MouseEvent, item: BrowserItem) => void;
        openModal: (kind: "new" | "search" | "settings" | "trash") => void;
        storage: { quota: number; usage: number } | undefined;
    } = $props();

    let { ready, current, sync, openFile, openFolder } = $derived(workspace);

    const shortcut =
        typeof navigator !== "undefined" &&
        /Mac|iPhone|iPad/u.test(navigator.platform)
            ? "⌘"
            : "Ctrl";
</script>

<aside>
    <button
        class="brand"
        disabled={!ready}
        title="Workspace root"
        {...drag.folder("")}
        oncontextmenu={(event) => showMenu(event, { path: "" })}
        onclick={() => openFolder("")}
    >
        <svg width="35" height="35" viewBox="9 6 78 78" aria-hidden="true">
            <use href="./logo.svg#mark" />
        </svg>
        <span>VaultLink</span>
    </button>
    {#if current}
        <button
            class="primary new-note"
            disabled={!ready}
            onclick={() => openModal("new")}
        >
            <Plus size={18} />New note
        </button>
    {/if}
    <button
        class="searchbox"
        disabled={!ready}
        onclick={() => openModal("search")}
    >
        <Search size={16} /><span>Search</span><kbd>{shortcut} K</kbd>
    </button>

    {#snippet shortcuts(label: string, entries: Entry[])}
        {#if entries.length}
            <div class="nav-group recent-nav" aria-label={label}>
                <p class="eyeline">{label}</p>
                {#each entries as f (f.id)}
                    <button
                        data-file-id={f.id}
                        {...drag.item(f)}
                        oncontextmenu={(event) => showMenu(event, f)}
                        class="nav-item"
                        class:active={current?.id === f.id}
                        title={withoutExtension(f.path)}
                        onclick={() => openFile(f.id)}
                    >
                        <FileIcon {workspace} id={f.id} path={f.path} /><span
                            class="ellip"
                        >
                            {titleOf(f.path)}
                        </span>
                    </button>
                {/each}
            </div>
        {/if}
    {/snippet}

    <div class="sidebar-scroll">
        <div class="nav-group">
            <FileTree {workspace} {drag} {showMenu} />
        </div>
        {@render shortcuts("Starred files", workspace.starred)}
        {@render shortcuts("Recent files", workspace.recentFive)}
    </div>
    <div class="side-bottom">
        {#if sync.enabled}
            <button class="nav-item" onclick={() => openModal("trash")}>
                <Trash2 size={16} />Recently deleted
            </button>
        {/if}
        <button
            class="storage-button"
            disabled={!ready}
            onclick={() => openModal("settings")}
        >
            <span class="storage-icon"><HardDrive size={17} /></span>
            <span>
                <strong>Local storage</strong>
                <small>
                    {storage
                        ? `${formatBytes(storage.usage)} of ${formatBytes(storage.quota)} estimated`
                        : `${formatBytes(workspace.used)} in workspace files`}
                </small>
            </span>
            <Settings2 size={16} />
        </button>
        {#if storage && storage.quota > 0}
            <div class="meter">
                <i
                    style:width={Math.min(
                        100,
                        (100 * storage.usage) / storage.quota
                    ) + "%"}
                ></i>
            </div>
        {/if}
    </div>
</aside>
