<script lang="ts">
    import { onMount, tick } from "svelte";
    import { appendSuffix, getPathKey } from "sync-client";
    import { Workspace } from "./workspace.svelte";
    import { coordinateWriter } from "./workspace-writer";
    import { Imports, requestPersistence } from "./imports";
    import { message, Submission } from "./forms.svelte";
    import Star from "@lucide/svelte/icons/star";
    import Plus from "@lucide/svelte/icons/plus";
    import Search from "@lucide/svelte/icons/search";
    import Settings2 from "@lucide/svelte/icons/settings-2";
    import ChevronRight from "@lucide/svelte/icons/chevron-right";
    import ArrowLeft from "@lucide/svelte/icons/arrow-left";
    import House from "@lucide/svelte/icons/house";
    import SidebarResize from "./SidebarResize.svelte";
    import QuickLook from "./QuickLook.svelte";
    import FileIcon from "./FileIcon.svelte";
    import ItemMenu, { type MenuCommand } from "./ItemMenu.svelte";
    import { FileDrag, type BrowserItem } from "./file-drag";
    import PanelLeft from "@lucide/svelte/icons/panel-left";
    import Upload from "@lucide/svelte/icons/upload";
    import HardDrive from "@lucide/svelte/icons/hard-drive";
    import X from "@lucide/svelte/icons/x";
    import Info from "@lucide/svelte/icons/info";
    import Check from "@lucide/svelte/icons/check";
    import LoaderCircle from "@lucide/svelte/icons/loader-circle";
    import SearchFiles from "./SearchFiles.svelte";
    import type DocumentView from "./Document.svelte";
    import SyncActivity from "./SyncActivity.svelte";
    import SettingsForm from "./SettingsForm.svelte";
    import FileForm from "./FileForm.svelte";
    import FolderForm from "./FolderForm.svelte";
    import FileHistory from "./FileHistory.svelte";
    import FileTitle from "./FileTitle.svelte";
    import FileBrowser from "./FileBrowser.svelte";
    import Database from "./Database.svelte";
    import FileTree from "./FileTree.svelte";
    import { offlineShell } from "./offline";
    import { estimateStorage, type Entry, type FolderSnapshot, type UndoAction } from "./storage";
    import {
        basename,
        downloadFile,
        folderChain,
        folderOf,
        isBase,
        inFolder,
        formatBytes,
        titleOf,
        withoutExtension
    } from "./files";

    type Modal =
        | { kind: "new"; folder: string; initial: string }
        | { kind: "rename" | "delete"; file: Entry }
        | { kind: "new-folder" | "edit-folder"; path: string }
        | { kind: "delete-folder"; snapshot: FolderSnapshot }
        | { kind: "activity" | "settings" | "search" | "link" | "history" };

    let Document = $state.raw<typeof DocumentView>();

    async function loadDocument() {
        Document ??= (await import("./Document.svelte")).default;
    }

    const workspace = new Workspace(
        report,
        () => {
            mobileNav = false;
            closeModal();
        },
        loadDocument
    );

    const { openFile, openFolder } = workspace;
    const drag = new FileDrag(workspace, report);
    const imports = new Imports(workspace, (path) => doc?.insertAttachment(path), report);
    const { progress } = imports;

    let { ready, db, current, currentFile, folder, folders, files, sync } = $derived(workspace);
    let selectedPath = $derived(workspace.selectedPath);
    let origin = $derived(workspace.rowOrigin);
    let table = $derived(origin ?? (workspace.table || (currentFile && isBase(currentFile.path))
        ? { folder, base: currentFile?.id } : undefined));

    let { client, online } = $derived(sync);
    let currentSync = $derived(sync.file);

    let fatal = $state("");
    let waiting = $state("");
    let paused: HTMLDialogElement;
    let menu: ItemMenu;
    let preview = $state<QuickLook>();
    let browser = $state<FileBrowser>();

    function look(id: string) {
        const list = browser?.ordered() ?? [];
        preview?.show(id, list.some(file => file.id === id) ? list : files);
    }

    let doc = $state<DocumentView>(),
        mobileNav = $state(false),
        collapsed = $state(false);
    let scrolled = $state(false);

    let modal = $state.raw<Modal>();
    let dialog: HTMLDialogElement;
    let pressedBackdrop = false;
    let sort = $state("name");
    const form = new Submission();

    let toast = $state(""),
        toastTimer: ReturnType<typeof setTimeout> | undefined;

    let sidebarWidth = $state(248);
    let trail = $state<HTMLElement>();

    $effect(() => {
        if (selectedPath && trail) {
            trail.scrollLeft = trail.scrollWidth;
        }
    });

    const mobileWidth = "(max-width: 760px)";
    const shortcut =
        typeof navigator !== "undefined" && /Mac|iPhone|iPad/u.test(navigator.platform)
            ? "⌘"
            : "Ctrl";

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
        if (!action) { return; }

        dismissToast();

        try {
            await current?.flush();

            const {folderMove} = action;
            const path = folder;
            const generation = workspace.generation;

            await action.run();

            if (folderMove && !current && workspace.generation === generation &&
                (path === folderMove.to || path.startsWith(folderMove.to + "/"))) {
                await openFolder(folderMove.from + path.slice(folderMove.to.length), false);
            }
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

    let idle: PromiseWithResolvers<void> | undefined;

    $effect(() => {
        if (!form.busy && !$progress) {
            idle?.resolve();
            idle = undefined;
        }
    });

    async function saveBeforeHandoff() {
        // A modal makes the whole workspace inert, including other dialogs.
        // Closing it on return restores focus to the previous editor.
        paused.showModal();

        try {
            if (form.busy || $progress) {
                idle = Promise.withResolvers<void>();
                await idle.promise;
            }

            await current?.pendingRename;

            while (current?.dirty) {
                await current.flush();
            }
        } catch (error) {
            paused.close();
            throw error;
        }
    }

    onMount(() => {
        if (!window.isSecureContext || !navigator.locks) {
            fatal =
                "Open this workspace over HTTPS or localhost in a browser with Web Locks support.";
            return;
        }

        const stop = coordinateWriter({
            open: async () => {
                await workspace.open();
                workspace.db.onUndo = offer;
                void refreshStorage();
                paused.close();
            },
            save: saveBeforeHandoff,
            close: async () => {
                await workspace.close();
                dismissToast();
            },
            waiting: (text) => (waiting = text),
            report,
            fatal: (error) => (fatal = message(error))
        });

        const resume = () => {
            if (paused.open) {
                return;
            }

            if (document.hidden) {
                void current?.flush().catch(report);
            } else {
                void refreshStorage();
                sync.reconnect();
            }
        };

        const leave = (event: BeforeUnloadEvent) => {
            if (current?.dirty) {
                event.preventDefault();
            }
        };

        const width = window.matchMedia(mobileWidth);

        const resized = () => {
            if (!width.matches) {
                mobileNav = false;
            }
        };

        width.addEventListener("change", resized);
        window.addEventListener("beforeunload", leave);
        document.addEventListener("visibilitychange", resume);

        return () => {
            window.removeEventListener("beforeunload", leave);
            document.removeEventListener("visibilitychange", resume);
            width.removeEventListener("change", resized);
            clearTimeout(toastTimer);
            stop();
        };
    });

    function closeModal() {
        pressedBackdrop = false;
        dialog?.close();
        modal = undefined;
    }

    function onBackdrop(event: MouseEvent) {
        if (event.target !== dialog || !dialog.open) {
            return false;
        }

        // The browser targets the dialog for both its padding and its backdrop.
        const { left, right, top, bottom } = dialog.getBoundingClientRect();
        return event.clientX < left || event.clientX >= right ||
            event.clientY < top || event.clientY >= bottom;
    }

    function showMenu(event: MouseEvent, item: BrowserItem) {
        void menu.show(event, item);
    }

    function suggestPath(path: string, suffix = "") {
        const occupied = new Set([...workspace.treeFiles.map(file => file.path), ...folders].map(getPathKey));
        const parent = folderOf(path);
        const filename = basename(path);

        for (let n = 1; ; n++) {
            const name = appendSuffix(filename, n === 1 ? suffix : `${suffix} ${n}`);
            const candidate = inFolder(parent, name);

            if (!occupied.has(getPathKey(candidate))) {
                return candidate;
            }
        }
    }

    async function runCommand(command: MenuCommand, item: BrowserItem) {
        const file = item.id ? db.entry(item.id) : undefined;
        if (item.id ? file?.path !== item.path : item.path && !folders.includes(item.path)) {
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
            url.hash = file ? "file=" + file.id : item.path ? "folder=" + encodeURIComponent(item.path) : "";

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

            if (current?.id === file.id) {
                await current.flush();
            }

            const snapshot = await db.snapshot(file.id);
            if (!snapshot || snapshot.entry.path !== file.path) {
                throw new Error("The file has moved or was deleted.");
            }

            if (command === "download") {
                downloadFile(file.path, snapshot.blob);
                return;
            }

            const next = suggestPath(file.path, " copy");
            const copy = await db.create(next, snapshot.blob);
            offer({message: "Created " + basename(next), run: () => db.deleteSelection([copy], false)});

            return;
        }

        await openModal(command, item.path, file);
    }

    async function openModal(next: Modal["kind"], path = folder, file = currentFile) {
        if (!ready || paused.open || form.busy) {
            return;
        }

        if (next === "settings" && !client && !sync.unavailable) {
            return;
        }

        if (next === "delete" || next === "delete-folder" || next === "rename") {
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
            const initial = titleOf(suggestPath(inFolder(path, "Untitled.md")));
            modal = { kind: next, folder: path, initial };
        } else if (next === "new-folder" || next === "edit-folder") {
            modal = { kind: next, path };
        } else {
            modal = { kind: next };
        }

        if (next === "settings") {
            void refreshStorage();
        }

        form.error = "";
        mobileNav = false;

        await tick();

        if (!dialog.open) {
            dialog.showModal();
        }

        if (next === "search" || next === "link") {
            dialog.querySelector("input")?.focus();
        }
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
                await db.rename(action.file.path, path, "local", action.file.id);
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
        doc?.insertAttachment(entry.path);
    }

    function keys(event: KeyboardEvent) {
        if (paused.open || event.defaultPrevented || document.querySelector("dialog[open]") && !modal) { return; }

        if (!modal && event.key === " " && event.target instanceof HTMLElement) {
            const id = event.target.closest<HTMLElement>("[data-file-id]")?.dataset.fileId;
            const selected = id ?? (event.target === document.body ? browser?.activeId() : undefined);

            if (selected) {
                event.preventDefault();
                look(selected);

                return;
            }
        }

        if (!modal && (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))
            && event.target instanceof HTMLElement && event.target.closest(".nav-item, .file-row")) {
            event.preventDefault();
            event.target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));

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

    function lastEditor(file: Entry) {
        // Sync can change attribution without changing the local file.
        void sync.attempt;
        return client?.getSyncedDocument(file.path, file.id)?.userId;
    }

    const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format;
    const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format;
    const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" }).format;
