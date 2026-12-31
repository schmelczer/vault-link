<script lang="ts">
    import { tick } from "svelte";
    import type { MenuCommand } from "./item-commands";

    import type { BrowserItem } from "./file-drag";
    import type { Workspace } from "./workspace.svelte";
    import { basename, titleOf } from "./files";
    import ArrowUpRight from "@lucide/svelte/icons/arrow-up-right";
    import Eye from "@lucide/svelte/icons/eye";
    import Pencil from "@lucide/svelte/icons/pencil";
    import Copy from "@lucide/svelte/icons/copy";
    import Star from "@lucide/svelte/icons/star";
    import Link from "@lucide/svelte/icons/link";
    import Download from "@lucide/svelte/icons/download";
    import Trash2 from "@lucide/svelte/icons/trash-2";
    import FolderPlus from "@lucide/svelte/icons/folder-plus";
    import FilePlus from "@lucide/svelte/icons/file-plus";

    let {
        workspace,
        run
    }: {
        workspace: Workspace;
        run: (command: MenuCommand, target: BrowserItem) => void;
    } = $props();

    let target = $state.raw<BrowserItem>();
    let menu = $state<HTMLDivElement>();
    let trigger: HTMLElement | undefined;
    let x = $state(0),
        y = $state(0);

    export async function show(event: MouseEvent, item: BrowserItem) {
        event.preventDefault();
        trigger =
            event.currentTarget instanceof HTMLElement
                ? event.currentTarget
                : undefined;

        const rect = trigger?.getBoundingClientRect();
        const atPointer =
            event.type === "contextmenu" && (event.clientX || event.clientY);
        x = atPointer ? event.clientX : (rect?.left ?? 8);
        y = atPointer ? event.clientY : (rect?.bottom ?? 8);
        target = item;

        await tick();

        if (menu) {
            x = Math.max(
                8,
                Math.min(x, window.innerWidth - menu.offsetWidth - 8)
            );
            y = Math.max(
                8,
                Math.min(y, window.innerHeight - menu.offsetHeight - 8)
            );
            menu.querySelector("button")?.focus({ preventScroll: true });
        }
    }

    function close() {
        target = undefined;
    }

    function outside(event: Event) {
        if (
            target &&
            event.target instanceof Node &&
            !menu?.contains(event.target)
        ) {
            close();
        }
    }

    function keydown(event: KeyboardEvent) {
        if (!menu) {
            return;
        }

        const items = Array.from(menu.querySelectorAll("button"));
        const index = items.findIndex(
            (button) => document.activeElement === button
        );
        let next;

        switch (event.key) {
            case "ArrowUp":
                next = (index + items.length - 1) % items.length;
                break;
            case "ArrowDown":
                next = (index + 1) % items.length;
                break;
            case "Home":
                next = 0;
                break;
            case "End":
                next = items.length - 1;
                break;
            case "Escape":
                event.preventDefault();
                event.stopPropagation();
                close();
                trigger?.focus();
                return;
            default:
                return;
        }

        event.preventDefault();
        items[next]?.focus();
    }
</script>

<svelte:window
    onpointerdowncapture={outside}
    onfocusin={outside}
    onresize={close}
    onscrollcapture={outside}
    onblur={close}
/>
{#if target}
    {@const item = target}
    {@const label = item.id
        ? titleOf(item.path)
        : basename(item.path) || "Workspace root"}

    {#snippet option(command: MenuCommand, name: string, Icon: typeof Star)}
        <button
            role="menuitem"
            tabindex="-1"
            class:danger={command.startsWith("delete")}
            onclick={() => {
                run(command, item);
                close();
            }}
        >
            <Icon size={16} />{name}
        </button>
    {/snippet}

    <div
        class="item-menu"
        role="menu"
        tabindex="-1"
        aria-label={label}
        bind:this={menu}
        style:left={x + "px"}
        style:top={y + "px"}
        onkeydown={keydown}
    >
        <p class="ellip">{label}</p>
        {@render option("open", "Open", ArrowUpRight)}
        {#if item.id}
            {@render option("preview", "Quick Look", Eye)}
            {@render option("rename", "Rename", Pencil)}
            {@render option("duplicate", "Duplicate", Copy)}
            {@render option(
                "star",
                workspace.file(item.id)?.starred ? "Remove star" : "Star file",
                Star
            )}
            {@render option("download", "Download", Download)}
        {:else}
            {@render option("new", "New note", FilePlus)}
            {@render option("new-folder", "New folder", FolderPlus)}
            {#if item.path}{@render option(
                    "edit-folder",
                    "Rename or move folder",
                    Pencil
                )}{/if}
        {/if}
        {@render option("copy", "Copy link", Link)}
        {#if item.path}
            <hr />
            {@render option(
                item.id ? "delete" : "delete-folder",
                item.id ? "Delete file" : "Delete folder",
                Trash2
            )}
        {/if}
    </div>
{/if}

<style>
    .item-menu {
        position: fixed;
        z-index: 10;
        width: min(214px, calc(100vw - 16px));
        max-height: calc(100dvh - 16px);
        overflow-y: auto;
        background: var(--paper);
        box-shadow:
            0 9px 34px #16121726,
            0 2px 6px #1612170d;
        padding: 5px;
        border: 1px solid var(--line);
        border-radius: 11px;
    }

    p {
        color: var(--dim);
        font-size: 12px;
        padding: 6px 10px;
    }

    button {
        display: flex;
        gap: 10px;
        align-items: center;
        padding: 9px 10px;
        font-size: 13px;
        width: 100%;
        border-radius: 6px;
    }

    button:hover,
    button:focus-visible {
        outline: none;
        background: var(--hover);
    }

    .danger {
        color: var(--coral);
    }
    hr {
        border: 0;
        border-top: 1px solid var(--line);
        margin: 4px;
    }
</style>
