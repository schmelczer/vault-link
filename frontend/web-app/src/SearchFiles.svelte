<script lang="ts">
    import type { Snippet } from "svelte";
    import Search from "@lucide/svelte/icons/search";
    import { decodeNote, isNote } from "./files";
    import type { Entry, Vault } from "./storage";

    let {
        vault,
        recent,
        row,
        open
    }: {
        vault: Vault;
        recent: Entry[];
        row: Snippet<[Entry, string?]>;
        open: (id: string) => void;
    } = $props();
    let query = $state(""),
        snippets = $state.raw<{ file: Entry; snippet: string }[]>([]),
        scanning = $state(false),
        error = $state("");
    let term = $derived(query.trim().toLowerCase());
    let names = $derived(
        recent.filter((file) => file.path.toLowerCase().includes(term)).slice(0, 50)
    );

    $effect(() => {
        const needle = term,
            candidates = recent,
            available = 50 - names.length;
        snippets = [];
        error = "";
        const shouldScan = !!needle && available > 0;
        scanning = shouldScan;
        if (!shouldScan) return;
        let cancelled = false;
        // Search one note at a time.
        async function scan() {
            const matches: typeof snippets = [];
            try {
                for (const file of candidates) {
                    if (cancelled || matches.length >= available) break;
                    if (!isNote(file.path) || file.path.toLowerCase().includes(needle))
                        continue;
                    const data = await vault.read(file.path);
                    const text = data && decodeNote(data.content);
                    if (text === undefined) continue;
                    const at = text.toLowerCase().indexOf(needle);
                    if (at >= 0)
                        matches.push({
                            file,
                            snippet: text
                                .slice(Math.max(0, at - 25), at + needle.length + 45)
                                .replace(/\s+/gu, " ")
                        });
                }
                if (!cancelled) snippets = matches;
            } catch (e) {
                if (!cancelled) error = e instanceof Error ? e.message : String(e);
            } finally {
                if (!cancelled) scanning = false;
            }
        }
        const timer = setTimeout(scan, 120);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    });
</script>

<div class="inline-search">
    <Search size={17} /><input
        bind:value={query}
        aria-label="Search files and note text"
        placeholder="Search files and note text…"
        onkeydown={(event) => {
            const first = names[0] ?? snippets[0]?.file;
            if (event.key === "Enter" && first) open(first.id);
        }}
    />
</div>
<div class="search-results">
    {#each names as file (file.id)}{@render row(file)}{/each}
    {#each snippets as result (result.file.id)}{@render row(result.file, result.snippet)}{/each}
    {#if scanning}<p class="muted" role="status">Searching note text…</p>
    {:else if error}<p class="notice" role="alert">{error}</p>
    {:else if !names.length && !snippets.length}<p class="muted">No matching files.</p>{/if}
</div>
