<script lang="ts">
    import { onDestroy } from "svelte";
    import {
        diagnosticMessage,
        diagnosticStatusLabel,
        diagnosticWarningMessage,
        matchesDiagnostic
    } from "sync-client/presentation";
    import type {
        IntegrityReport,
        RecoveryEntry,
        SyncClient
    } from "sync-client";
    import { message as errorMessage } from "./forms.svelte";

    let { client, dirty }: { client: SyncClient; dirty: boolean } = $props();
    let report = $state.raw<IntegrityReport>();
    let entries = $state.raw<RecoveryEntry[]>();
    let message = $state("");
    let busy = $state(false);
    let filter = $state("");
    let limit = $state(40);
    const controller = new AbortController();

    let rows = $derived(
        report?.files.filter((row) => matchesDiagnostic(row, filter)) ?? []
    );

    onDestroy(() => controller.abort());

    async function run(
        operation: "check" | "list" | "restore",
        id?: string
    ): Promise<void> {
        busy = true;
        message = "";

        try {
            if (operation === "check") {
                report = undefined;
                report = await client.checkIntegrity(controller.signal);
                limit = 40;
            } else if (operation === "list") {
                entries = await client.recoveryEntries();
            } else if (id) {
                const path = await client.restoreRecoveryCopy(id);
                report = undefined;
                message = "Restored as " + path;
            }
        } catch (error) {
            message = errorMessage(error);
        } finally {
            busy = false;
        }
    }
</script>

<div class="tools">
    <button class="text-btn" disabled={busy} onclick={() => run("check")}>
        Check sync
    </button>
    <button class="text-btn" disabled={busy} onclick={() => run("list")}>
        Local recovery
    </button>
</div>

{#if busy || message}
    <p role="status">{busy ? "Working…" : message}</p>
{/if}

{#if report}
    <section>
        <h3>Saved files · {report.files.length}</h3>
        {#if dirty}<p class="notice">
                This check excludes unsaved editor changes.
            </p>{/if}
        {#each report.warnings as warning, index (index)}
            <p class="notice" role="alert">
                {diagnosticWarningMessage(warning)}
            </p>
        {/each}

        <input
            type="search"
            aria-label="Filter sync diagnostics"
            placeholder="Filter by file or status"
            bind:value={filter}
        />
        {#each rows.slice(0, limit) as row (row)}
            <details>
                <summary>
                    {row.path} ·
                    <strong>{diagnosticStatusLabel(row.status)}</strong>
                </summary>
                <p>{diagnosticMessage(row.reason)}</p>
                {#if row.serverPath && row.serverPath !== row.path}<p>
                        Server path · {row.serverPath}
                    </p>{/if}
                <div>
                    Checkpoint · {row.checkpointVersion ?? "—"} · {row.checkpointHash ??
                        "—"}
                </div>
                <div>
                    Server · {row.serverVersion ?? "—"} · {row.serverHash ??
                        "—"}
                </div>
                <div>Local · {row.localHash ?? "—"}</div>
            </details>
        {:else}
            <p class="muted">No matching files.</p>
        {/each}
        {#if rows.length > limit}
            <button class="text-btn" onclick={() => (limit += 40)}>
                Show more results
            </button>
        {/if}
    </section>
{/if}

{#if entries}
    <section>
        <h3>Local recovery · {entries.length}</h3>
        <p class="muted">
            Restore creates a new file in the vault. It can sync to other
            devices.
        </p>
        {#each entries as entry (entry.id)}
            <article>
                {entry.path} · {entry.reason === "delete"
                    ? "Deleted"
                    : "Replaced"}
                <div>{new Date(entry.timestamp).toLocaleString()}</div>
                <button
                    class="text-btn"
                    disabled={busy}
                    onclick={() => run("restore", entry.id)}
                >
                    Restore a copy
                </button>
            </article>
        {:else}
            <p class="muted">No local recovery copies yet.</p>
        {/each}
    </section>
{/if}

<style>
    .tools {
        display: flex;
        gap: 12px;
        margin-top: 16px;
        flex-wrap: wrap;
    }
    section {
        font-size: 13px;
        overflow-wrap: anywhere;
    }
    h3 {
        font-size: 13px;
    }
    details,
    article {
        border-top: 1px solid var(--line);
        padding: 8px 0;
    }
    summary {
        cursor: pointer;
    }
    section div {
        color: var(--dim);
        font-size: 12px;
        margin-top: 4px;
    }
    input {
        width: 100%;
        margin-bottom: 8px;
    }
</style>
