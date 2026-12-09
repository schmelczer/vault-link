<script lang="ts">
    import { onMount, tick } from "svelte";
    import { SyncClient, LogLevel, DEFAULT_SETTINGS, type SyncSettings } from "sync-client";
    import LayoutGrid from "@lucide/svelte/icons/layout-grid";
    import Files from "@lucide/svelte/icons/files";
    import Star from "@lucide/svelte/icons/star";
    import Paperclip from "@lucide/svelte/icons/paperclip";
    import Plus from "@lucide/svelte/icons/plus";
    import Search from "@lucide/svelte/icons/search";
    import Settings2 from "@lucide/svelte/icons/settings-2";
    import ChevronRight from "@lucide/svelte/icons/chevron-right";
    import ArrowUpRight from "@lucide/svelte/icons/arrow-up-right";
    import ArrowLeft from "@lucide/svelte/icons/arrow-left";
    import ArrowRight from "@lucide/svelte/icons/arrow-right";
    import BookOpen from "@lucide/svelte/icons/book-open";
    import FileText from "@lucide/svelte/icons/file-text";
    import FolderOpen from "@lucide/svelte/icons/folder-open";
    import PanelLeft from "@lucide/svelte/icons/panel-left";
    import Upload from "@lucide/svelte/icons/upload";
    import HardDrive from "@lucide/svelte/icons/hard-drive";
    import Cloud from "@lucide/svelte/icons/cloud";
    import X from "@lucide/svelte/icons/x";
    import ImageIcon from "@lucide/svelte/icons/image";
    import File from "@lucide/svelte/icons/file";
    import Clock3 from "@lucide/svelte/icons/clock-3";
    import Info from "@lucide/svelte/icons/info";
    import SearchFiles from "./SearchFiles.svelte";
    import Document from "./Document.svelte";
    import { Vault, estimateStorage, type Entry, type VaultSnapshot } from "./storage";
    import { basename, folderOf, formatBytes, isNote, mimeFor, titleOf } from "./files";

    type Page = "Overview" | "All notes" | "Starred" | "Attachments" | "Search" | "Document";
    type Modal = "new" | "rename" | "delete" | "settings" | "search" | "attach" | null;
    let db: Vault = $state.raw()!,
        client: SyncClient;
    let files = $state.raw<Entry[]>([]),
        ready = $state(false),
        fatal = $state("");
    let page = $state<Page>("Overview"),
        current = $state.raw<VaultSnapshot>();
    let doc = $state<Document>(),
        focusBody = $state(false),
        mobileNav = $state(false),
        collapsed = $state(false);
    let modal = $state<Modal>(null),
        dialog: HTMLDialogElement,
        field = $state<HTMLInputElement>();
    let input = $state(""),
        find = $state(""),
        sort = $state("recent"),
        busy = $state(false),
        error = $state("");
    let toast = $state(""),
        toastTimer: ReturnType<typeof setTimeout> | undefined;
    let prefs = $state<SyncSettings>({ ...DEFAULT_SETTINGS }),
        endpoint = $state(""),
        token = $state(""),
        vaultName = $state("");
    let syncStatus = $state("idle"),
        lastSyncError = $state(""),
        online = $state(true);
    let picker: HTMLInputElement,
        attachTo: string | undefined,
        generation = 0;
    const nav = [
        ["Overview", LayoutGrid],
        ["All notes", Files],
        ["Starred", Star],
        ["Attachments", Paperclip]
    ] as const;
    const collections = [
        { name: "All notes", Icon: Files, tone: "coral", singular: "note", plural: "notes" },
        {
            name: "Starred",
            Icon: Star,
            tone: "ochre",
            singular: "starred file",
            plural: "starred files"
        },
        { name: "Attachments", Icon: Paperclip, tone: "sage", singular: "file", plural: "files" }
    ] as const;
    const shortcut =
        typeof navigator !== "undefined" && /Mac|iPhone|iPad/u.test(navigator.platform)
            ? "⌘"
            : "Ctrl";
    let counts = $derived({
        "All notes": files.filter((f) => isNote(f.path)).length,
        Starred: files.filter((f) => f.starred).length,
        Attachments: files.filter((f) => !isNote(f.path)).length
    });
    let recent = $derived(
        [...files].sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path))
    );
    let matching = $derived.by(() => {
        const result = recent.filter(
            (f) =>
                (page !== "All notes" || isNote(f.path)) &&
                (page !== "Attachments" || !isNote(f.path)) &&
                (page !== "Starred" || f.starred) &&
                f.path.toLowerCase().includes(find.trim().toLowerCase())
        );
        return sort === "name" ? result.sort((a, b) => a.path.localeCompare(b.path)) : result;
    });
    let currentFile = $derived(files.find((f) => f.id === current?.entry.id));
    let used = $derived(files.reduce((s, f) => s + f.size, 0));
    let storage = $state.raw<Awaited<ReturnType<typeof estimateStorage>>>();
    let storageRequest = 0;
    async function refreshStorage() {
        const request = ++storageRequest;
        const estimate = await estimateStorage();
        if (request === storageRequest) storage = estimate;
    }
    let stateLabel = $derived(
        !online
            ? "Offline"
            : !prefs.isSyncEnabled
              ? "Local only"
              : syncStatus === "failed"
                ? "Sync needs attention"
                : syncStatus === "syncing"
                  ? "Syncing…"
                  : "Up to date"
    );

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
    function remember(id?: string) {
        try {
            if (id) localStorage.setItem("vaultlink-last-file", id);
            else localStorage.removeItem("vaultlink-last-file");
        } catch {
            /* Browser preferences are optional. */
        }
    }
    type Route = { page: Page; id?: string; back: boolean };
    function route(): Route | undefined {
        return history.state?.vaultlink;
    }
    function recordRoute(next: Page, id: string | undefined, push: boolean) {
        const prior = route();
        if (prior?.page === next && prior.id === id) return;
        const value = { vaultlink: { page: next, id, back: push || !!prior?.back } };
        if (push) history.pushState(value, "");
        else history.replaceState(value, "");
    }
    async function restoreRoute() {
        if (!ready) return;
        const next = route();
        closeModal();
        if (next?.page === "Document" && files.some((f) => f.id === next.id))
            await openFile(next.id!, false, false);
        else await navigate(next && next.page !== "Document" ? next.page : "Overview", false);
        // A failed local save can veto navigation while the browser has already moved back.
        recordRoute(page, current?.entry.id, false);
    }
    function goBack() {
        if (route()?.back) history.back();
        else void navigate("All notes");
    }
    function status() {
        prefs = client.settings;
        syncStatus = client.syncAttemptStatus;
        void refreshStorage();
    }
    async function initialize() {
        db = await Vault.open();
        files = db.files;
        client = await SyncClient.create({ fs: db, persistence: db.persistence });
        client.logger.onLogEmitted.add((line) => {
            if (line.level === LogLevel.ERROR) lastSyncError = line.message;
        });
        client.onSettingsChanged.add(status);
        client.onSyncAttemptStatusChanged.add(status);
        db.onChange = (change, origin) => {
            files = db.files;
            void refreshStorage();
            if (origin === "local")
                void client
                    .syncLocallyUpdatedFile({ relativePath: change.path, oldPath: change.oldPath })
                    .catch(report);
            else if (current) {
                const active = files.find((f) => f.id === current?.entry.id);
                if (!active && !doc?.isDirty()) void navigate("Overview", false);
                else if (active?.path === change.path) void doc?.refresh().catch(report);
            }
        };
        status();
        ready = true;
        let last: string | null = null;
        try {
            last = localStorage.getItem("vaultlink-last-file");
        } catch {
            /* No preference yet. */
        }
        if (route()) await restoreRoute();
        else if (last && files.some((f) => f.id === last)) await openFile(last, false, false);
        else recordRoute("Overview", undefined, false);
        if (prefs.isSyncEnabled) syncStatus = "syncing";
        void client.start().catch((e) => {
            lastSyncError = message(e);
            status();
        });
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
            if (online) client?.requestSync();
        };
        const resume = () => {
            if (!document.hidden) {
                void refreshStorage();
                if (navigator.onLine) client?.requestSync();
            }
        };
        const leave = (event: BeforeUnloadEvent) => {
            if (doc?.isDirty()) event.preventDefault();
        };
        const offlineWarning = () =>
            report("Offline launch is unavailable. Reopen the app online to finish installation.");
        online = navigator.onLine;
        window.addEventListener("popstate", restoreRoute);
        window.addEventListener("online", connectivity);
        window.addEventListener("offline", connectivity);
        window.addEventListener("beforeunload", leave);
        document.addEventListener("visibilitychange", resume);
        window.addEventListener("offline-shell-unavailable", offlineWarning);
        return () => {
            window.removeEventListener("popstate", restoreRoute);
            window.removeEventListener("online", connectivity);
            window.removeEventListener("offline", connectivity);
            window.removeEventListener("beforeunload", leave);
            document.removeEventListener("visibilitychange", resume);
            window.removeEventListener("offline-shell-unavailable", offlineWarning);
            clearTimeout(toastTimer);
            void (client?.destroy() ?? Promise.resolve()).finally(release);
        };
    });

    async function navigate(next: Page, push = true) {
        const request = ++generation;
        try {
            await doc?.flush();
        } catch (e) {
            report(e);
            return;
        }
        if (request !== generation) return;
        current = undefined;
        page = next;
        find = "";
        mobileNav = false;
        remember();
        recordRoute(next, undefined, push);
    }
    async function openFile(id: string, focus = false, push = true) {
        const request = ++generation;
        try {
            await doc?.flush();
            const snapshot = await db.snapshot(id);
            if (request !== generation) return;
            if (!snapshot) throw new Error("This file has moved or was deleted.");
            focusBody = focus;
            current = snapshot;
            page = "Document";
            mobileNav = false;
            remember(id);
            recordRoute("Document", id, push);
            closeModal();
        } catch (e) {
            report(e);
        }
    }
    function closeModal() {
        dialog?.close();
        modal = null;
        error = "";
    }
    async function openModal(next: Exclude<Modal, null>) {
        if (!ready || busy) return;
        error = "";
        input = next === "rename" ? (currentFile?.path ?? "") : "";
        if (next === "settings") {
            void refreshStorage();
            endpoint =
                prefs.remoteUri || (process.env.NODE_ENV === "development" ? location.origin : "");
            vaultName = prefs.vaultName;
            token = prefs.token;
        }
        if (next === "new") {
            input = "Untitled";
            for (
                let n = 2;
                files.some((f) => f.path.toLowerCase() === input.toLowerCase() + ".md");
                n++
            )
                input = "Untitled " + n;
        }
        modal = next;
        mobileNav = false;
        await tick();
        if (!dialog.open) dialog.showModal();
        if (next === "search") dialog.querySelector("input")?.focus();
        if (field && (next === "new" || next === "rename" || next === "search")) {
            field.focus();
            field.select();
        }
    }

    async function submit() {
        if (busy) return;
        busy = true;
        error = "";
        try {
            if (modal === "new" || modal === "rename") {
                let path = input.trim().normalize("NFC");
                if (!path) throw new Error("Enter a name for this file.");
                if (modal === "new" && !isNote(path)) path += ".md";
                if (modal === "new") {
                    requestPersistence();
                    const file = await db.create(path, new Uint8Array());
                    await openFile(file.id, true);
                } else if (currentFile) {
                    await doc?.flush();
                    await db.rename(currentFile.path, path, "local");
                    await openFile(currentFile.id);
                }
            } else if (modal === "delete" && currentFile) {
                await doc?.flush();
                await db.deleteFile(currentFile.path, "local");
                await navigate("Overview");
            } else if (modal === "settings") {
                const uri = new URL(endpoint.trim());
                if (
                    !["https:", "http:"].includes(uri.protocol) ||
                    uri.username ||
                    uri.password ||
                    uri.search ||
                    uri.hash
                )
                    throw new Error("Enter the server's HTTP or HTTPS base URL.");
                if (
                    location.protocol === "https:" &&
                    uri.protocol === "http:" &&
                    !["localhost", "127.0.0.1", "[::1]"].includes(uri.hostname)
                )
                    throw new Error("Use HTTPS for a remote sync server.");
                if (!vaultName.trim() || !token.trim())
                    throw new Error("Enter a vault name and access token.");
                await client.setSettings({
                    remoteUri: uri.href.replace(/\/$/u, ""),
                    vaultName: vaultName.trim(),
                    token: token.trim(),
                    isSyncEnabled: true,
                    syncIntervalMs: 60000,
                    networkRetryIntervalMs: 10000
                });
                void navigator.storage?.persist?.().catch(() => false);
                status();
            }
            closeModal();
        } catch (e) {
            error = message(e);
            if (client) status();
        } finally {
            busy = false;
        }
    }
    async function pauseSync() {
        busy = true;
        try {
            await client.setSetting("isSyncEnabled", false);
            status();
            closeModal();
        } catch (e) {
            error = message(e);
        } finally {
            busy = false;
        }
    }
    function attach() {
        if (files.some((f) => !isNote(f.path))) void openModal("attach");
        else pick(true);
    }
    let requestedPersistence = false;
    function requestPersistence() {
        if (requestedPersistence) return;
        requestedPersistence = true;
        void navigator.storage?.persist?.().catch(() => false);
    }
    function pick(attach = false) {
        attachTo = attach ? currentFile?.id : undefined;
        picker.value = "";
        picker.click();
    }
    async function importFiles(list: FileList | null) {
        const target = attachTo;
        attachTo = undefined;
        if (!list?.length) return;
        requestPersistence();
        const failures: string[] = [];
        let imported: Entry | undefined;
        for (const file of Array.from(list)) {
            try {
                const path = (isNote(file.name) ? "" : "Attachments/") + file.name.normalize("NFC");
                imported = await db.create(path, file);
                if (target && currentFile?.id === target) doc?.insertAttachment(imported.path);
            } catch (e) {
                failures.push(file.name + " — " + message(e));
            }
        }
        if (!target && imported) await openFile(imported.id);
        if (failures.length) report(failures.join("\n"));
    }
    function dropFiles(event: DragEvent) {
        if (!event.dataTransfer?.types.includes("Files")) return;
        event.preventDefault();
        if (event.type !== "drop" || !ready || modal) return;
        attachTo = currentFile && isNote(currentFile.path) ? currentFile.id : undefined;
        void importFiles(event.dataTransfer.files);
    }
    function pasteFiles(event: ClipboardEvent) {
        if (
            modal ||
            !currentFile ||
            !isNote(currentFile.path) ||
            !event.clipboardData?.files.length ||
            !(event.target instanceof Element) ||
            !event.target.closest(".cm-content")
        )
            return;
        event.preventDefault();
        attachTo = currentFile.id;
        void importFiles(event.clipboardData.files);
    }
    function keys(event: KeyboardEvent) {
        if (event.key === "Escape" && mobileNav) mobileNav = false;
        if (!ready || modal || !(event.metaKey || event.ctrlKey)) return;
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
    function date(ms: number) {
        return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(ms);
    }
    const today = new Intl.DateTimeFormat(undefined, {
        weekday: "long",
        month: "long",
        day: "numeric"
    }).format(new Date());
</script>

<svelte:window
    onkeydown={keys}
    ondragover={dropFiles}
    ondrop={dropFiles}
    onpastecapture={pasteFiles}
/>
<svelte:head
    ><title
        >{page === "Document" && currentFile ? titleOf(currentFile.path) : page} · VaultLink</title
    ></svelte:head
>
<input type="file" multiple hidden bind:this={picker} onchange={() => importFiles(picker.files)} />
{#snippet fileRow(f: Entry, snippet?: string)}
    {@const Icon = fileIcon(f.path)}
    <button class="file-row" onclick={() => openFile(f.id)}>
        <span class:coral={isNote(f.path)} class:sage={!isNote(f.path)} class="tile small"
            ><Icon size={19} /></span
        >
        <span class="row-copy"
            ><strong>{titleOf(f.path)}</strong><small
                >{snippet || folderOf(f.path) || basename(f.path)}</small
            ></span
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
        <button class="brand" onclick={() => navigate("Overview")}
            ><img src="./logo.svg" alt="" /><span>VaultLink</span></button
        >
        <button class="primary new-note" disabled={!ready} onclick={() => openModal("new")}
            ><Plus size={18} />New note</button
        >
        <button class="searchbox" disabled={!ready} onclick={() => openModal("search")}
            ><Search size={16} /><span>Search workspace</span><kbd>{shortcut} K</kbd></button
        >
        <div class="nav-group">
            <p class="eyeline">Workspace</p>
            <nav aria-label="Workspace">
                {#each nav as [name, Icon]}
                    <button
                        class="nav-item"
                        class:active={page === name}
                        aria-current={page === name ? "page" : undefined}
                        onclick={() => navigate(name)}
                    >
                        <Icon size={18} />{name}{#if name !== "Overview"}<span class="count"
                                >{counts[name]}</span
                            >{/if}
                    </button>
                {/each}
            </nav>
        </div>
        {#if recent.length}
            <div class="nav-group recent-nav">
                <p class="eyeline">Recent files</p>
                {#each recent.slice(0, 5) as f (f.id)}
                    {@const Icon = fileIcon(f.path)}
                    <button
                        class="nav-item"
                        class:active={page === "Document" && currentFile?.id === f.id}
                        onclick={() => openFile(f.id)}
                        ><Icon size={16} /><span class="ellip">{titleOf(f.path)}</span></button
                    >
                {/each}
            </div>
        {/if}
        <div class="side-bottom">
            <button class="storage-button" disabled={!ready} onclick={() => openModal("settings")}>
                <span class="storage-icon"><HardDrive size={17} /></span>
                <span>
                    <strong>Local storage</strong>
                    <small>{storage
                        ? `${formatBytes(storage.usage)} of ${formatBytes(storage.quota)} estimated`
                        : `${formatBytes(used)} in workspace files`}</small>
                </span>
                <Settings2 size={16} />
            </button>
            {#if storage && storage.quota > 0}
                <div class="meter"><i style:width={Math.min(100, 100 * storage.usage / storage.quota) + "%"}></i></div>
            {/if}
        </div>
    </aside>
    <main inert={mobileNav}>
        <header class="topbar">
            <button
                class="icon nav-toggle"
                aria-label="Toggle navigation"
                onclick={() => {
                    if (window.matchMedia("(max-width: 760px)").matches) mobileNav = !mobileNav;
                    else collapsed = !collapsed;
                }}><PanelLeft size={18} /></button
            >
            {#if page === "Document"}<button
                    class="icon"
                    aria-label="Go back"
                    title="Go back"
                    onclick={goBack}><ArrowLeft size={17} /></button
                >{:else}<img class="mobile-mark" src="./logo.svg" alt="VaultLink" />{/if}<span
                class="crumb">Workspace</span
            ><ChevronRight size={13} /><strong class="ellip"
                >{page === "Document" && currentFile ? basename(currentFile.path) : page}</strong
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
        <div class="main-scroll">
            {#if fatal}<section class="canvas">
                    <h1>Open workspace</h1>
                    <p>{fatal}</p>
                    <button class="primary" onclick={() => location.reload()}>Try again</button>
                </section>
            {:else if !ready}<section class="canvas" role="status">Opening workspace…</section>
            {:else if page === "Overview"}
                <section class="canvas overview">
                    <div class="page-heading">
                        <div>
                            <p class="eyeline date">{today}</p>
                            <h1>My workspace</h1>
                        </div>
                        <div class="heading-actions">
                            <button class="secondary" onclick={() => pick()}
                                ><Upload size={16} />Import files</button
                            >
                            {#if files.length}<button
                                    class="primary mobile-new"
                                    onclick={() => openModal("new")}
                                    ><Plus size={16} />New note</button
                                >{/if}
                        </div>
                    </div>
                    {#if !files.length}
                        <section class="welcome">
                            <div class="welcome-copy">
                                <span class="guide-label"
                                    ><BookOpen size={14} />Getting started</span
                                >
                                <h2>Your first note</h2>
                                <p>
                                    Capture a thought in Markdown. Your notes stay on this device,
                                    ready to open offline.
                                </p>
                                <button class="ink-button" onclick={() => openModal("new")}
                                    >Create a note <ArrowRight size={15} /></button
                                >
                            </div>
                            <img
                                class="notebook-art"
                                src="./notebook.webp"
                                alt="An open field notebook with a fountain pen and a mountain photograph"
                            />
                        </section>
                    {/if}
                    <section class="library">
                        <div class="section-head"><h2>Library</h2></div>
                        <div class="collection-grid">
                            {#each collections as c}
                                <button class="collection" onclick={() => navigate(c.name)}>
                                    <span class={"tile " + c.tone}><c.Icon size={20} /></span
                                    ><ArrowUpRight class="card-arrow" size={15} />
                                    <strong>{c.name}</strong><small
                                        >{counts[c.name]}
                                        {counts[c.name] === 1 ? c.singular : c.plural}</small
                                    >
                                </button>
                            {/each}
                        </div>
                    </section>
                    <section>
                        <div class="section-head">
                            <h2>Recent files</h2>
                            {#if files.length > 5}<button
                                    class="text-btn"
                                    onclick={() => navigate("Search")}
                                    >View all <ArrowRight size={14} /></button
                                >{/if}
                        </div>
                        {#if recent.length}<div class="file-list">
                                {#each recent.slice(0, 5) as f (f.id)}{@render fileRow(f)}{/each}
                            </div>
                        {:else}<div class="empty-row">
                                <Clock3 size={21} /><span
                                    >Notes and attachments you edit will appear here.</span
                                >
                            </div>{/if}
                    </section>
                </section>
            {:else if page === "Document" && current}
                {#key current.entry.id + "/" + current.entry.path}<Document
                        bind:this={doc}
                        initial={current}
                        vault={db}
                        {files}
                        {focusBody}
                        {report}
                        onrename={() => openModal("rename")}
                        ondelete={() => openModal("delete")}
                        onopen={openFile}
                        onattach={attach}
                    />{/key}
            {:else}
                <section class="canvas">
                    <div class="page-heading">
                        <h1>{page === "Search" ? "All files" : page}</h1>
                        <button
                            class="secondary"
                            onclick={() => (page === "All notes" ? openModal("new") : pick())}
                            >{#if page === "All notes"}<Plus size={16} />New note{:else}<Upload
                                    size={16}
                                />Import files{/if}</button
                        >
                    </div>
                    <div class="list-tools">
                        <div class="inline-search">
                            <Search size={16} /><input
                                aria-label="Filter files"
                                placeholder="Filter by name or folder…"
                                bind:value={find}
                            />
                        </div>
                        <select aria-label="Sort files" bind:value={sort}
                            ><option value="recent">Last edited</option><option value="name"
                                >Name A–Z</option
                            ></select
                        >
                    </div>
                    {#if matching.length}<div class="file-list">
                            {#each matching as f (f.id)}{@render fileRow(f)}{/each}
                        </div>
                    {:else}<div class="empty">
                            <FolderOpen size={32} />
                            <h2>
                                {find
                                    ? "No matching files"
                                    : page === "Starred"
                                      ? "No starred files yet"
                                      : "No files here yet"}
                            </h2>
                            <p>
                                {find
                                    ? "Try another name or folder."
                                    : page === "Starred"
                                      ? "Star a note or attachment to find it here."
                                      : page === "Attachments"
                                        ? "Import a photo, PDF or another file to add it here."
                                        : "Create a note or import a Markdown file to begin."}
                            </p>
                        </div>{/if}
                </section>
            {/if}
        </div>
    </main>
</div>

<dialog
    bind:this={dialog}
    oncancel={(e) => {
        if (busy) e.preventDefault();
        else closeModal();
    }}
>
    {#if modal}
        <div class="modal-head">
            <h2>
                {{
                    new: "New note",
                    rename: "Rename or move",
                    delete: "Delete file?",
                    settings: "Workspace settings",
                    search: "Search workspace",
                    attach: "Attach a file"
                }[modal]}
            </h2>
            <button class="icon" aria-label="Close dialog" disabled={busy} onclick={closeModal}
                ><X size={19} /></button
            >
        </div>
        {#if modal === "attach"}
            <button
                class="secondary"
                onclick={() => {
                    closeModal();
                    pick(true);
                }}><Upload size={16} />Import a file</button
            >
            <div class="search-results">
                {#each recent.filter((f) => !isNote(f.path)) as f (f.id)}
                    <button
                        class="file-row"
                        onclick={() => {
                            closeModal();
                            doc?.insertAttachment(f.path);
                        }}
                        ><Paperclip size={17} /><span class="row-copy"
                            ><strong>{basename(f.path)}</strong><small>{f.path}</small></span
                        ></button
                    >
                {/each}
            </div>
        {:else if modal === "search"}
            <SearchFiles vault={db} {recent} row={fileRow} open={openFile} />
        {:else}
            <form
                onsubmit={(e) => {
                    e.preventDefault();
                    void submit();
                }}
            >
                {#if modal === "new" || modal === "rename"}
                    <label
                        >{modal === "new" ? "Note name" : "File path"}<input
                            required
                            bind:this={field}
                            bind:value={input}
                            placeholder={modal === "new" ? "Untitled note" : ""}
                            autocomplete="off"
                        /></label
                    >
                    <p class="hint">Use a slash to organize files in folders.</p>
                {:else if modal === "delete"}
                    <p>
                        Delete <strong>{currentFile?.path}</strong> from this workspace? This deletion
                        will sync to your connected vault.
                    </p>
                {:else}
                    <div class="settings-status">
                        <span class="tile sage"><Cloud size={19} /></span>
                        <div>
                            <strong>{stateLabel}</strong><small
                                >{prefs.isSyncEnabled
                                    ? prefs.vaultName
                                    : "Connect a VaultLink server to sync your files."}</small
                            >
                        </div>
                    </div>
                    {#if syncStatus === "failed" && lastSyncError}<p class="notice">
                            {lastSyncError}
                        </p>{/if}
                    <label
                        >Server URL<input
                            type="url"
                            required
                            placeholder="https://vault.example.com"
                            bind:value={endpoint}
                            autocomplete="url"
                        /></label
                    >
                    <label
                        >Vault name<input
                            required
                            bind:value={vaultName}
                            autocomplete="off"
                        /></label
                    >
                    <label
                        >Access token<input
                            type="password"
                            required
                            bind:value={token}
                            autocomplete="off"
                            spellcheck="false"
                        /></label
                    >
                    <p class="hint">
                        Connecting syncs this workspace’s notes and files. The token is stored on
                        this device.
                    </p>
                    <details>
                        <summary>Browser storage</summary>
                        <p>
                            {#if storage}
                                Your browser estimates {formatBytes(Math.max(0, storage.quota - storage.usage))}
                                available for this site. Files, sync data, and the offline app share this space.
                            {:else}
                                Your workspace files use {formatBytes(used)}. The browser hasn’t provided a storage estimate.
                            {/if}
                        </p>
                    </details>
                {/if}
                {#if error}<p class="notice" role="alert">{error}</p>{/if}
                <div class="actions">
                    {#if modal === "settings" && prefs.isSyncEnabled}<button
                            type="button"
                            class="text-btn"
                            disabled={busy}
                            onclick={pauseSync}>Pause sync</button
                        >{/if}
                    <div class="flex-space"></div>
                    <button type="button" class="secondary" disabled={busy} onclick={closeModal}
                        >Cancel</button
                    >
                    <button class="primary" disabled={busy}
                        >{busy
                            ? "Working…"
                            : modal === "new"
                              ? "Create note"
                              : modal === "delete"
                                ? "Delete file"
                                : modal === "rename"
                                  ? "Save"
                                  : prefs.isSyncEnabled
                                    ? "Save settings"
                                    : "Connect vault"}</button
                    >
                </div>
            </form>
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
