<script lang="ts">
    import X from "@lucide/svelte/icons/x";
    import Plus from "@lucide/svelte/icons/plus";
    import { operators, type TableView } from "./base";
    import type { Column } from "./frontmatter";

    let {
        view = $bindable(),
        catalogue
    }: {
        view: TableView;
        catalogue: Column[];
    } = $props();

    let filterKeys = $derived(["", ...catalogue.map((column) => column.name)]);
</script>

{#each view.filters as filter, i (filter)}
    <div class="constraint">
        <span>{i ? "And" : "Where"}</span>
        <select aria-label="Filter column" bind:value={filter.key}>
            {#each filterKeys as key (key)}<option value={key}>
                    {key || "Name"}
                </option>{/each}
        </select>
        <select aria-label="Comparison" bind:value={filter.op}>
            {#each Object.entries(operators) as [key, label] (key)}<option
                    value={key}
                >
                    {label}
                </option>{/each}
        </select>
        {#if filter.op !== "empty"}
            <input
                class="field"
                aria-label="Filter value"
                placeholder="Value"
                bind:value={filter.value}
            />
        {/if}
        <button
            class="icon"
            aria-label="Remove filter"
            onclick={() =>
                (view.filters = view.filters.filter((_, j) => i !== j))}
        >
            <X size={15} />
        </button>
    </div>
{/each}
<button
    class="secondary"
    onclick={() =>
        view.filters.push({
            key: "",
            op: "contains",
            value: ""
        })}
>
    <Plus size={15} />Add filter
</button>

<style>
    .constraint {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        margin-bottom: 8px;
        font-size: 13px;
    }
</style>
