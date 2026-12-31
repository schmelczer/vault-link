<script lang="ts">
    import { normalizePath } from "sync-client/host";
    import type { Snippet } from "svelte";
    import Folder from "@lucide/svelte/icons/folder";
    import Search from "@lucide/svelte/icons/search";
    import { basename, folderOf, isNote } from "./files";
    import type { Entry, Vault } from "./storage";

    let {
        vault,
        recent,
        folders,
        openFolder,
        fileDetails,
        open,
        placeholder = "Search files and note text"
    }: {
        vault: Vault;
        recent: Entry[];
        folders: string[];
        openFolder: ((path: string) => void) | undefined;
        fileDetails: Snippet<[Entry, string]>;
        open: (id: string) => void;
        placeholder?: string;
    } = $props();

    let query = $state(""),
        limit = $state(50),
        snippets = $state.raw<{ file: Entry; snippet: string }[]>([]),
        scanning = $state(false),
        error = $state("");

    let term = $derived(normalizePath(query.trim()).toLowerCase());
    let directories = $derived(
        term
            ? folders
                  .filter((path) => path.toLowerCase().includes(term))
                  .slice(0, limit)
            : []
    );

    let names = $derived.by(() => {
        const result: Entry[] = [];

        for (const file of recent) {
            if (result.length + directories.length === limit) {
                break;
            }

            if (file.path.toLowerCase().includes(term)) {
                result.push(file);
            }
        }

        return result;
    });

    // Keep recently searched notes across keystrokes with a bounded character budget.
    // Cache eviction must not retrigger the search effect.
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const cache = new Map<string, string>();
    let cachedChars = 0;

    async function noteText(file: Entry) {
        const hit = cache.get(file.revision);
        if (hit !== undefined) {
            return hit;
        }

        const text = await vault.readText(file.id, file.revision);

        if (
            text !== undefined &&
            text.length <= 2_000_000 &&
            !cache.has(file.revision)
        ) {
            while (
                cache.size &&
                (cachedChars + text.length > 2_000_000 || cache.size >= 512)
            ) {
                const oldest = cache.entries().next();

                if (oldest.done) {
                    break;
                }

                const [revision, content] = oldest.value;
                cachedChars -= content.length;
                cache.delete(revision);
            }

            cache.set(file.revision, text);
            cachedChars += text.length;
        }

        return text;
    }

    $effect(() => {
        const needle = term,
            candidates = recent,
            available = limit - directories.length - names.length;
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

                    if (
                        !isNote(file.path) ||
                        file.path.toLowerCase().includes(needle)
                    ) {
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
                                .slice(
                                    Math.max(0, at - 25),
                                    at + needle.length + 45
                                )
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

{#snippet resultRow(file: Entry, detail: string)}
    <button class="file-row" onclick={() => open(file.id)}>
        {@render fileDetails(file, detail)}
    </button>
{/snippet}

<div class="inline-search">
    <Search size={17} /><input
        bind:value={query}
        oninput={() => (limit = 50)}
        aria-label={placeholder}
        placeholder={placeholder + "…"}
        onkeydown={(event) => {
            if (event.key !== "Enter" || event.isComposing) {
                return;
            }
            const first = names[0] ?? snippets[0]?.file;
            if (directories[0] !== undefined) {
                openFolder?.(directories[0]);
            } else if (first) {
                open(first.id);
            }
        }}
    />
</div>
<div class="search-results">
    {#each directories as path (path)}
        <button class="file-row" onclick={() => openFolder?.(path)}>
            <span class="tile small ochre"><Folder size={19} /></span>
            <span class="row-copy">
                <strong>{basename(path)}</strong><small>
                    Folder · {folderOf(path) || "Workspace"}
                </small>
            </span>
        </button>
    {/each}
    {#each names as file (file.id)}
        {@render resultRow(file, folderOf(file.path) || "Workspace")}
    {/each}
    {#each snippets as result (result.file.id)}
        {@render resultRow(result.file, result.snippet)}
    {/each}
    {#if directories.length + names.length + snippets.length === limit && folders.length + recent.length > limit}
        <button class="secondary" onclick={() => (limit += 50)}>
            {openFolder ? "Show more results" : "Show more files"}
        </button>
    {/if}
    {#if scanning}<p class="muted" role="status">Searching note text…</p>
    {:else if error}<p class="notice" role="alert">{error}</p>
    {:else if !directories.length && !names.length && !snippets.length}<p
            class="muted"
        >
            No matching files.
        </p>{/if}
</div>
