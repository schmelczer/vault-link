<script lang="ts">
    import { onMount, tick } from "svelte";
    import { SvelteSet } from "svelte/reactivity";
    import {
        SyncClient,
        DocumentSyncStatus,
        LogLevel,
        DEFAULT_SETTINGS,
        type SyncSettings,
        type MaybeOutdatedClientCursors
    } from "sync-client";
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
    import { DocumentSession } from "./document-session.svelte";
    import SettingsForm from "./SettingsForm.svelte";
    import FileForm from "./FileForm.svelte";
    import FolderForm from "./FolderForm.svelte";
    import FileHistory from "./FileHistory.svelte";
    import FileBrowser from "./FileBrowser.svelte";
    import FileTree from "./FileTree.svelte";
    import { serverURL } from "./endpoint";
    import { offlineShell } from "./offline";
    let Document = $state.raw<typeof DocumentView>();
    import { Vault, estimateStorage, type Entry } from "./storage";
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
    let db: Vault = $state.raw()!,
        client = $state.raw<SyncClient>();
    let remoteCursors = $state.raw<MaybeOutdatedClientCursors[]>([]);
    let files = $state.raw<Entry[]>([]),
        ready = $state(false),
        fatal = $state("");
    let current = $state.raw<DocumentSession>();
    let folder = $state(""),
        folders = $state.raw<string[]>([]);
    let actionPath = $state(""),
        moveSource = $state.raw<Entry>();
    let doc = $state<DocumentView>(),
        focusBody = $state(false),
        mobileNav = $state(false),
        collapsed = $state(false);
    let scrolled = $state(false);
    let modal = $state<Modal>(null),
        dialog: HTMLDialogElement;
    let pressedBackdrop = false;
    let input = $state(""),
        sort = $state("name"),
        busy = $state(false);
    let toast = $state(""),
        toastTimer: ReturnType<typeof setTimeout> | undefined;
    let prefs = $state<SyncSettings>({ ...DEFAULT_SETTINGS });
    let syncUnavailable = $state("");
    let bound = $state(false);
    let syncStatus = $state("idle"),
        lastSyncError = $state(""),
        online = $state(true);
    const changedPaths = new SvelteSet<string>();
    let picker: HTMLInputElement,
        folderPicker: HTMLInputElement,
        attachTo: string | undefined,
        generation = 0;
    const mobileWidth = "(max-width: 760px)";
    const shortcut =
        typeof navigator !== "undefined" && /Mac|iPhone|iPad/u.test(navigator.platform)
            ? "⌘"
            : "Ctrl";
    const byActivity = (a: Entry, b: Entry) =>
        b.modified - a.modified || a.path.localeCompare(b.path);
    let recent = $derived([...files].sort(byActivity));
    let recentFive = $state.raw<Entry[]>([]);
    let currentFile = $state.raw<Entry>();
    let starredFiles = $derived(recent.filter((file) => file.starred));
    function publishFiles() {
        files = db.files;
        folders = db.folders;
        recentFive = recent.slice(0, 5);
    }
    let used = $state(0);
    let storage = $state.raw<Awaited<ReturnType<typeof estimateStorage>>>();
    let storageRequest = 0;
    async function refreshStorage() {
        const request = ++storageRequest;
        const estimate = await estimateStorage();
        if (request === storageRequest) {
            storage = estimate;
        }
    }
    let stateLabel = $derived(
        syncUnavailable
            ? "Sync unavailable"
            : !online
              ? "Offline"
              : !prefs.isSyncEnabled
                ? "Local only"
                : syncStatus === "failed"
                  ? "Sync needs attention"
                  : syncStatus === "syncing"
                    ? "Syncing…"
                    : "Up to date"
    );
    let currentSync = $derived.by(() => {
        if (!client || !currentFile) {
            return;
        }
        return {
            attempt: syncStatus,
            queued: changedPaths.has(currentFile.path),
            upToDate: client.getDocumentSyncingStatus(currentFile.path) === DocumentSyncStatus.UP_TO_DATE,
            document: client.getSyncedDocument(currentFile.path, currentFile.id)
        };
    });
    let fileSynced = $derived(!!currentSync?.upToDate && !currentSync.queued && !current?.dirty);
    let savedLabel = $derived.by(() => {
        const local = "Saved on this device";
        if (!prefs.isSyncEnabled || !currentSync) {
            return local;
        }
        const { attempt, queued, upToDate } = currentSync;
        if (!queued && upToDate) {
            return local + " and synced to the server";
        }
        if (!online) {
            return local + " · Offline";
        }
        if (attempt === "failed") {
            return local + " · Sync needs attention";
        }
        if (queued || attempt === "syncing") {
            return local + " · Sync pending";
        }
        return local;
    });

    function message(e: unknown) {
        return e instanceof DOMException && e.name === "QuotaExceededError"
            ? "Device storage is full. Free space and retry."
            : e instanceof Error
              ? e.message
              : String(e);
    }
    function report(e: unknown) {
        toast = message(e);
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => (toast = ""), 10000);
    }
    function recordRoute(id: string | undefined, push: boolean) {
        const hash = id ? "#file=" + id : folder ? "#folder=" + encodeURIComponent(folder) : "";
        if (location.hash === hash) {
            return;
        }
        const url = location.pathname + location.search + hash;
        const state = { vaultlink: { back: push || !!history.state?.vaultlink?.back } };
        if (push) {
            history.pushState(state, "", url);
        } else {
            history.replaceState(state, "", url);
        }
    }
    async function restoreRoute() {
        if (!ready) {
            return;
        }
        const params = new URLSearchParams(location.hash.slice(1));
        const id = params.get("file");
        const request = generation + 1;
        closeModal();
        if (id && db.entry(id)) {
            await openFile(id, false, false);
        } else {
            await openFolder(params.get("folder") ?? "", false);
        }
        // A failed local save can veto navigation after the browser has already moved back.
        if (generation === request) {
            recordRoute(current?.id, false);
        }
    }
    function goBack() {
        if (history.state?.vaultlink?.back) {
            history.back();
        } else {
            void openFolder(folder, false);
        }
    }
    function status() {
        if (!client) {
            return;
        }
        bound = client.isVaultBound;
        prefs = client.settings;
        syncStatus = client.syncAttemptStatus;
    }
    async function initialize() {
        db = await Vault.open();
        publishFiles();
        used = db.used;
        void refreshStorage();
        let syncTimer: ReturnType<typeof setTimeout> | undefined;
        db.onChange = (changes, origin) => {
            currentFile = current && db.entry(current.id);
            if (currentFile) {
                folder = folderOf(currentFile.path);
            }
            const entry = changes.length === 1 ? changes[0].content : undefined;
            if (entry && current && !modal) {
                recentFive = [entry, ...recentFive.filter((f) => f.id !== entry.id)]
                    .sort(byActivity)
                    .slice(0, 5);
            } else {
                publishFiles();
            }
            if (!current && folder && !folders.includes(folder)) {
                folder = existingFolder(folder);
                recordRoute(undefined, false);
            }
            used = db.used;
            if (origin === "local" && changes.length && client) {
                for (const change of changes) {
                    changedPaths.add(change.path);
                    if (change.oldPath) {
                        changedPaths.add(change.oldPath);
                    }
                }
                if (!syncTimer) {
                    syncTimer = setTimeout(() => {
                        syncTimer = undefined;
                        for (const relativePath of changedPaths) {
                            void client?.syncLocallyUpdatedFile({ relativePath }).catch(report);
                        }
                        changedPaths.clear();
                    }, 350);
                }
            }
            if (current && origin !== "metadata") {
                if (!db.entry(current.id) && !current.dirty) {
                    void openFolder(folder, false);
                } else if (origin === "engine" || changes.some((change) => change.oldPath)) {
                    void current.refresh().catch(report);
                }
            }
        };
        ready = true;
        await restoreRoute();
        try {
            const sync = await SyncClient.create({ fs: db, persistence: db.persistence });
            sync.logger.onLogEmitted.add((line) => {
                if (line.level === LogLevel.ERROR) {
                    lastSyncError = line.message;
                }
            });
            sync.onSettingsChanged.add(status);
            sync.onSyncAttemptStatusChanged.add(status);
            sync.onRemoteCursorsUpdated.add((cursors) => (remoteCursors = cursors));
            if (sync.settings.isSyncEnabled) {
                try {
                    serverURL(sync.settings.remoteUri);
                } catch (e) {
                    await sync.setSetting("isSyncEnabled", false);
                    report(e);
                }
            }
            client = sync;
            status();
            void sync.start().catch((e) => {
                lastSyncError = message(e);
                status();
            });
        } catch (e) {
            syncUnavailable =
                "Local files are available. Sync could not open its metadata: " + message(e);
        }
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
                await initialize();
                await lifetime;
            })
            .catch((e) => (fatal = message(e)));
        const connectivity = () => {
            online = navigator.onLine;
            if (online) {
                client?.requestSync();
            }
        };
        const resume = () => {
            if (document.hidden) {
                void current?.flush().catch(report);
            } else {
                void refreshStorage();
                if (navigator.onLine) {
                    client?.requestSync();
                }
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
        online = navigator.onLine;
        window.addEventListener("popstate", restoreRoute);
        window.addEventListener("online", connectivity);
        window.addEventListener("offline", connectivity);
        window.addEventListener("beforeunload", leave);
        document.addEventListener("visibilitychange", resume);

        return () => {
            window.removeEventListener("popstate", restoreRoute);
            window.removeEventListener("online", connectivity);
            window.removeEventListener("offline", connectivity);
            window.removeEventListener("beforeunload", leave);
            document.removeEventListener("visibilitychange", resume);
            width.removeEventListener("change", resized);
            clearTimeout(toastTimer);
            void (client?.destroy() ?? Promise.resolve()).finally(release);
        };
    });

    function existingFolder(path: string) {
        while (path && !folders.includes(path)) {
            path = folderOf(path);
        }
        return path;
    }
    async function transition(id?: string, focus = false, push = true, nextFolder = "") {
        const request = ++generation;
        try {
            let destination = current;
            if (id && id !== current?.id) {
                const [snapshot, module] = await Promise.all([
                    db.snapshot(id),
                    import("./Document.svelte")
                ]);
                if (request !== generation) {
                    return;
                }
                if (!snapshot) {
                    throw new Error("This file has moved or was deleted.");
                }
                Document = module.default;
                destination = new DocumentSession(db, snapshot);
            }
            // Nothing asynchronous may run between the final clean check and handing off the editor.
            while (current?.dirty) {
                await current.flush();
                if (request !== generation) {
                    return;
                }
            }
            if (request !== generation) {
                return;
            }
            if (id && !db.entry(id)) {
                throw new Error("This file was deleted.");
            }
            current = id ? destination : undefined;
            currentFile = current && db.entry(current.id);
            publishFiles();
            folder = currentFile ? folderOf(currentFile.path) : existingFolder(nextFolder);
            focusBody = focus;
            mobileNav = false;
            recordRoute(id, push);
            closeModal();
            if (current) {
                void current.refresh().catch(report);
            }
        } catch (e) {
            if (request === generation) {
                closeModal();
                report(e);
            }
        }
    }
    function openFolder(path: string, push = true) {
        return transition(undefined, false, push, path);
    }
    function openFile(id: string, focus = false, push = true) {
        return transition(id, focus, push);
    }
    function closeModal() {
        pressedBackdrop = false;
        dialog?.close();
        modal = null;
    }
    function onBackdrop(event: MouseEvent) {
        if (event.target !== dialog || !dialog.open) return false;
        // The browser targets the dialog for both its padding and its backdrop.
        const { left, right, top, bottom } = dialog.getBoundingClientRect();
        return event.clientX < left || event.clientX >= right ||
            event.clientY < top || event.clientY >= bottom;
    }
    async function openModal(next: Exclude<Modal, null>, file?: Entry) {
        if (!ready || busy) {
            return;
        }
        if (next === "settings" && !client && !syncUnavailable) {
            return;
        }
        publishFiles();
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
        } else if (modal === "delete-folder") {
            await db.deleteFolder(source);
            await openFolder(folderOf(source), false);
        }
    }
    async function saveFile(path: string) {
        if (modal === "new") {
            await current?.flush();
            requestPersistence();
            const file = await db.create(path, new Uint8Array());
            await openFile(file.id, true);
        } else if (modal === "delete" && currentFile) {
            const source = currentFile;
            await current?.flush();
            if (db.entry(source.id)?.path !== source.path) {
                throw new Error("The file has moved or was deleted.");
            }
            await db.deleteFile(source.path, "local");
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
    let requestedPersistence = false;
    function requestPersistence() {
        if (requestedPersistence) {
            return;
        }
        requestedPersistence = true;
        void navigator.storage?.persist?.().catch(() => false);
    }
    function pick(attach = false) {
        attachTo = attach ? currentFile?.id : undefined;
        picker.value = "";
        picker.click();
    }
    function pickFolder() {
        attachTo = undefined;
        folderPicker.value = "";
        folderPicker.click();
    }
    async function importFiles(list: FileList | null) {
        const request = generation;
        const target = attachTo;
        const destination = folder;
        attachTo = undefined;
        if (!list?.length) {
            return;
        }
        requestPersistence();
        const failures: string[] = [];
        for (const file of Array.from(list)) {
            try {
                const name = (file.webkitRelativePath || file.name).normalize("NFC");
                const imported = await db.create(inFolder(destination, name), file);
                if (target && currentFile?.id === target) {
                    doc?.insertAttachment(imported.path);
                }
            } catch (e) {
                failures.push(file.name + " — " + message(e));
            }
        }
        if (!target && current && request === generation) {
            await openFolder(destination);
        }
        if (failures.length) {
            report(failures.join("\n"));
        }
    }
    function dropFiles(event: DragEvent) {
        if (!event.dataTransfer?.types.includes("Files")) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (event.type !== "drop" || !ready || modal) {
            return;
        }
        if (
            Array.from(event.dataTransfer.items).some(
                (item) => item.webkitGetAsEntry?.()?.isDirectory
            )
        ) {
            report("Use Import folder in Files to keep the folder structure.");
            return;
        }
        attachTo = current?.snapshot.text !== undefined ? current.id : undefined;
        void importFiles(event.dataTransfer.files);
    }
    function pasteFiles(event: ClipboardEvent) {
        if (
            modal ||
            !currentFile ||
            current?.snapshot.text === undefined ||
            !event.clipboardData?.files.length ||
            !(event.target instanceof Element) ||
            !event.target.closest(".cm-content")
        ) {
            return;
        }
        event.preventDefault();
        attachTo = currentFile.id;
        void importFiles(event.clipboardData.files);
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
        if (pressedBackdrop && onBackdrop(event)) closeModal();
        pressedBackdrop = false;
    }}
    onkeydown={keys}
    ondragovercapture={dropFiles}
    ondropcapture={dropFiles}
    onpastecapture={pasteFiles}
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
    bind:this={folderPicker}
    onchange={() => importFiles(folderPicker.files)}
/>
<input type="file" multiple hidden bind:this={picker} onchange={() => importFiles(picker.files)} />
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
                    {files}
                    {folders}
                    {folder}
                    selectedPath={currentFile?.path ?? folder}
                    {ready}
                    {openFolder}
                    {openFile}
                    {fileIcon}
                />
            </div>
            {@render shortcuts("Starred files", starredFiles)}
            {@render shortcuts("Recent files", recentFive)}
        </div>
        <div class="side-bottom">
            <button class="storage-button" disabled={!ready} onclick={() => openModal("settings")}>
                <span class="storage-icon"><HardDrive size={17} /></span>
                <span>
                    <strong>Local storage</strong>
                    <small
                        >{storage
                            ? `${formatBytes(storage.usage)} of ${formatBytes(storage.quota)} estimated`
                            : `${formatBytes(used)} in workspace files`}</small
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
            {#if current}<button class="icon" aria-label="Go back" title="Go back" onclick={goBack}
                    ><ArrowLeft size={17} /></button
                >{:else}<img class="mobile-mark" src="./logo.svg" alt="VaultLink" />{/if}<span
                class="crumb">Workspace</span
            ><ChevronRight size={13} /><strong class="ellip"
                >{currentFile ? titleOf(currentFile.path) : folder || "Files"}</strong
            >
            <div class="flex-space"></div>
            <button class="sync-pill" disabled={!ready} onclick={() => openModal("settings")}
                ><i class:warn={syncStatus === "failed" || !online}></i>{stateLabel}</button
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
            {#if syncUnavailable}<p class="notice" role="alert">{syncUnavailable}</p>{/if}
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
                        importFiles={() => pick()}
                        importFolder={pickFolder}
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
                        client={currentFile && prefs.isSyncEnabled ? client : undefined}
                        lastEditor={currentSync?.document?.userId}
                        {fileSynced}
                        {remoteCursors}
                        queued={!!currentFile && changedPaths.has(currentFile.path)}
                        onmissing={() => openFolder(folder, false)}
                        vault={db}
                        {files}
                        {focusBody}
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
                            {current.problem ? "Draft needs saving" : current.dirty ? "Saving…" : savedLabel}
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
        if (busy) {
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
            <button class="icon" aria-label="Close dialog" disabled={busy} onclick={closeModal}
                ><X size={19} /></button
            >
        </div>
        {#if modal === "link" || modal === "search"}
            {#if modal === "link"}
                <button
                    class="secondary"
                    onclick={() => {
                        closeModal();
                        pick(true);
                    }}
                >
                    <Upload size={16} />Import a file
                </button>
            {/if}
            <SearchFiles
                vault={db}
                {recent}
                row={fileRow}
                open={modal === "link" ? linkFile : openFile}
            />
        {:else if modal === "history"}
            {#if !prefs.isSyncEnabled || !client}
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
                        canRestore={fileSynced}
                        bind:busy
                    />
                {/key}
            {:else}
                <p>History will appear after this file syncs to the server.</p>
            {/if}
        {:else if modal === "settings"}
            <SettingsForm
                {client}
                {bound}
                {stateLabel}
                {storage}
                {used}
                lastError={syncUnavailable || (syncStatus === "failed" ? lastSyncError : "")}
                persist={requestPersistence}
                close={closeModal}
                bind:busy
            />
        {:else if modal === "new-folder" || modal === "edit-folder" || modal === "delete-folder" || modal === "move-file"}
            <FolderForm
                kind={modal}
                source={actionPath}
                {folders}
                fileCount={files.filter((file) => file.path.startsWith(actionPath + "/")).length}
                save={saveFolderAction}
                close={closeModal}
                bind:busy
            />
        {:else}
            <FileForm
                kind={modal}
                folder={actionPath}
                initial={modal === "delete" ? (currentFile?.path ?? "") : input}
                save={saveFile}
                close={closeModal}
                bind:busy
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
