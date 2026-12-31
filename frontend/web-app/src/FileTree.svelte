<script lang="ts">
    import { tick, untrack } from "svelte";
    import { SvelteSet } from "svelte/reactivity";
    import FileIcon from "./FileIcon.svelte";
    import type { Workspace } from "./workspace.svelte";
    import type { FileDrag, BrowserItem } from "./file-drag";
    import ChevronsUpDown from "@lucide/svelte/icons/chevrons-up-down";
    import ChevronsDownUp from "@lucide/svelte/icons/chevrons-down-up";
    import ChevronRight from "@lucide/svelte/icons/chevron-right";
    import Folder from "@lucide/svelte/icons/folder";
    import FolderOpen from "@lucide/svelte/icons/folder-open";
    import {
        basename,
        folderChain,
        folderOf,
        titleOf,
        withoutExtension
    } from "./files";

    let {
        workspace,
        drag,
        showMenu
    }: {
        workspace: Workspace;
        drag: FileDrag;
        showMenu: (event: MouseEvent, item: BrowserItem) => void;
    } = $props();

    let {
        treeFiles: files,
        folders,
        folder,
        selectedPath,
        ready
    } = $derived(workspace);

    const expanded = new SvelteSet<string>();
    let focusedPath = $state("");
    let tree: HTMLDivElement;

    // Group folders before files, including folders without any files.
    let children = $derived(
        Map.groupBy<string, BrowserItem>(
            [
                ...folders.map((path) => ({ path })),
                ...files.toSorted((a, b) => a.path.localeCompare(b.path))
            ],
            (item) => folderOf(item.path)
        )
    );

    let rows = $derived.by(() => {
        const result: {
            item: BrowserItem;
            level: number;
            position: number;
            siblings: number;
        }[] = [];

        function visit(items: BrowserItem[], level: number) {
            for (const [index, item] of items.entries()) {
                result.push({
                    item,
                    level,
                    position: index + 1,
                    siblings: items.length
                });

                if (!item.id && expanded.has(item.path)) {
                    visit(children.get(item.path) ?? [], level + 1);
                }
            }
        }

        visit(children.get("") ?? [], 1);
        return result;
    });

    const pageSize = 100;
    let limit = $state(pageSize);
    let selectedIndex = $derived(
        rows.findIndex(({ item }) => item.path === selectedPath)
    );
    let visible = $derived(rows.slice(0, Math.max(limit, selectedIndex + 1)));
    let tabPath = $derived(
        visible.some(({ item }) => item.path === focusedPath)
            ? focusedPath
            : visible[0]?.item.path
    );

    $effect(() => {
        // Reveal a selection made in the main pane, search, history or another shortcut.
        const ancestors = folderChain(folder);
        focusedPath = selectedPath;

        untrack(() => {
            for (const ancestor of ancestors) {
                expanded.add(ancestor);
            }
        });
    });

    $effect(() => {
        const directories = children;

        untrack(() => {
            for (const path of expanded) {
                if (!directories.has(path)) {
                    expanded.delete(path);
                }
            }
        });
    });

    function expandAll() {
        for (const path of folders) {
            expanded.add(path);
        }
    }

    function toggle(path: string) {
        if (!expanded.delete(path)) {
            expanded.add(path);
        }
    }

    function activate(event: MouseEvent, item: BrowserItem) {
        if (item.id) {
            void workspace.openFile(item.id);
        } else if (
            children.get(item.path)?.length &&
            ((event.target instanceof Element &&
                event.target.closest(".disclosure")) ||
                selectedPath === item.path)
        ) {
            toggle(item.path);
        } else {
            expanded.add(item.path);
            void workspace.openFolder(item.path);
        }
    }

    async function focusRow(index: number) {
        if (index >= visible.length) {
            limit = Math.max(visible.length + pageSize, index + 1);
            await tick();
        }

        (tree.children[index] as HTMLButtonElement | undefined)?.focus();
    }

    function keydown(event: KeyboardEvent, index: number) {
        if (event.altKey || event.ctrlKey || event.metaKey) {
            return;
        }

        const row = rows[index];
        if (!row) {
            return;
        }

        const { item, level } = row;
        let next = index;

        switch (event.key) {
            case "ArrowDown":
                next = Math.min(index + 1, rows.length - 1);
                break;

            case "ArrowUp":
                next = Math.max(index - 1, 0);
                break;

            case "Home":
                next = 0;
                break;

            case "End":
                next = rows.length - 1;
                break;

            case "ArrowRight":
                if (children.get(item.path)?.length) {
                    if (!expanded.has(item.path)) {
                        expanded.add(item.path);
                    } else {
                        next++;
                    }
                }
                break;

            case "ArrowLeft":
                if (
                    children.get(item.path)?.length &&
                    expanded.has(item.path)
                ) {
                    expanded.delete(item.path);
                } else if (level > 1) {
                    next = rows.findIndex(
                        ({ item: node }) => node.path === folderOf(item.path)
                    );
                }
                break;

            default:
                return;
        }

        event.preventDefault();

        if (next !== index) {
            void focusRow(next);
        }
    }