</script>

<svelte:window
    onpointerdown={(event) => (pressedBackdrop = event.button === 0 && onBackdrop(event))}
    onclick={(event) => {
        if (pressedBackdrop && onBackdrop(event)) {
            closeModal();
        }

        pressedBackdrop = false;
    }}
    onkeydown={keys}
    onpopstate={() => !paused.open && workspace.restoreRoute()}
    ononline={sync.reconnect}
    onoffline={sync.reconnect}
    ondragovercapture={(event) => imports.drop(event, paused.open || !!modal)}
    ondropcapture={(event) => imports.drop(event, paused.open || !!modal)}
    onpastecapture={(event) => imports.paste(event, paused.open || !!modal)}
/>

<svelte:head>
    <title>{currentFile ? titleOf(currentFile.path) : folder}{selectedPath ? " · " : ""}VaultLink</title>
</svelte:head>

<input
    type="file"
    webkitdirectory
    multiple
    hidden
    bind:this={imports.folderPicker}
    onchange={imports.selected}
/>
<input type="file" multiple hidden bind:this={imports.picker} onchange={imports.selected} />

{#snippet modification(file: Entry)}
    {@const editor = lastEditor(file)}
    <small class="row-date modification" id={"modified-" + file.id}>
        <time datetime={new Date(file.modified).toISOString()} title={timestamp(file.modified)}>
            <span>{date(file.modified)}</span>
            <span>{time(file.modified)}</span>
        </time>
        {#if editor}
            <span class="ellip" title={"Last edited by " + editor}>
                <span class="editor-label">Last edited</span> by {editor}
            </span>
        {/if}
    </small>
{/snippet}

{#snippet fileDetails(file: Entry, detail?: string)}
    <span class="tile small sage"><FileIcon {workspace} id={file.id} path={file.path} size={19} /></span>
    <span class="row-copy">
        <strong>{titleOf(file.path)}</strong><small>{detail ?? formatBytes(file.size)}</small>
    </span>
    {#if file.starred}<Star size={13} class="starred" />{/if}
    {#if detail !== undefined}
        <small class="row-date">{date(file.modified)}</small>
        <ChevronRight size={15} />
    {:else}
        {@render modification(file)}
    {/if}
{/snippet}

<div class="app" style:--sidebar-width={sidebarWidth + "px"} class:collapsed class:drawer={mobileNav}>
    {#if mobileNav}<button
            class="scrim"
            aria-label="Close navigation"
            onclick={() => (mobileNav = false)}
        ></button>{/if}

    <aside>
        <button class="brand" disabled={!ready} title="Workspace root" {...drag.folder("")}
            oncontextmenu={(event) => showMenu(event, { path: "" })} onclick={() => openFolder("")}>
            <svg width="35" height="35" viewBox="9 6 78 78" aria-hidden="true">
                <use href="./logo.svg#mark" />
            </svg>
            <span>VaultLink</span>
        </button>
        {#if current}
            <button class="primary new-note" disabled={!ready} onclick={() => openModal("new")}
                ><Plus size={18} />New note</button
            >
        {/if}
        <button class="searchbox" disabled={!ready} onclick={() => openModal("search")}
            ><Search size={16} /><span>Search</span><kbd>{shortcut} K</kbd></button
        >

        {#snippet shortcuts(label: string, entries: Entry[])}
            {#if entries.length}
                <div class="nav-group recent-nav" aria-label={label}>
                    <p class="eyeline">{label}</p>
                    {#each entries as f (f.id)}
                        <button
                            data-file-id={f.id} {...drag.item(f)}
                            oncontextmenu={event => showMenu(event, f)}
                            class="nav-item"
                            class:active={current?.id === f.id}
                            title={withoutExtension(f.path)}
                            onclick={() => openFile(f.id)}
                        >
                            <FileIcon {workspace} id={f.id} path={f.path} /><span class="ellip">{titleOf(f.path)}</span>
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
            <button class="storage-button" disabled={!ready} onclick={() => openModal("settings")}>
                <span class="storage-icon"><HardDrive size={17} /></span>
                <span>
                    <strong>Local storage</strong>
                    <small
                        >{storage
                            ? `${formatBytes(storage.usage)} of ${formatBytes(storage.quota)} estimated`
                            : `${formatBytes(workspace.used)} in workspace files`}</small
                    >
                </span>
                <Settings2 size={16} />
            </button>
            {#if storage && storage.quota > 0}
                <div class="meter">
                    <i style:width={Math.min(100, (100 * storage.usage) / storage.quota) + "%"}></i>
                </div>
            {/if}
        </div>
    </aside>
    {#if !collapsed}<SidebarResize bind:width={sidebarWidth} />{/if}
    <main inert={mobileNav} class:peeking={!!origin}>
        <header class="topbar">
            <button
                class="icon nav-toggle"
                aria-label="Toggle navigation"
                onclick={() => {
                    if (window.matchMedia(mobileWidth).matches) {
                        mobileNav = !mobileNav;
                    } else {
                        collapsed = !collapsed;
                    }
                }}><PanelLeft size={18} /></button
            >
            {#if folder && !current}
                <button class="icon" aria-label="Workspace root" title="Workspace root"
                    {...drag.folder("")} onclick={() => openFolder("")}>
                    <House size={17} />
                </button>
            {/if}
            {#if selectedPath}
                <nav class="breadcrumbs" bind:this={trail} aria-label="Folder path">
                    {#snippet folderLink(path: string)}
                        <button {...drag.folder(path)} onclick={() => openFolder(path)}>
                            {basename(path)}
                        </button>
                    {/snippet}

                    {#key current?.id}
                        {#each folderChain(folder) as path, index}
                            {#if index > 0}<ChevronRight size={13} />{/if}
                            {#if current && currentFile}
                                <FileTitle path={currentFile.path} session={current} breadcrumb folder={path} {report}>
                                    {@render folderLink(path)}
                                </FileTitle>
                            {:else if path === folder && !current}
                                <h1 aria-current="page" {...drag.folder(path)}>{basename(path)}</h1>
                            {:else}
                                {@render folderLink(path)}
                            {/if}
                        {/each}
                        {#if current && currentFile}
                            {#if folder}<ChevronRight size={13} />{/if}
                            <FileTitle path={currentFile.path} session={current} breadcrumb {report} />
                        {/if}
                    {/key}
                </nav>
            {/if}

            <div class="flex-space"></div>
            <button class="sync-pill" title="Sync activity" disabled={!ready} onclick={() => openModal("activity")}
                ><i class:warn={sync.attempt === "failed" || !online || !!current?.problem}></i>{sync.label}</button
            >
            <button
                class="icon"
                disabled={!ready}
                title="Workspace settings"
                aria-label="Workspace settings"
                onclick={() => openModal("settings")}><Settings2 size={17} /></button
            >
        </header>

        {#if $progress}
            <div class="import-progress" role="status">
                <Upload size={15} />
                <span>Importing files</span>
                <progress aria-label="Importing files" max={$progress.total} value={$progress.done}></progress>
                <span>{$progress.done.toLocaleString()} of {$progress.total.toLocaleString()}</span>
            </div>
        {/if}

        {#if ready && table}
            <div class="main-scroll" inert={!!origin}>
                {#key table.base ?? "folder:" + table.folder}
                    <Database {db} {files} folder={table.folder}
                        base={table.base ? workspace.file(table.base) : undefined}
                        showFiles={() => openFolder(folder)} open={openFile} peek={workspace.openRow}
                        history={() => openModal("history")}
                        refresh={() => current?.refresh().catch(report)} {report} />
                {/key}
            </div>
            {#if origin}
                <button class="row-shade" aria-label="Return to table" onclick={workspace.goBack}></button>
            {/if}
        {/if}

        {#if !table || origin}
        <div
            class="main-scroll"
            class:row-pane={!!origin}
            class:note={current?.snapshot.text !== undefined}
            class:scrolled
            onscroll={(event) => (scrolled = event.currentTarget.scrollTop > 0)}
        >
            {#if origin}
                <div class="row-actions">
                    <button class="secondary" onclick={workspace.goBack}><ArrowLeft size={15} />Back to table</button>
                    <button class="secondary" onclick={() => (workspace.rowOrigin = undefined)}>Open full page</button>
                </div>
            {/if}

            {#if sync.unavailable}<p class="notice" role="alert">{sync.unavailable}</p>{/if}
            {#if $offlineShell === "failed"}<p class="notice" role="alert">
                    Offline launch is unavailable. Reopen online to finish installation.
                </p>{/if}

            {#if fatal}<section class="canvas">
                    <h1>Open workspace</h1>
                    <p>{fatal}</p>
                    <button class="primary" onclick={() => location.reload()}>Try again</button>
                </section>
            {:else if !ready}<section class="canvas" role="status">{waiting || "Opening workspace…"}</section>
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
                        {modification}
                        {fileDetails}
                        {drag}
                        {showMenu}
                    />
                {/key}
            {:else if Document}
                {#key current.id}<Document
                        bind:this={doc}
                        session={current}
                        entry={currentFile ?? current.snapshot.entry}
                        client={currentFile && sync.enabled ? client : undefined}
                        lastEditor={currentSync?.document?.userId}
                        remoteCursors={sync.remoteCursors}
                        queued={!!currentSync?.queued}
                        onmissing={() => openFolder(folder, false)}
                        vault={db}
                        files={workspace.treeFiles}
                        allFiles={files}
                        focusBody={workspace.focusBody}
                        {report}
                        ondelete={() => openModal("delete")}
                        onopen={openFile}
                        onhistory={() => openModal("history")}
                        onattach={() => openModal("link")}
                    />{/key}
            {/if}

            {#if current?.snapshot.text !== undefined}
                {@const words = current.savedText.match(/\S+/gu)?.length ?? 0}
                <footer class="document-column">
                    <div class="editor-foot">
                        <span>
                            {#if current.dirty}<LoaderCircle size={13} />{:else}<Check size={14} />{/if}
                            {current.problem ? "Draft needs saving" : current.dirty ? "Saving…" : sync.savedLabel}
                        </span>
                        <span>{words.toLocaleString()} {words === 1 ? "word" : "words"}</span>
                    </div>
                </footer>
            {/if}
        </div>
        {/if}
    </main>
</div>

{#if ready}<QuickLook bind:this={preview} {db} open={openFile} {current} />{/if}
<ItemMenu bind:this={menu} {workspace} run={(command, target) => runCommand(command, target).catch(report)} />
<dialog
    class:history-dialog={modal?.kind === "history"}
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
                    activity: "Sync activity",
                    settings: "Workspace settings",
                    search: "Search workspace",
                    link: "Link a file"
                }[modal.kind]}
            </h2>
            <button class="icon" aria-label="Close dialog" disabled={form.busy} onclick={closeModal}
                ><X size={19} /></button
            >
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
                placeholder={modal.kind === "search" ? "Search files, folders and note text" : "Search files and note text"}
                openFolder={modal.kind === "search" ? openFolder : undefined}
                {fileDetails}
                open={modal.kind === "link" ? linkFile : openFile}
            />
        {:else if modal.kind === "history"}
            {#if !sync.enabled || !client}
                <p>Connect this workspace to a sync server to see file history.</p>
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
        {:else if modal.kind === "activity"}
            <SyncActivity {workspace} settings={() => openModal("settings")} />
        {:else if modal.kind === "settings"}
            <SettingsForm
                {client}
                bound={sync.bound}
                stateLabel={sync.label}
                {storage}
                used={workspace.used}
                lastError={sync.unavailable || (sync.attempt === "failed" ? sync.lastError : "")}
                persist={requestPersistence}
                close={closeModal}
                {form}
            />
        {:else if modal.kind === "new-folder" || modal.kind === "edit-folder" || modal.kind === "delete-folder"}
            <FolderForm
                kind={modal.kind}
                source={modal.kind === "delete-folder" ? modal.snapshot.path : modal.path}
                {folders}
                fileCount={modal.kind === "delete-folder" ? modal.snapshot.files.length : 0}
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

<dialog class="paused" bind:this={paused} aria-label="Workspace paused" oncancel={(event) => event.preventDefault()}>
    {#if fatal}
        <p role="alert">{fatal}</p>
        <button class="primary" onclick={() => location.reload()}>Try again</button>
    {:else}
        <p role="status">{waiting || "Editing in another tab"}</p>
    {/if}
</dialog>

{#if toast}<div class="toast" role="status">
        <Info size={17} /><span>{toast}</span>{#if undo}<button class="undo-action" aria-label="Undo file action" onclick={revert}>Undo</button>{/if}<button
            class="icon"
            aria-label="Dismiss message"
            onclick={dismissToast}><X size={15} /></button
        >
    </div>{/if}

<style>
    .paused {
        margin-bottom: max(18px, env(safe-area-inset-bottom));
        width: fit-content;
        max-width: min(95vw, 480px);
        padding: 9px 15px;
        font-size: 13px;
    }

    .paused::backdrop { background: transparent; }

    .modification {
        display: grid;
        gap: 4px;
        max-width: 42%;
        text-align: right;
    }

    .modification time {
        display: flex;
        justify-content: flex-end;
        flex-wrap: wrap;
        column-gap: 6px;
        white-space: nowrap;
    }

    @media (max-width: 530px) {
        .editor-label { display: none; }
    }

    .peeking { position: relative; }
    .row-shade, .row-pane { position: absolute; inset: 58px 0 0; z-index: 2; }
    .row-shade { background: #302b2733; }

    .row-pane {
        left: auto;
        width: min(740px, 82%);
        background: var(--paper);
        border-left: 1px solid var(--line);
        box-shadow: -10px 0 30px #251e1912;
    }

    .row-actions { display: flex; justify-content: space-between; padding: 14px 18px 0; }
    .row-pane :global(.document) { padding-block-start: 24px; }

    @media (max-width:760px) {
        .row-shade, .row-pane { width: 100%; top: calc(53px + env(safe-area-inset-top)); }
    }
</style>
