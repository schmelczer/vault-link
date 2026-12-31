<script lang="ts">
    import { untrack } from "svelte";
    import {
        runScopeHandlers,
        type EditorView,
        type ViewUpdate
    } from "@codemirror/view";
    import {
        closeSearchPanel,
        findNext,
        findPrevious,
        getSearchQuery,
        replaceAll,
        replaceNext,
        SearchQuery,
        selectMatches,
        setSearchQuery
    } from "@codemirror/search";
    import ChevronDown from "@lucide/svelte/icons/chevron-down";
    import ChevronUp from "@lucide/svelte/icons/chevron-up";
    import ChevronRight from "@lucide/svelte/icons/chevron-right";
    import CaseSensitive from "@lucide/svelte/icons/case-sensitive";
    import WholeWord from "@lucide/svelte/icons/whole-word";
    import Regex from "@lucide/svelte/icons/regex";
    import X from "@lucide/svelte/icons/x";

    let { view }: { view: EditorView } = $props();

    let query = $state.raw(untrack(() => getSearchQuery(view.state)));
    let doc = $state.raw(untrack(() => view.state.doc));
    let selection = $state.raw(untrack(() => view.state.selection.main));
    let replacing = $state(false);

    const options = [
        ["caseSensitive", "Match case", CaseSensitive],
        ["wholeWord", "Whole word", WholeWord],
        ["regexp", "Regular expression", Regex]
    ] as const;

    export function update({ state }: ViewUpdate) {
        query = getSearchQuery(state);
        selection = state.selection.main;
        doc = state.doc;
    }

    export function keydown(event: KeyboardEvent) {
        if (event.isComposing) {
            return;
        }

        if (runScopeHandlers(view, event, "search-panel")) {
            event.preventDefault();
        } else if (
            event.key === "Enter" &&
            event.target instanceof HTMLInputElement
        ) {
            event.preventDefault();

            if (query.valid) {
                (event.target.name === "replace"
                    ? replaceNext
                    : event.shiftKey
                      ? findPrevious
                      : findNext)(view);
            }
        }
    }

    function commit(change: Partial<SearchQuery>) {
        const { test, ...options } = { ...query, ...change };
        const next = new SearchQuery({ ...options, ...(test && { test }) });

        view.dispatch({ effects: setSearchQuery.of(next) });
    }

    // Bound counting in long notes. Navigation still searches the entire document.
    let matches = $derived.by(() => {
        const result = [];

        if (query.valid) {
            const cursor = query.getCursor(doc);

            for (
                let match = cursor.next();
                !match.done && result.length <= 1000;
                match = cursor.next()
            ) {
                result.push(match.value);
            }
        }

        return result;
    });

    let active = $derived(
        matches.findIndex(
            (m) => m.from === selection.from && m.to === selection.to
        )
    );
    let count = $derived(
        !query.search
            ? ""
            : !query.valid
              ? "Invalid pattern"
              : !matches.length
                ? "No results"
                : (active < 0 ? "" : active + 1 + " of ") +
                  (matches.length > 1000 ? "1,000+" : matches.length)
    );
</script>

<div class="find" role="search" aria-label="Find in note">
    <div class="line">
        <button
            class="icon"
            title="Toggle replace"
            aria-label="Toggle replace"
            aria-expanded={replacing}
            onclick={() => (replacing = !replacing)}
        >
            {#if replacing}<ChevronDown size={16} />{:else}<ChevronRight
                    size={16}
                />{/if}
        </button>
        <div class="field">
            <input
                name="search"
                placeholder="Find"
                aria-label="Find"
                spellcheck="false"
                value={query.search}
                aria-invalid={!!query.search && !query.valid}
                oninput={(e) => commit({ search: e.currentTarget.value })}
            />
            <span class="count" role="status">{count}</span>
        </div>
        <div class="options">
            {#each options as [key, label, Icon] (key)}
                <button
                    class="icon"
                    title={label}
                    aria-label={label}
                    aria-pressed={query[key]}
                    onclick={() => commit({ [key]: !query[key] })}
                >
                    <Icon size={17} />
                </button>
            {/each}
            <button
                class="all"
                disabled={!matches.length || matches.length > 1000}
                onclick={() => {
                    selectMatches(view);
                    view.focus();
                }}
            >
                Select all
            </button>
        </div>
        <button
            class="icon"
            title="Previous match"
            aria-label="Previous match"
            disabled={!matches.length}
            onclick={() => findPrevious(view)}
        >
            <ChevronUp size={17} />
        </button>
        <button
            class="icon"
            title="Next match"
            aria-label="Next match"
            disabled={!matches.length}
            onclick={() => findNext(view)}
        >
            <ChevronDown size={17} />
        </button>
        <button
            class="icon"
            title="Close find"
            aria-label="Close find"
            onclick={() => closeSearchPanel(view)}
        >
            <X size={16} />
        </button>
    </div>
    {#if replacing}
        <div class="line replace">
            <div class="field">
                <input
                    name="replace"
                    placeholder="Replace"
                    aria-label="Replace"
                    value={query.replace}
                    oninput={(e) => commit({ replace: e.currentTarget.value })}
                />
            </div>
            <button
                class="secondary"
                disabled={!matches.length}
                onclick={() => replaceNext(view)}
            >
                Replace
            </button>
            <button
                class="secondary"
                disabled={!matches.length}
                onclick={() => replaceAll(view)}
            >
                Replace all
            </button>
        </div>
    {/if}
</div>

<style>
    .find {
        container-type: inline-size;
        background: var(--paper);
        padding: 9px 0;
        border-bottom: 1px solid var(--line);
        font:
            12px/1.4 "DM Sans",
            sans-serif;
        cursor: default;
    }

    .line,
    .options,
    .field {
        display: flex;
        align-items: center;
        gap: 3px;
    }

    .line {
        flex-wrap: wrap;
    }

    .field {
        flex: 1;
        min-width: 0;
        padding: 0 9px;
        background: var(--field);
        border-radius: 6px;
        border: 1px solid var(--line);
        margin-right: 4px;
    }

    .field:focus-within {
        border-color: var(--coral);
        box-shadow: 0 0 0 2px var(--light-coral);
    }

    input {
        flex: 1;
        min-width: 0;
        height: 32px;
        padding: 0;
        border: none;
        outline: none;
        background: transparent;
        color: var(--ink);
        font-size: 13px;
    }

    .count {
        color: var(--dim);
        font-size: 11px;
        font-variant-numeric: tabular-nums;
    }

    button:disabled {
        opacity: 0.38;
        cursor: default;
    }

    .icon[aria-pressed="true"] {
        color: var(--coral);
        background: var(--light-coral);
    }

    .all {
        color: var(--coral);
        font-weight: 600;
        padding: 8px;
    }

    .replace {
        margin: 7px 0 0 35px;
        gap: 6px;
    }

    .secondary {
        font-size: 12px;
        padding: 7px 10px;
        min-height: 32px;
    }

    @container (max-width: 570px) {
        .options {
            order: 1;
            width: 100%;
            margin-left: 35px;
        }

        input {
            font-size: 16px;
        }

        .replace {
            margin-left: 0;
        }

        .secondary {
            padding: 7px 6px;
        }
    }
</style>
