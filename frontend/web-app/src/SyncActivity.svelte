<script lang="ts">
    import {
        SyncStatus,
        type SyncClient,
        type TransferProgress
    } from "sync-client";
    import { historyMessage, transferDetails } from "sync-client/presentation";
    import SyncDiagnostics from "./SyncDiagnostics.svelte";
    import type { Workspace } from "./workspace.svelte";
    import ArrowUp from "@lucide/svelte/icons/arrow-up";
    import ArrowDown from "@lucide/svelte/icons/arrow-down";
    import RefreshCw from "@lucide/svelte/icons/refresh-cw";

    let {
        workspace,
        settings
    }: { workspace: Workspace; settings: () => void } = $props();

    let sync = $derived(workspace.sync);
    let history = $state.raw<SyncClient["history"]["entries"]>([]);
    let pending = $state.raw<ReturnType<SyncClient["getPendingTransfers"]>>({
        uploads: [],
        downloads: []
    });
    let limit = $state(30);
    let transfer = $state.raw<TransferProgress>();

    $effect(() => {
        const client = sync.client;
        transfer = client?.transferProgress;

        return client?.onTransferProgress.add((next) => {
            transfer = next;
        });
    });

    let groups = $derived([
        ["Pending uploads", pending.uploads, ArrowUp],
        ["Pending downloads", pending.downloads, ArrowDown]
    ] as const);

    $effect(() => {
        const client = sync.client;
        if (!client || !sync.enabled) {
            return;
        }

        const files = workspace.files;
        const dirty = workspace.current?.dirty
            ? workspace.currentFile?.path
            : undefined;

        const refresh = () => {
            pending = client.getPendingTransfers(files, dirty);
            history = client.history.entries.slice();
        };

        refresh();

        // Coalesce commits and history entries from the same batch of files.
        let timer: ReturnType<typeof setTimeout> | undefined;

        const schedule = () => {
            timer ??= setTimeout(() => {
                timer = undefined;
                refresh();
            }, 100);
        };

        const historyChanged = client.history.onHistoryUpdated.add(schedule);
        const stateChanged = client.onSyncStateChanged.add(schedule);

        // A scan can change exclusions without committing any documents.
        const attemptChanged = client.onSyncAttemptStatusChanged.add(schedule);

        return () => {
            historyChanged();
            stateChanged();
            attemptChanged();
            clearTimeout(timer);
        };
    });
</script>

<div class="status">
    <strong>{sync.label}</strong>
    {#if sync.enabled}
        <button
            class="text-btn"
            disabled={!sync.online || sync.attempt === "syncing"}
            onclick={() => sync.client?.requestSync()}
        >
            <RefreshCw size={14} /> Sync now
        </button>
    {/if}
</div>

{#if sync.unavailable || workspace.current?.problem || sync.attempt === "failed"}
    <p class="notice" role="alert">
        {sync.unavailable ||
            workspace.current?.problem ||
            sync.lastError ||
            "Sync failed"}
    </p>
{/if}

{#if !sync.enabled}
    <p class="muted">
        Files are stored in this browser. Connect a vault in settings to sync
        across devices.
    </p>
{:else if sync.client}
    {#if transfer}
        {@const action =
            transfer.direction === "upload" ? "Uploading" : "Downloading"}
        <div class="progress">
            <strong>{action} {transfer.path}</strong>
            <progress
                aria-label={action + " " + transfer.path}
                value={transfer.transferredBytes}
                max={Math.max(1, transfer.totalBytes)}
            ></progress>
            <small>{transferDetails(transfer)}</small>
        </div>
    {/if}
    {#each groups as [label, list, Icon] (label)}
        {#if list.length}
            <h3>{label} · {list.length}</h3>
            {#each list.slice(0, limit) as path, index (index)}<div
                    class="transfer"
                >
                    <Icon size={15} /><span>{path}</span>
                </div>{/each}
        {/if}
    {/each}
    {#if !transfer && !pending.uploads.length && !pending.downloads.length}<p
            class="muted"
        >
            No pending transfers.
        </p>{/if}
    {#if pending.uploads.length > limit || pending.downloads.length > limit}
        <button class="text-btn" onclick={() => (limit += 50)}>
            Show more files
        </button>
    {/if}
    {#if history.length}
        <h3>Recent activity</h3>
        {#each history as event (event)}
            <div class="event" class:failed={event.status === SyncStatus.ERROR}>
                <span>{event.details.relativePath}</span>
                <time>
                    {event.timestamp.toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit"
                    })}
                </time>
                <small>{historyMessage(event)}</small>
            </div>
        {/each}
    {/if}
{/if}
{#if sync.client}
    {#key sync.client}
        <SyncDiagnostics
            client={sync.client}
            dirty={workspace.current?.dirty ?? false}
        />
    {/key}
{/if}

<button class="secondary" onclick={settings}>Manage sync</button>

<style>
    .progress {
        display: grid;
        gap: 6px;
        padding: 10px 0;
        font-size: 13px;
        overflow-wrap: anywhere;
        font-variant-numeric: tabular-nums;
    }
    .progress progress {
        width: 100%;
        height: 8px;
        accent-color: var(--accent);
    }
    .status,
    .transfer {
        display: flex;
        gap: 8px;
        align-items: center;
        margin: 8px 0;
    }
    .status {
        justify-content: space-between;
        margin-bottom: 14px;
    }
    h3 {
        font-size: 13px;
        margin: 18px 0 7px;
    }

    .transfer,
    .event {
        font-size: 13px;
        overflow-wrap: anywhere;
    }
    .event {
        display: grid;
        grid-template-columns: 1fr auto;
        padding: 8px 0;
        border-top: 1px solid var(--line);
        gap: 2px 12px;
    }

    small,
    time {
        font-size: 11px;
        color: var(--dim);
    }
    .failed small {
        color: var(--coral);
    }
    .secondary {
        margin-top: 18px;
    }
</style>
