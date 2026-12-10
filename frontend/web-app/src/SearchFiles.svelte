<script lang="ts">
    import type { Snippet } from "svelte";
    import Search from "@lucide/svelte/icons/search";
    import { decodeNote, folderOf, isNote } from "./files";
    import type { Entry, Vault } from "./storage";

    let {
        vault,
        recent,
        row,
        open,
        placeholder = "Search files and note text"
    }: {
        vault: Vault;
        recent: Entry[];
        row: Snippet<[Entry, string, (id: string) => void]>;
        open: (id: string) => void;
        placeholder?: string;
    } = $props();
    let query = $state(""),
        limit = $state(50),
        snippets = $state.raw<{ file: Entry; snippet: string }[]>([]),
        scanning = $state(false),
        error = $state("");
    let term = $derived(query.trim().toLowerCase());
    let names = $derived.by(() => {
        const result: Entry[] = [];
        for (const file of recent) {
            if (file.path.toLowerCase().includes(term)) {
                result.push(file);
            }
            if (result.length === limit) {
                break;
            }
        }
        return result;
    });

    // Keep recently searched notes across keystrokes with a bounded character budget.
    const cache = new Map<string, string>();
    let cachedChars = 0;
    async function noteText(file: Entry) {
        const hit = cache.get(file.revision);
        if (hit !== undefined) {
            return hit;
        }
        const data = await vault.read(file.path);
        const text = data && decodeNote(data.content);
        if (
            text !== undefined &&
            text.length <= 2_000_000 &&
            vault.entry(file.id)?.revision === file.revision &&
            !cache.has(file.revision)
        ) {
            while (cache.size && (cachedChars + text.length > 2_000_000 || cache.size >= 512)) {
                const oldest = cache.keys().next().value!;
                cachedChars -= cache.get(oldest)!.length;
                cache.delete(oldest);
            }
            cache.set(file.revision, text);
            cachedChars += text.length;
        }
        return text;
    }

    $effect(() => {
        const needle = term,
            candidates = recent,
            available = limit - names.length;
        snippets = [];
        error = "";
        const shouldScan = !!needle && available > 0;
        scanning = shouldScan;
        if (!shouldScan) {
            return;
        }
        let cancelled = false;
        // Search one note at a time.
        async function scan() {
            const matches: typeof snippets = [];
            try {
                for (const file of candidates) {
                    if (cancelled || matches.length >= available) {
                        break;
                    }
                    if (!isNote(file.path) || file.path.toLowerCase().includes(needle)) {
                        continue;
                    }
                    const text = await noteText(file);
                    if (cancelled) {
                        break;
                    }
                    if (text === undefined) {
                        continue;
                    }
                    const at = text.toLowerCase().indexOf(needle);
                    if (at >= 0) {
                        matches.push({
                            file,
                            snippet: text
                                .slice(Math.max(0, at - 25), at + needle.length + 45)
                                .replace(/\s+/gu, " ")
                        });
                        if (matches.length === 1 || matches.length % 5 === 0) {
                            snippets = [...matches];
                        }
                    }
                }
                if (!cancelled) {
                    snippets = matches;
                }
            } catch (e) {
                if (!cancelled) {
                    error = e instanceof Error ? e.message : String(e);
                }
            } finally {
                if (!cancelled) {
                    scanning = false;
                }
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
        oninput={() => (limit = 50)}
        aria-label={placeholder}
        placeholder={placeholder + "…"}
        onkeydown={(event) => {
            const first = names[0] ?? snippets[0]?.file;
            if (event.key === "Enter" && first) {
                open(first.id);
            }
        }}
    />
</div>
<div class="search-results">
    {#each names as file (file.id)}{@render row(
            file,
            folderOf(file.path) || "Workspace",
            open
        )}{/each}
    {#each snippets as result (result.file.id)}{@render row(
            result.file,
            result.snippet,
            open
        )}{/each}
    {#if names.length + snippets.length === limit && recent.length > limit}
        <button class="secondary" onclick={() => (limit += 50)}>Show more files</button>
    {/if}
    {#if scanning}<p class="muted" role="status">Searching note text…</p>
    {:else if error}<p class="notice" role="alert">{error}</p>
    {:else if !names.length && !snippets.length}<p class="muted">No matching files.</p>{/if}
</div>
