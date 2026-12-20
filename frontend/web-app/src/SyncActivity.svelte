<script lang="ts">
    import { SyncStatus, type StoredClient, type SyncClient } from "sync-client";
    import type { Workspace } from "./workspace.svelte";
    import { pendingTransfers } from "./sync-activity";
    import ArrowUp from "@lucide/svelte/icons/arrow-up";
    import ArrowDown from "@lucide/svelte/icons/arrow-down";
    import RefreshCw from "@lucide/svelte/icons/refresh-cw";
    import {message} from "./forms.svelte";

    let {workspace, settings}: {workspace:Workspace; settings:()=>void} = $props();

    let sync = $derived(workspace.sync);
    let history = $state.raw<SyncClient["history"]["entries"]>([]);
    let metadata = $state.raw<StoredClient["sync"]>();
    let loaded = $state(false);
    let problem = $state("");
    let limit = $state(30);

    let pending = $derived(pendingTransfers(metadata,workspace.files,
        workspace.current?.dirty ? workspace.currentFile?.path : undefined));
    let groups = $derived([["Pending uploads", pending.uploads, ArrowUp], ["Pending downloads", pending.downloads, ArrowDown]] as const);

    $effect(() => {
        const client = sync.client;
        if (!client || !sync.enabled) { return; }

        let request = 0;

        function refresh() {
            const generation = ++request;
            history = client?.history.entries.slice(0,50) ?? [];

            void workspace.db.persistence.load().then(stored => {
                if (generation === request) { metadata = stored?.sync; loaded = true; problem = ""; }
            }).catch(e => { if(generation===request) {problem = message(e);} });
        }

        refresh();

        // Many files may finish together. Read one checkpoint for the burst.
        let timer: ReturnType<typeof setTimeout> | undefined;

        const schedule = () => {
            timer ??= setTimeout(() => {timer = undefined; refresh();}, 100);
        };

        const historyChanged = client.history.onHistoryUpdated.add(schedule);
        const statusChanged = client.onSyncAttemptStatusChanged.add(schedule);
        const interval = setInterval(schedule, 2000);

        return () => {
            request++;
            historyChanged();
            statusChanged();
            clearInterval(interval);
            clearTimeout(timer);
        };
    });
</script>

<div class="status"><strong>{sync.label}</strong>
    {#if sync.enabled}
        <button class="text-btn" disabled={!sync.online || sync.attempt === "syncing"} onclick={() => sync.client?.requestSync()}>
            <RefreshCw size={14}/> Sync now
        </button>
    {/if}
</div>

{#if sync.unavailable || problem || workspace.current?.problem || sync.attempt === "failed"}
    <p class="notice" role="alert">{sync.unavailable || problem || workspace.current?.problem || sync.lastError || "Sync failed"}</p>
{/if}

{#if !sync.enabled}
    <p class="muted">Files are stored in this browser. Connect a vault in settings to sync across devices.</p>
{:else if loaded}
    {#each groups as [label, list, Icon]}
        {#if list.length}
            <h3>{label} · {list.length}</h3>
            {#each list.slice(0,limit) as path}<div class="transfer"><Icon size={15}/><span>{path}</span></div>{/each}
        {/if}
    {/each}
    {#if !pending.uploads.length && !pending.downloads.length}<p class="muted">No pending transfers.</p>{/if}
    {#if pending.uploads.length > limit || pending.downloads.length > limit}
        <button class="text-btn" onclick={() => limit+=50}>Show more files</button>
    {/if}
    {#if history.length}
        <h3>Recent activity</h3>
        {#each history as event}
            <div class="event" class:failed={event.status === SyncStatus.ERROR}>
                <span>{event.details.relativePath}</span>
                <time>{event.timestamp.toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})}</time>
                <small>{event.message}</small>
            </div>
        {/each}
    {/if}
{/if}
<button class="secondary" onclick={settings}>Manage sync</button>

<style>
    .status, .transfer {display:flex; gap:8px; align-items:center; margin: 8px 0;}
    .status {justify-content:space-between; margin-bottom: 14px;}
    h3 {font-size:13px; margin: 18px 0 7px;}

    .transfer,.event {font-size:13px; overflow-wrap:anywhere;}
    .event {display:grid; grid-template-columns:1fr auto; padding:8px 0; border-top:1px solid var(--line); gap:2px 12px;}

    small, time {font-size:11px;color:var(--dim);}
    .failed small {color:var(--coral);}
    .secondary {margin-top:18px;}
</style>
