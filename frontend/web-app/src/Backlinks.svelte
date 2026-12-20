<script lang="ts" module>
    import { BacklinkIndex } from "./links";

    const indexes = new WeakMap<Vault, BacklinkIndex>();
</script>

<script lang="ts">
    import type { Entry, Vault } from "./storage";
    import type { WikiIndex } from "./links";
    import { titleOf, folderOf } from "./files";
    import CornerDownLeft from "@lucide/svelte/icons/corner-down-left";

    let {target, files, vault, wiki, open}: {
        target: Entry; files: Entry[]; vault: Vault; wiki: WikiIndex; open: (id:string) => void;
    } = $props();

    let sources = $state.raw<Entry[]>([]);
    let error = $state(false);

    $effect(() => {
        const index = indexes.get(vault) ?? new BacklinkIndex();
        indexes.set(vault, index);

        const request = new AbortController();
        const {signal} = request;
        void index.find(target, files, wiki, (id, revision) => vault.readText(id, revision), signal)
            .then(list => { if (!signal.aborted) { sources = list; error = false; } })
            .catch(() => { if (!signal.aborted) { error = true; } });

        return () => request.abort();
    });
</script>

{#if sources.length || error}
    <section aria-label="Backlinks" class="linked">
        <span class="eyeline">Backlinks · {sources.length}</span>
        {#if error}<p class="muted">Some references couldn't be read.</p>{/if}
        {#each sources as source (source.id)}
            <button class="secondary" title={source.path} onclick={() => open(source.id)}>
                <CornerDownLeft size={14} />
                <span class="ellip">{titleOf(source.path)}</span>
                {#if folderOf(source.path)}<small class="ellip">{folderOf(source.path)}</small>{/if}
            </button>
        {/each}
    </section>
{/if}

<style>
    button { max-width: 100%; }
    small { color: var(--dim); font-weight: 400; }
</style>