</script>

<nav aria-label="Workspace">
    <div class="tree-heading">
        <p class="eyeline">Workspace</p>
        <div class="flex-space"></div>
        <button
            class="icon"
            title="Expand all folders"
            aria-label="Expand all folders"
            onclick={expandAll}
        >
            <ChevronsUpDown size={15} />
        </button>
        <button
            class="icon"
            title="Collapse all folders"
            aria-label="Collapse all folders"
            onclick={() => expanded.clear()}
        >
            <ChevronsDownUp size={15} />
        </button>
    </div>
    <div role="tree" aria-label="File tree" bind:this={tree}>
        {#each visible as { item, level, position, siblings }, index (item.path)}
            {@const label = item.id ? titleOf(item.path) : basename(item.path)}
            {@const branch = !!children.get(item.path)?.length}
            {@const isOpen = branch && expanded.has(item.path)}
            {@const Icon = isOpen ? FolderOpen : Folder}
            <button
                {...drag.item(item)}
                {...item.id ? {} : drag.folder(item.path)}
                class="nav-item tree-row"
                role="treeitem"
                data-file-id={item.id}
                class:active={selectedPath === item.path}
                aria-label={label}
                aria-current={selectedPath === item.path ? "page" : undefined}
                aria-selected={selectedPath === item.path}
                aria-expanded={branch ? isOpen : undefined}
                aria-level={level}
                aria-posinset={position}
                aria-setsize={siblings}
                title={item.id ? withoutExtension(item.path) : item.path}
                style:--depth={level - 1}
                tabindex={item.path === tabPath ? 0 : -1}
                disabled={!ready}
                onfocus={() => (focusedPath = item.path)}
                onkeydown={(event) => keydown(event, index)}
                oncontextmenu={(event) => showMenu(event, item)}
                onclick={(event) => activate(event, item)}
            >
                <span
                    class:disclosure={branch}
                    class:expanded={isOpen}
                    class="chevron"
                    title={branch
                        ? isOpen
                            ? "Collapse folder"
                            : "Expand folder"
                        : undefined}
                >
                    {#if branch}<ChevronRight size={13} />{/if}
                </span>
                {#if item.id}
                    <FileIcon {workspace} id={item.id} path={item.path} />
                {:else}
                    <Icon size={16} />
                {/if}
                <span class="ellip">{label}</span>
            </button>
        {/each}
    </div>
    {#if visible.length < rows.length}
        <button class="nav-item" onclick={() => focusRow(visible.length)}>
            Show more in tree
        </button>
    {/if}
</nav>

<style>
    .tree-heading {
        display: flex;
        align-items: center;
        margin: -7px 0 3px 11px;
    }

    .tree-heading .icon {
        min-width: 28px;
    }

    .tree-row {
        min-height: 32px;
        padding: 0 8px 0 min(calc(var(--depth) * 13px), 40%);
        margin: 0;
        gap: 6px;
    }

    .chevron {
        flex: 0 0 22px;
        align-self: stretch;
        display: grid;
        place-items: center;
    }

    .chevron.expanded :global(svg) {
        transform: rotate(90deg);
    }

    @media (max-width: 760px) {
        .tree-row {
            min-height: 40px;
        }

        .chevron {
            flex-basis: 30px;
        }
    }
</style>
