<script lang="ts">
    import { onMount } from "svelte";
    import { Workspace } from "./workspace.svelte";
    import { useWorkspaceHandoff } from "./workspace-handoff.svelte";
    import { createItemCommands } from "./item-commands";
    import WorkspaceHeader from "./WorkspaceHeader.svelte";
    import { Imports } from "./imports";
    import { message, Submission } from "./forms.svelte";
    import ChevronRight from "@lucide/svelte/icons/chevron-right";
    import ArrowLeft from "@lucide/svelte/icons/arrow-left";
    import FileIcon from "./FileIcon.svelte";
    import FileModification from "./FileModification.svelte";
    import Star from "@lucide/svelte/icons/star";
    import Sidebar from "./Sidebar.svelte";
    import SidebarResize from "./SidebarResize.svelte";
    import QuickLook from "./QuickLook.svelte";
    import ItemMenu from "./ItemMenu.svelte";
    import { FileDrag, type BrowserItem } from "./file-drag";
    import Upload from "@lucide/svelte/icons/upload";
    import X from "@lucide/svelte/icons/x";
    import Info from "@lucide/svelte/icons/info";
    import Check from "@lucide/svelte/icons/check";
    import LoaderCircle from "@lucide/svelte/icons/loader-circle";
    import type DocumentView from "./Document.svelte";
    import WorkspaceDialog from "./WorkspaceDialog.svelte";
    import FileBrowser from "./FileBrowser.svelte";
    import Database from "./Database.svelte";
    import { offlineShell } from "./offline";
    import { estimateStorage, type Entry, type UndoAction } from "./storage";
    import { formatBytes } from "sync-client/presentation";
    import { isBase, titleOf } from "./files";

    let Document = $state.raw<typeof DocumentView>();

    async function loadDocument() {
        Document ??= (await import("./Document.svelte")).default;
    }

    const workspace = new Workspace(
        report,
        () => {
            mobileNav = false;
            dialog?.closeModal();
        },
        loadDocument
    );

    const { openFile, openFolder } = workspace;
    const drag = new FileDrag(workspace, report);
    const imports = new Imports(
        workspace,
        (path) => doc?.insertAttachment(path),
        report
    );
    const { progress } = imports;

    let { ready, db, current, currentFile, folder, files, sync } =
        $derived(workspace);
    let selectedPath = $derived(workspace.selectedPath);
    let origin = $derived(workspace.rowOrigin);
    let table = $derived(
        origin ??
            (workspace.table || (currentFile && isBase(currentFile.path))
                ? { folder, base: currentFile?.id }
                : undefined)
    );

    let paused: HTMLDialogElement;
    let menu: ItemMenu;
    let preview = $state<QuickLook>();
    let browser = $state<FileBrowser>();

    function look(id: string) {
        const list = browser?.ordered() ?? [];
        preview?.show(id, list.some((file) => file.id === id) ? list : files);
    }

    let doc = $state<DocumentView>(),
        mobileNav = $state(false),
        collapsed = $state(false);
    let scrolled = $state(false);

    let dialog = $state<WorkspaceDialog>();
    let modal = $derived(dialog?.isOpen());
    let sort = $state("name");
    const form = new Submission();

    let toast = $state(""),
        toastTimer: ReturnType<typeof setTimeout> | undefined;

    let sidebarWidth = $state(248);
    const mobileWidth = "(max-width: 760px)";

    let storage = $state.raw<Awaited<ReturnType<typeof estimateStorage>>>();
    let storageRequest = 0;

    async function refreshStorage() {
        const request = ++storageRequest;
        const estimate = await estimateStorage();

        if (request === storageRequest) {
            storage = estimate;
        }
    }

    let undo = $state.raw<UndoAction>();

    function dismissToast() {
        clearTimeout(toastTimer);
        toast = "";
        undo = undefined;
    }

    function offer(action: UndoAction) {
        dismissToast();
        toast = action.message;
        undo = action;
        toastTimer = setTimeout(dismissToast, 15000);
    }

    async function revert() {
        const action = undo;
        if (!action) {
            return;
        }

        dismissToast();

        try {
            await workspace.undo(action);
        } catch (error) {
            report(error);
        }
    }

    function report(e: unknown) {
        dismissToast();
        toast = message(e);
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => (toast = ""), 10000);
    }

    const handoff = useWorkspaceHandoff({
        workspace,
        dialog: () => paused,
        busy: () => form.busy || !!$progress,
        report,
        offer,
        refreshStorage,
        dismissToast
    });

    onMount(() => {
        const width = window.matchMedia(mobileWidth);

        const resized = () => {
            if (!width.matches) {
                mobileNav = false;
            }
        };

        width.addEventListener("change", resized);

        return () => {
            width.removeEventListener("change", resized);
            clearTimeout(toastTimer);
        };
    });

    async function openModal(
        ...args: Parameters<WorkspaceDialog["openModal"]>
    ) {
        if (!paused.open) {
            await dialog?.openModal(...args);
        }
    }

    function showMenu(event: MouseEvent, item: BrowserItem) {
        void menu.show(event, item);
    }

    const runCommand = createItemCommands({
        workspace,
        look,
        report,
        offer,
        openModal
    });

    function toggleNavigation() {
        if (window.matchMedia(mobileWidth).matches) {
            mobileNav = !mobileNav;
        } else {
            collapsed = !collapsed;
        }
    }

    function keys(event: KeyboardEvent) {
        if (
            paused.open ||
            event.defaultPrevented ||
            (document.querySelector("dialog[open]") && !modal)
        ) {
            return;
        }

        if (
            !modal &&
            event.key === " " &&
            event.target instanceof HTMLElement
        ) {
            const id =
                event.target.closest<HTMLElement>("[data-file-id]")?.dataset
                    .fileId;
            const selected =
                id ??
                (event.target === document.body
                    ? browser?.activeId()
                    : undefined);

            if (selected) {
                event.preventDefault();
                look(selected);

                return;
            }
        }

        if (
            !modal &&
            (event.key === "ContextMenu" ||
                (event.key === "F10" && event.shiftKey)) &&
            event.target instanceof HTMLElement &&
            event.target.closest(".nav-item, .file-row")
        ) {
            event.preventDefault();
            event.target.dispatchEvent(
                new MouseEvent("contextmenu", {
                    bubbles: true,
                    cancelable: true
                })
            );

            return;
        }

        if (event.key === "Escape" && mobileNav) {
            mobileNav = false;
        }

        if (!ready || modal || !(event.metaKey || event.ctrlKey)) {
            return;
        }

        if (event.key.toLowerCase() === "k") {
            event.preventDefault();
            void openModal("search");
        }

        if (event.shiftKey && event.key.toLowerCase() === "n") {
            event.preventDefault();
            void openModal("new");
        }
    }

    const date = new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric"
    }).format;
