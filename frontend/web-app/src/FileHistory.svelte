<script lang="ts">
    import type { HistoryVersion, SyncClient } from "sync-client";
    import { message } from "./forms.svelte";
    import { formatBytes } from "sync-client/presentation";
    import VersionDiff from "./VersionDiff.svelte";

    let {
        client,
        path,
        documentId,
        contentVersion,
        canRestore,
        busy = $bindable(false)
    }: {
        client: SyncClient;
        path: string;
        documentId: string;
        contentVersion: number;
        canRestore: boolean;
        busy?: boolean;
    } = $props();

    const pageSize = 20;
    const dates = new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "medium"
    });

    let versions = $state.raw<HistoryVersion[]>([]);
    let loading = $state(true);
    let nextVersion = $state.raw<HistoryVersion>();
    let expanded = $state<number>();
    let error = $state("");

    let restoreError = $state("");
    let restored = $state<number>();
    let restoring = $state<number>();
    let readyToRestore = $derived(
        canRestore && versions[0]?.vaultUpdateId === contentVersion
    );

    async function loadPage(head: number, before?: number) {
        loading = true;
        error = "";

        if (before === undefined) {
            versions = [];
        }

        try {
            const page = await client.getDocumentHistory(
                documentId,
                pageSize + 1,
                before
            );

            if (contentVersion !== head) {
                return;
            }

            // The lookahead is also the predecessor of the last visible edit.
            nextVersion = page[pageSize];
            versions = [...versions, ...page.slice(0, pageSize)];

            if (versions[0] && versions[0].vaultUpdateId !== contentVersion) {
                client.requestSync();
            }
        } catch (e) {
            if (contentVersion === head) {
                error = message(e);
            }
        } finally {
            if (contentVersion === head) {
                loading = false;
            }
        }
    }

    $effect(() => {
        void loadPage(contentVersion);
    });

    function loadMore() {
        return loadPage(contentVersion, versions.at(-1)?.vaultUpdateId);
    }

    async function restore(version: HistoryVersion) {
        if (busy || !readyToRestore) {
            return;
        }

        busy = true;
        restoreError = "";
        restored = undefined;
        restoring = version.vaultUpdateId;

        try {
            await client.restoreDocumentVersion(version, contentVersion);
            restored = version.vaultUpdateId;
        } catch (e) {
            restoreError = message(e);
        } finally {
            restoring = undefined;
            busy = false;
        }
    }
</script>

<p class="history-path">{path}</p>
{#if restoreError}<p class="notice" role="alert">{restoreError}</p>{/if}
{#if restored !== undefined}<p role="status">
        Restored version {restored} as a new edit.
    </p>{/if}
{#if versions.length}
    {#if versions.length > 1}
        <p class="hint">
            {readyToRestore
                ? "Restoring a version saves its contents as a new edit."
                : "The current file must finish syncing before you can restore a version."}
        </p>
    {/if}
    <ol aria-label="File versions">
        {#each versions as version, index (version.vaultUpdateId)}
            <li>
                <div>
                    <strong>{version.userId}</strong>
                    <time datetime={version.updatedDate}>
                        {dates.format(new Date(version.updatedDate))}
                    </time>
                    <span>
                        Version {version.vaultUpdateId} · {formatBytes(
                            version.contentSize
                        )}
                    </span>
                    <button
                        class="text-btn changes"
                        aria-expanded={expanded === version.vaultUpdateId}
                        aria-label={`${expanded === version.vaultUpdateId ? "Hide" : "Show"} changes for version ${version.vaultUpdateId}`}
                        onclick={() =>
                            (expanded =
                                expanded === version.vaultUpdateId
                                    ? undefined
                                    : version.vaultUpdateId)}
                    >
                        {expanded === version.vaultUpdateId
                            ? "Hide changes"
                            : "Show changes"}
                    </button>
                </div>
                {#if index === 0}
                    <span class="current">Latest</span>
                {:else}
                    <button
                        class="secondary"
                        disabled={busy || !readyToRestore}
                        aria-label={`Restore version ${version.vaultUpdateId}`}
                        onclick={() => restore(version)}
                    >
                        {restoring === version.vaultUpdateId
                            ? "Restoring…"
                            : "Restore"}
                    </button>
                {/if}
                {#if expanded === version.vaultUpdateId}
                    <VersionDiff
                        {client}
                        {version}
                        previous={versions[index + 1] ?? nextVersion}
                    />
                {/if}
            </li>
        {/each}
    </ol>
{/if}

{#if error}
    <p class="notice" role="alert">Couldn’t load file history. {error}</p>
    <button class="secondary" onclick={loadMore}>Retry</button>
{:else if loading}
    <p class="hint" role="status">Loading versions…</p>
{:else if nextVersion}
    <button class="secondary" onclick={loadMore}>Load older versions</button>
{:else if !versions.length}
    <p>No synced versions yet.</p>
{/if}

<style>
    .history-path {
        margin: 0 0 12px;
        overflow-wrap: anywhere;
    }

    ol {
        list-style: none;
        margin: 0;
        padding: 0;
    }

    li {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        align-items: center;
        gap: 8px 12px;
        padding: 12px 0;
        border-top: 1px solid var(--line);
    }

    li div {
        display: grid;
        gap: 3px;
        overflow-wrap: anywhere;
    }

    li strong {
        font-size: 14px;
    }
    li time,
    li span {
        color: var(--dim);
        font-size: 12px;
    }
    .current {
        font-weight: 600;
    }
    .changes {
        justify-self: start;
    }
</style>
