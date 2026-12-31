<script lang="ts">
    import { onMount } from "svelte";
    import { normalizePath, validatePath } from "sync-client/host";
    import {
        type DeletedDocument,
        type SyncClient,
        type TrashPage
    } from "sync-client";
    import { formatBytes } from "sync-client/presentation";
    import { message, type Submission } from "./forms.svelte";
    import type { Vault } from "./storage";

    let {
        client,
        db,
        form
    }: {
        client: SyncClient;
        db: Vault;
        form: Submission;
    } = $props();

    const dates = new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short"
    });
    let page = $state.raw<TrashPage>();
    let selected = $state.raw<DeletedDocument>();
    let destination = $state("");
    let loading = $state(true);
    let error = $state("");
    let restored = $state("");

    async function load(before?: number) {
        loading = true;
        error = "";
        selected = undefined;
        form.error = "";

        try {
            const next = await client.getTrash(before);
            page =
                page && before !== undefined
                    ? {
                          ...next,
                          documents: [...page.documents, ...next.documents]
                      }
                    : next;
        } catch (cause) {
            error = message(cause);
        } finally {
            loading = false;
        }
    }

    function choose(entry: DeletedDocument) {
        selected = entry;
        destination = entry.path;
        restored = "";
        form.error = "";
    }

    function restore(entry: DeletedDocument) {
        return form.run(async () => {
            const path = normalizePath(destination.trim());
            validatePath(
                path,
                db.files.map((file) => file.path),
                db.folders
            );

            await client.restoreDeletedDocument(entry, path);
            restored = path;
            await load();
        });
    }

    onMount(() => {
        void load();
    });
</script>

<div class="summary">
    {#if page}
        <span>
            {page.totalCount}
            {page.totalCount === 1 ? "file" : "files"} · {formatBytes(
                page.totalBytes
            )}
        </span>
    {/if}
    <button
        class="text-btn"
        disabled={loading || form.busy}
        onclick={() => load()}
    >
        Refresh
    </button>
</div>

{#if error}<p class="notice" role="alert">
        Couldn’t load deleted files. {error}
    </p>{/if}
{#if restored}<p role="status">
        Restored <strong>{restored}</strong> on the server.
    </p>{/if}
{#if page?.retentionDays === 0}
    <p class="muted">The recycle bin is disabled on this server.</p>
{:else if page}
    <p class="hint">
        Files can be restored for {page.retentionDays}
        {page.retentionDays === 1 ? "day" : "days"} after deletion. Restoring creates
        a new file on all synced devices.
    </p>
    {#each page.documents as entry (entry.stateTag)}
        <div class="item">
            <div class="row">
                <div>
                    <strong>{entry.path}</strong>
                    <small>
                        Deleted by {entry.userId} · {dates.format(
                            new Date(entry.deletedDate)
                        )} · {formatBytes(entry.contentSize)}
                    </small>
                </div>
                {#if selected !== entry}
                    <button
                        class="secondary"
                        aria-label={"Restore " + entry.path}
                        disabled={form.busy || loading}
                        onclick={() => choose(entry)}
                    >
                        Restore…
                    </button>
                {/if}
            </div>
            {#if selected === entry}
                <form
                    onsubmit={(event) => {
                        event.preventDefault();
                        void restore(entry);
                    }}
                >
                    <label>
                        Restore to<input
                            required
                            bind:value={destination}
                            autocomplete="off"
                            disabled={form.busy}
                        />
                    </label>
                    {#if form.error}<p class="notice" role="alert">
                            {form.error}
                        </p>{/if}
                    <div class="actions">
                        <button
                            type="button"
                            class="secondary"
                            disabled={form.busy}
                            onclick={() => (selected = undefined)}
                        >
                            Cancel
                        </button>
                        <button class="primary" disabled={form.busy}>
                            {form.busy ? "Restoring…" : "Restore file"}
                        </button>
                    </div>
                </form>
            {/if}
        </div>
    {:else}
        <p class="muted">No recently deleted files.</p>
    {/each}
    {#if page.nextBefore !== null}
        {@const before = page.nextBefore}
        <button
            class="text-btn"
            disabled={loading || form.busy}
            onclick={() => load(before)}
        >
            Load older deletions
        </button>
    {/if}
{/if}
{#if loading}<p class="hint" role="status">Loading deleted files…</p>{/if}

<style>
    .summary,
    .row {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 12px;
    }
    .summary,
    .item {
        font-size: 14px;
    }
    .item {
        padding: 14px 0;
        border-top: 1px solid var(--line);
    }
    .actions {
        margin-top: 12px;
        justify-content: flex-end;
    }
    strong {
        overflow-wrap: anywhere;
    }
    small {
        display: block;
        margin-top: 4px;
        color: var(--dim);
        overflow-wrap: anywhere;
    }
</style>
