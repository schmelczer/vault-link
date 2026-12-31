<script lang="ts">
    import { onMount } from "svelte";
    import type { HistoryVersion, SyncClient } from "sync-client";
    import { message } from "./forms.svelte";
    import { compactDiff } from "./version-diff";

    let {
        client,
        version,
        previous
    }: {
        client: SyncClient;
        version: HistoryVersion;
        previous: HistoryVersion | undefined;
    } = $props();

    let limit = $state(60);
    let preview = $state.raw<Promise<ReturnType<typeof compactDiff>>>();
    let controller: AbortController;

    function load() {
        controller?.abort();
        controller = new AbortController();

        const { signal } = controller;
        const before = previous
            ? client.getDocumentVersionContent(previous, signal)
            : new Uint8Array();

        preview = Promise.all([
            before,
            client.getDocumentVersionContent(version, signal)
        ]).then(([oldBytes, newBytes]) => {
            signal.throwIfAborted();
            return compactDiff(oldBytes, newBytes);
        });
    }

    onMount(() => {
        load();

        return () => controller.abort();
    });
</script>

<section aria-label={`Changes in version ${version.vaultUpdateId}`}>
    <p class="hint">
        {previous
            ? `Compared with version ${previous.vaultUpdateId}`
            : "File created"}
    </p>
    {#if preview}
        {#await preview}
            <p class="hint" role="status">Loading changes…</p>
        {:then diff}
            {#if diff.note}<p class="hint">{diff.note}</p>{/if}
            {#if diff.lines.length}
                <pre aria-label="Compact diff"><code
                        >{#each diff.lines.slice(0, limit) as line, index (index)}<span
                                class:added={line.startsWith("+")}
                                class:removed={line.startsWith("-")}
                                class:range={line.startsWith("@@")}
                                >{line + "\n"}</span
                            >{/each}</code
                    ></pre>
                {#if diff.lines.length > limit}
                    <button class="text-btn" onclick={() => (limit += 60)}>
                        Show more diff lines
                    </button>
                {/if}
            {/if}
        {:catch error}
            <p class="notice" role="alert">
                Couldn’t load this comparison. {message(error)}
            </p>
            <button class="text-btn" onclick={load}>Retry comparison</button>
        {/await}
    {/if}
</section>

<style>
    section {
        min-width: 0;
        grid-column: 1 / -1;
    }
    .hint {
        margin: 4px 0 8px;
    }

    pre {
        margin: 0 0 6px;
        max-height: 20rem;
        overflow: auto;
        border: 1px solid var(--line);
        border-radius: 6px;
        background: var(--paper);
        font:
            12px/1.55 ui-monospace,
            monospace;
        tab-size: 4;
    }

    code {
        display: block;
        min-width: 100%;
        width: max-content;
    }
    code span {
        display: block;
        padding: 0 8px;
    }
    .added {
        color: light-dark(#185633, #b7e6ba);
        background: light-dark(#e9f4e9, #293b2d);
    }
    .removed {
        color: light-dark(#842e23, #ffb29e);
        background: light-dark(#fbebe7, #482e2b);
    }
    .range {
        color: var(--dim);
        background: var(--panel);
    }
</style>
