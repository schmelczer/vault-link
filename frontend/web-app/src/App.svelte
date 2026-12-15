<script lang="ts">
    import { onMount, tick } from "svelte";
    import { Workspace } from "./workspace.svelte";
    import { Imports, requestPersistence } from "./imports";
    import { message, Submission } from "./forms.svelte";
    import Star from "@lucide/svelte/icons/star";
    import Plus from "@lucide/svelte/icons/plus";
    import Search from "@lucide/svelte/icons/search";
    import Settings2 from "@lucide/svelte/icons/settings-2";
    import ChevronRight from "@lucide/svelte/icons/chevron-right";
    import ArrowLeft from "@lucide/svelte/icons/arrow-left";
    import FileText from "@lucide/svelte/icons/file-text";
    import PanelLeft from "@lucide/svelte/icons/panel-left";
    import Upload from "@lucide/svelte/icons/upload";
    import HardDrive from "@lucide/svelte/icons/hard-drive";
    import X from "@lucide/svelte/icons/x";
    import ImageIcon from "@lucide/svelte/icons/image";
    import File from "@lucide/svelte/icons/file";
    import Info from "@lucide/svelte/icons/info";
    import Check from "@lucide/svelte/icons/check";
    import LoaderCircle from "@lucide/svelte/icons/loader-circle";
    import SearchFiles from "./SearchFiles.svelte";
    import type DocumentView from "./Document.svelte";
    import SettingsForm from "./SettingsForm.svelte";
    import FileForm from "./FileForm.svelte";
    import FolderForm from "./FolderForm.svelte";
    import FileHistory from "./FileHistory.svelte";
    import FileBrowser from "./FileBrowser.svelte";
    import FileTree from "./FileTree.svelte";
    import { offlineShell } from "./offline";
    import { estimateStorage, type Entry, type FolderSnapshot } from "./storage";
    import {
        folderOf,
        inFolder,
        formatBytes,
        isNote,
        mimeFor,
        titleOf,
        withoutExtension
    } from "./files";

    type Modal =
        | "new"
        | "delete"
        | "settings"
        | "search"
        | "link"
        | "new-folder"
        | "edit-folder"
        | "delete-folder"
        | "move-file"
        | "history"
        | null;
    const workspace = new Workspace(report, () => {
        mobileNav = false;
        closeModal();
    });
    const { sync, openFile, openFolder } = workspace;
    const imports = new Imports(workspace, (path) => doc?.insertAttachment(path), report);
    let { ready, db, current, currentFile, folder, folders, files, Document } = $derived(workspace);
    let { client, online } = $derived(sync);
    let currentSync = $derived(sync.file);
    let fatal = $state("");
    let deleteFile = $state.raw<Entry>();
    let deleteFolder = $state.raw<FolderSnapshot>();
    let actionPath = $state(""),
        moveSource = $state.raw<Entry>();
    let doc = $state<DocumentView>(),
        mobileNav = $state(false),
        collapsed = $state(false);
    let scrolled = $state(false);
    let modal = $state<Modal>(null),
        dialog: HTMLDialogElement;
    let pressedBackdrop = false;
    let input = $state(""),
        sort = $state("name");
    const form = new Submission();
    let toast = $state(""),
        toastTimer: ReturnType<typeof setTimeout> | undefined;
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
    function report(e: unknown) {
        toast = message(e);
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => (toast = ""), 10000);
    }
    onMount(() => {
        if (!window.isSecureContext || !navigator.locks) {
            fatal =
                "Open this workspace over HTTPS or localhost in a browser with Web Locks support.";
            return;
        }
        let release!: () => void;
        const lifetime = new Promise<void>((r) => (release = r));
        void navigator.locks
            .request("vaultlink-web-writer", { ifAvailable: true }, async (lock) => {
                if (!lock) {
                    fatal =
                        "This workspace is open in another tab. Close that tab, then reopen it here.";
                    return;
                }
                await workspace.open();
                void refreshStorage();
                await lifetime;
            })
            .catch((e) => (fatal = message(e)));
        const resume = () => {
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
            void sync.destroy().finally(release);
        };
    });

    function closeModal() {
        pressedBackdrop = false;
        dialog?.close();
        modal = null;
        deleteFile = undefined;
        deleteFolder = undefined;
        moveSource = undefined;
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
    async function openModal(next: Exclude<Modal, null>, file?: Entry) {
        if (!ready || form.busy) {
            return;
        }
        if (next === "settings" && !client && !sync.unavailable) {
            return;
        }
        if (next === "delete") {
            const session = current;
            if (!session) {
                return;
            }
            try {
                await session.flush();
            } catch (error) {
                report(error);
                return;
            }
            if (session !== current || session.dirty || modal) {
                return;
            }
            deleteFile = session.snapshot.entry;
        }
        if (next === "delete-folder") {
            deleteFolder = db.folderSnapshot(folder);
        }
        actionPath = file?.path ?? folder;
        moveSource = file;
        if (next === "settings") {
            void refreshStorage();
        }
        if (next === "new") {
            const occupied = new Set(
                [...files.map((f) => f.path), ...folders].map((path) => path.toLowerCase())
            );
            input = "Untitled";
            for (let n = 2; occupied.has(inFolder(actionPath, input + ".md").toLowerCase()); n++) {
                input = "Untitled " + n;
            }
        }
        form.error = "";
        modal = next;
        mobileNav = false;
        await tick();
        if (!dialog.open) {
            dialog.showModal();
        }
        if (next === "search" || next === "link") {
            dialog.querySelector("input")?.focus();
        }
    }
    async function saveFolderAction(path: string) {
        const source = actionPath;
        if (modal === "move-file" && moveSource) {
            if (current?.id === moveSource.id) {
                await current.rename(source, path);
            } else {
                await db.rename(source, path, "local", moveSource.id);
            }
        } else if (modal === "new-folder") {
            requestPersistence();
            await db.createFolder(path);
            await openFolder(path);
        } else if (modal === "edit-folder") {
            await db.moveFolder(source, path);
            await openFolder(path, false);
        } else if (modal === "delete-folder" && deleteFolder) {
            await db.deleteFolder(source, deleteFolder);
            await openFolder(folderOf(source), false);
        }
    }
    async function saveFile(path: string) {
        if (modal === "new") {
            await current?.flush();
            requestPersistence();
            const file = await db.create(path, new Uint8Array());
            await openFile(file.id, true);
        } else if (modal === "delete" && deleteFile) {
            const source = deleteFile;
            await db.deleteFile(source.path, "local", source);
            await openFolder(folderOf(source.path), false);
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
    function fileIcon(path: string) {
        return isNote(path) ? FileText : mimeFor(path).startsWith("image/") ? ImageIcon : File;
    }
    const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format;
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
    onpopstate={workspace.restoreRoute}
    ononline={sync.reconnect}
    onoffline={sync.reconnect}
    ondragovercapture={(event) => imports.drop(event, !!modal)}
    ondropcapture={(event) => imports.drop(event, !!modal)}
    onpastecapture={(event) => imports.paste(event, !!modal)}
/>
<svelte:head
    ><title>{currentFile ? titleOf(currentFile.path) : folder || "Files"} · VaultLink</title
    ></svelte:head
>
<input
    type="file"
    webkitdirectory
    multiple
    hidden
    bind:this={imports.folderPicker}
    onchange={imports.selected}
/>
<input type="file" multiple hidden bind:this={imports.picker} onchange={imports.selected} />
{#snippet fileRow(f: Entry, detail?: string, select: (id: string) => void = openFile)}
    {@const Icon = fileIcon(f.path)}
    <button class="file-row" onclick={() => select(f.id)}>
        <span class="tile small sage"><Icon size={19} /></span>
        <span class="row-copy"
            ><strong>{titleOf(f.path)}</strong><small>{detail ?? formatBytes(f.size)}</small></span
        >
        {#if f.starred}<Star size={13} class="starred" />{/if}
        <small class="row-date">{date(f.modified)}</small><ChevronRight size={15} />
    </button>
{/snippet}
<div class="app" class:collapsed class:drawer={mobileNav}>
    {#if mobileNav}<button
            class="scrim"
            aria-label="Close navigation"
            onclick={() => (mobileNav = false)}
        ></button>{/if}
    <aside>
        <button class="brand" disabled={!ready} onclick={() => openFolder("")}
            ><img src="./logo.svg" alt="" /><span>VaultLink</span></button
        >
        {#if current}
            <button class="primary new-note" disabled={!ready} onclick={() => openModal("new")}
                ><Plus size={18} />New note</button
            >
        {/if}
        <button class="searchbox" disabled={!ready} onclick={() => openModal("search")}
            ><Search size={16} /><span>Search workspace</span><kbd>{shortcut} K</kbd></button
        >
        {#snippet shortcuts(label: string, entries: Entry[])}
            {#if entries.length}
                <div class="nav-group recent-nav" aria-label={label}>
                    <p class="eyeline">{label}</p>
                    {#each entries as f (f.id)}
                        {@const Icon = fileIcon(f.path)}
                        <button
                            class="nav-item"
                            class:active={current?.id === f.id}
                            title={withoutExtension(f.path)}
                            onclick={() => openFile(f.id)}
                        >
                            <Icon size={16} /><span class="ellip">{titleOf(f.path)}</span>
                        </button>
                    {/each}
                </div>
            {/if}
        {/snippet}
        <div class="sidebar-scroll">
            <div class="nav-group">
                <p class="eyeline">Workspace</p>
                <FileTree
                    files={workspace.treeFiles}
                    {folders}
                    {folder}
                    selectedPath={currentFile?.path ?? folder}
                    {ready}
                    {openFolder}
                    {openFile}
                    {fileIcon}
                />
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
    <main inert={mobileNav}>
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
            {#if current}<button class="icon" aria-label="Go back" title="Go back" onclick={workspace.goBack}
                    ><ArrowLeft size={17} /></button
                >{:else}<img class="mobile-mark" src="./logo.svg" alt="VaultLink" />{/if}<span
                class="crumb">Workspace</span
            ><ChevronRight size={13} /><strong class="ellip"
                >{currentFile ? titleOf(currentFile.path) : folder || "Files"}</strong
            >
            <div class="flex-space"></div>
            <button class="sync-pill" disabled={!ready} onclick={() => openModal("settings")}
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
        <div
            class="main-scroll"
            class:note={current?.snapshot.text !== undefined}
            class:scrolled
            onscroll={(event) => (scrolled = event.currentTarget.scrollTop > 0)}
        >
            {#if sync.unavailable}<p class="notice" role="alert">{sync.unavailable}</p>{/if}
            {#if $offlineShell === "failed"}<p class="notice" role="alert">
                    Offline launch is unavailable. Reopen online to finish installation.
                </p>{/if}
            {#if fatal}<section class="canvas">
                    <h1>Open workspace</h1>
                    <p>{fatal}</p>
                    <button class="primary" onclick={() => location.reload()}>Try again</button>
                </section>
            {:else if !ready}<section class="canvas" role="status">Opening workspace…</section>
            {:else if !current}
                {#key folder}<FileBrowser
                        path={folder}
                        bind:sort
                        {folders}
                        {files}
                        row={fileRow}
                        open={openFolder}
                        create={() => openModal("new")}
                        importFiles={() => imports.pick()}
                        importFolder={() => imports.pick("folder")}
                        newFolder={() => openModal("new-folder")}
                        editFolder={() => openModal("edit-folder")}
                        deleteFolder={() => openModal("delete-folder")}
                        moveFile={(file) => openModal("move-file", file)}
                    />{/key}
            {:else if Document}
                {#key current.id}<Document
                        bind:this={doc}
                        session={current}
                        entry={currentFile ?? current.snapshot.entry}
                        client={currentFile && sync.enabled ? client : undefined}
                        lastEditor={currentSync?.document?.userId}
                        fileSynced={!!currentSync?.synced}
                        remoteCursors={sync.remoteCursors}
                        queued={!!currentSync?.queued}
                        onmissing={() => openFolder(folder, false)}
                        vault={db}
                        files={workspace.treeFiles}
                        focusBody={workspace.focusBody}
                        {report}
                        ondelete={() => openModal("delete")}
                        onopen={openFile}
                        onfolder={openFolder}
                        onmove={() => openModal("move-file", currentFile)}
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
    </main>
</div>

<dialog
    class:history-dialog={modal === "history"}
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
                    "new-folder": "New folder",
                    "edit-folder": "Rename or move folder",
                    "delete-folder": "Delete folder?",
                    "move-file": "Move file",
                    history: "File history",
                    settings: "Workspace settings",
                    search: "Search workspace",
                    link: "Link a file"
                }[modal]}
            </h2>
            <button class="icon" aria-label="Close dialog" disabled={form.busy} onclick={closeModal}
                ><X size={19} /></button
            >
        </div>
        {#if modal === "link" || modal === "search"}
            {#if modal === "link"}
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
                folders={modal === "search" ? folders : []}
                placeholder={modal === "search" ? "Search files, folders and note text" : "Search files and note text"}
                openFolder={modal === "search" ? openFolder : undefined}
                row={fileRow}
                open={modal === "link" ? linkFile : openFile}
            />
        {:else if modal === "history"}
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
        {:else if modal === "settings"}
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
        {:else if modal === "new-folder" || modal === "edit-folder" || modal === "delete-folder" || modal === "move-file"}
            <FolderForm
                kind={modal}
                source={actionPath}
                {folders}
                fileCount={deleteFolder?.files.length ?? 0}
                save={saveFolderAction}
                close={closeModal}
                {form}
            />
        {:else}
            <FileForm
                kind={modal}
                folder={actionPath}
                initial={modal === "delete" ? (deleteFile?.path ?? "") : input}
                save={saveFile}
                close={closeModal}
                {form}
            />
        {/if}
    {/if}
</dialog>
{#if toast}<div class="toast" role="status">
        <Info size={17} /><span>{toast}</span><button
            class="icon"
            aria-label="Dismiss message"
            onclick={() => (toast = "")}><X size={15} /></button
        >
    </div>{/if}