</script>

<svelte:window
    onkeydown={keys}
    onpopstate={() => !paused.open && workspace.restoreRoute()}
    ononline={sync.reconnect}
    onoffline={sync.reconnect}
    ondragovercapture={(event) => imports.drop(event, paused.open || !!modal)}
    ondropcapture={(event) => imports.drop(event, paused.open || !!modal)}
    onpastecapture={(event) => imports.paste(event, paused.open || !!modal)}
/>

<svelte:head>
    <title
        >{currentFile ? titleOf(currentFile.path) : folder}{selectedPath
            ? " · "
            : ""}VaultLink</title
    >
</svelte:head>

<input
    type="file"
    webkitdirectory
    multiple
    hidden
    bind:this={imports.folderPicker}
    onchange={imports.selected}
/>
<input
    type="file"
    multiple
    hidden
    bind:this={imports.picker}
    onchange={imports.selected}
/>

{#snippet fileDetails(file: Entry, detail?: string)}
    <span class="tile small sage">
        <FileIcon {workspace} id={file.id} path={file.path} size={19} />
    </span>
    <span class="row-copy">
        <strong>{titleOf(file.path)}</strong><small>
            {detail ?? formatBytes(file.size)}
        </small>
    </span>
    {#if file.starred}<Star size={13} class="starred" />{/if}
    {#if detail !== undefined}
        <small class="row-date">{date(file.modified)}</small>
        <ChevronRight size={15} />
    {:else}
        <FileModification {workspace} {file} />
    {/if}
{/snippet}

<div
    class="app"
    style:--sidebar-width={sidebarWidth + "px"}
    class:collapsed
    class:drawer={mobileNav}
>
    {#if mobileNav}<button
            class="scrim"
            aria-label="Close navigation"
            onclick={() => (mobileNav = false)}
        ></button>{/if}

    <Sidebar {workspace} {drag} {showMenu} {openModal} {storage} />
    {#if !collapsed}<SidebarResize bind:width={sidebarWidth} />{/if}
    <main inert={mobileNav} class:peeking={!!origin}>
        <WorkspaceHeader
            {workspace}
            {drag}
            {report}
            {openModal}
            {toggleNavigation}
        />

        {#if $progress}
            <div class="import-progress" role="status">
                <Upload size={15} />
                <span>Importing files</span>
                <progress
                    aria-label="Importing files"
                    max={$progress.total}
                    value={$progress.done}
                ></progress>
                <span>
                    {$progress.done.toLocaleString()} of {$progress.total.toLocaleString()}
                </span>
            </div>
        {/if}

        {#if ready && table}
            <div class="main-scroll" inert={!!origin}>
                {#key table.base ?? "folder:" + table.folder}
                    <Database
                        {db}
                        {files}
                        folder={table.folder}
                        base={table.base
                            ? workspace.file(table.base)
                            : undefined}
                        showFiles={() => openFolder(folder)}
                        open={openFile}
                        peek={workspace.openRow}
                        history={() => openModal("history")}
                        refresh={() => current?.refresh().catch(report)}
                        {report}
                    />
                {/key}
            </div>
            {#if origin}
                <button
                    class="row-shade"
                    aria-label="Return to table"
                    onclick={workspace.goBack}
                ></button>
            {/if}
        {/if}

        {#if !table || origin}
            <div
                class="main-scroll"
                class:row-pane={!!origin}
                class:note={current?.snapshot.text !== undefined}
                class:scrolled
                onscroll={(event) =>
                    (scrolled = event.currentTarget.scrollTop > 0)}
            >
                {#if origin}
                    <div class="row-actions">
                        <button class="secondary" onclick={workspace.goBack}>
                            <ArrowLeft size={15} />Back to table
                        </button>
                        <button
                            class="secondary"
                            onclick={() => (workspace.rowOrigin = undefined)}
                        >
                            Open full page
                        </button>
                    </div>
                {/if}

                {#if sync.unavailable}<p class="notice" role="alert">
                        {sync.unavailable}
                    </p>{/if}
                {#if $offlineShell === "failed"}<p class="notice" role="alert">
                        Offline launch is unavailable. Reopen online to finish
                        installation.
                    </p>{/if}

                {#if handoff.fatal}<section class="canvas">
                        <h1>Open workspace</h1>
                        <p>{handoff.fatal}</p>
                        <button
                            class="primary"
                            onclick={() => location.reload()}
                        >
                            Try again
                        </button>
                    </section>
                {:else if !ready}<section class="canvas" role="status">
                        {handoff.waiting || "Opening workspace…"}
                    </section>
                {:else if !current}
                    {#key folder}
                        <FileBrowser
                            bind:this={browser}
                            bind:sort
                            {workspace}
                            {imports}
                            {openModal}
                            {report}
                            {look}
                            {fileDetails}
                            {drag}
                            {showMenu}
                        />
                    {/key}
                {:else if Document}
                    {#key current.id}<Document
                            bind:this={doc}
                            session={current}
                            {workspace}
                            {report}
                            ondelete={() => openModal("delete")}
                            onhistory={() => openModal("history")}
                            onattach={() => openModal("link")}
                        />{/key}
                {/if}

                {#if current?.snapshot.text !== undefined}
                    {@const words =
                        current.savedText.match(/\S+/gu)?.length ?? 0}
                    <footer class="document-column">
                        <div class="editor-foot">
                            <span>
                                {#if current.dirty}<LoaderCircle
                                        size={13}
                                    />{:else}<Check size={14} />{/if}
                                {current.problem
                                    ? "Draft needs saving"
                                    : current.dirty
                                      ? "Saving…"
                                      : sync.savedLabel}
                            </span>
                            <span>
                                {words.toLocaleString()}
                                {words === 1 ? "word" : "words"}
                            </span>
                        </div>
                    </footer>
                {/if}
            </div>
        {/if}
    </main>
</div>

{#if ready}<QuickLook bind:this={preview} {workspace} />{/if}
<ItemMenu
    bind:this={menu}
    {workspace}
    run={(command, target) => runCommand(command, target).catch(report)}
/>
<WorkspaceDialog
    bind:this={dialog}
    {workspace}
    {form}
    {imports}
    {fileDetails}
    {storage}
    {report}
    attach={(path) => doc?.insertAttachment(path)}
    onOpen={(kind) => {
        mobileNav = false;

        if (kind === "settings") {
            void refreshStorage();
        }
    }}
/>

<dialog
    class="paused"
    bind:this={paused}
    aria-label="Workspace paused"
    oncancel={(event) => event.preventDefault()}
>
    {#if handoff.fatal}
        <p role="alert">{handoff.fatal}</p>
        <button class="primary" onclick={() => location.reload()}>
            Try again
        </button>
    {:else}
        <p role="status">{handoff.waiting || "Editing in another tab"}</p>
    {/if}
</dialog>

{#if toast}<div class="toast" role="status">
        <Info size={17} /><span>{toast}</span>{#if undo}<button
                class="undo-action"
                aria-label="Undo file action"
                onclick={revert}
            >
                Undo
            </button>{/if}<button
            class="icon"
            aria-label="Dismiss message"
            onclick={dismissToast}
        >
            <X size={15} />
        </button>
    </div>{/if}

<style>
    .paused {
        margin-bottom: max(18px, env(safe-area-inset-bottom));
        width: fit-content;
        max-width: min(95vw, 480px);
        padding: 9px 15px;
        font-size: 13px;
    }

    .paused::backdrop {
        background: transparent;
    }

    .peeking {
        position: relative;
    }
    .row-shade,
    .row-pane {
        position: absolute;
        inset: 58px 0 0;
        z-index: 2;
    }
    .row-shade {
        background: #302b2733;
    }

    .row-pane {
        left: auto;
        width: min(740px, 82%);
        background: var(--paper);
        border-left: 1px solid var(--line);
        box-shadow: -10px 0 30px #251e1912;
    }

    .row-actions {
        display: flex;
        justify-content: space-between;
        padding: 14px 18px 0;
    }
    .row-pane :global(.document) {
        padding-block-start: 24px;
    }

    @media (max-width: 760px) {
        .row-shade,
        .row-pane {
            width: 100%;
            top: calc(53px + env(safe-area-inset-top));
        }
    }
</style>
