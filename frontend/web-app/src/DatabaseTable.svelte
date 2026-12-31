<script lang="ts">
    import ArrowUp from "@lucide/svelte/icons/arrow-up";
    import ArrowDown from "@lucide/svelte/icons/arrow-down";
    import FileText from "@lucide/svelte/icons/file-text";
    import Plus from "@lucide/svelte/icons/plus";
    import PropertyInput from "./PropertyInput.svelte";
    import { titleOf } from "./files";
    import { fieldValue, type Row, type TableView } from "./base";
    import type { Column, Value } from "./frontmatter";
    import type { Vault } from "./storage";
    import { editCell } from "./property-index";

    let {
        db,
        heading,
        view = $bindable(),
        visible,
        results,
        limit,
        peek,
        addColumn
    }: {
        db: Vault;
        heading: string;
        view: TableView;
        visible: Column[];
        results: Row[];
        limit: number;
        peek: (id: string) => void;
        addColumn: () => void;
    } = $props();

    function sort(key: string) {
        view.descending = view.sort === key && !view.descending;
        view.sort = key;
    }

    function setCell(row: Row, col: Column, value: Value) {
        const field = row.fields.find((f) => f.name === col.name);
        const specific = view.columns.some((c) => c.name === col.name);
        const column =
            !specific &&
            field &&
            field.type === col.type &&
            (col.type !== "select" || field.options.includes(String(value)))
                ? field
                : col;

        return editCell(db, row.entry, { ...column, value });
    }
</script>

{#snippet header(key: string)}
    <button
        class="sort"
        onclick={() => sort(key)}
        aria-label={"Sort by " + (key || "Name")}
    >
        <span class="ellip">{key || "Name"}</span>
        {#if view.sort === key}
            {#if view.descending}<ArrowDown size={14} />{:else}<ArrowUp
                    size={14}
                />{/if}
        {/if}
    </button>
{/snippet}

<div class="grid">
    <table aria-label={heading}>
        <thead>
            <tr>
                <th
                    aria-sort={view.sort
                        ? undefined
                        : view.descending
                          ? "descending"
                          : "ascending"}
                >
                    {@render header("")}
                </th>
                {#each visible as col (col.name)}
                    <th
                        class:compact={col.type === "number" ||
                            col.type === "checkbox"}
                        aria-sort={view.sort !== col.name
                            ? undefined
                            : view.descending
                              ? "descending"
                              : "ascending"}
                    >
                        {@render header(col.name)}
                    </th>
                {/each}
                <th>
                    <button
                        class="sort"
                        aria-label="New column"
                        title="New column"
                        onclick={addColumn}
                    >
                        <Plus size={16} />
                    </button>
                </th>
            </tr>
        </thead>
        <tbody>
            {#each results.slice(0, limit) as row (row.entry.id)}
                <tr>
                    <th scope="row">
                        <button
                            class="page"
                            title={row.entry.path}
                            onclick={() => peek(row.entry.id)}
                        >
                            <FileText size={16} /><span class="ellip">
                                {titleOf(row.entry.path)}
                            </span>
                        </button>
                        {#if row.error}<span class="warning" title={row.error}>
                                Check source
                            </span>{/if}
                    </th>
                    {#each visible as col (col.name)}
                        <td
                            class:compact={col.type === "number" ||
                                col.type === "checkbox"}
                        >
                            {#if row.error || row.unsupported.includes(col.name)}
                                <span class="muted">
                                    {row.error ? "Edit in note" : "Read-only"}
                                </span>
                            {:else}
                                <PropertyInput
                                    column={col}
                                    label={col.name +
                                        " · " +
                                        titleOf(row.entry.path)}
                                    value={fieldValue(row, col.name)}
                                    save={(value) => setCell(row, col, value)}
                                />
                            {/if}
                        </td>
                    {/each}
                    <td></td>
                </tr>
            {/each}
        </tbody>
    </table>
</div>

<style>
    .grid {
        border: 1px solid var(--line);
        border-radius: 9px;
        overflow: auto;
    }
    table {
        width: 100%;
        border-collapse: separate;
        border-spacing: 0;
        font-size: 14px;
        text-align: left;
    }
    th,
    td {
        border-right: 1px solid var(--line);
        padding: 4px 6px;
        min-width: 168px;
        max-width: 300px;
    }
    .compact {
        min-width: 108px;
        width: 115px;
    }
    th:first-child {
        min-width: 190px;
        position: sticky;
        left: 0;
        z-index: 1;
        background: var(--paper);
    }
    th:last-child,
    td:last-child {
        min-width: 42px;
        width: 42px;
        border: none;
    }
    thead th,
    thead th:first-child {
        background: var(--panel);
        padding: 0;
        color: var(--dim);
        font-size: 13px;
    }
    tbody :is(td, th) {
        border-top: 1px solid var(--line);
    }
    tbody tr:hover,
    tbody tr:hover th,
    .sort:hover {
        background: var(--hover);
    }

    .sort,
    .page {
        display: flex;
        align-items: center;
        text-align: left;
        gap: 8px;
        width: 100%;
        padding: 12px;
        font-weight: 600;
    }
    .page {
        padding: 10px 7px;
    }
    .page :global(svg) {
        color: var(--muted);
    }
    .page:hover,
    .warning {
        color: var(--coral);
    }

    @media (max-width: 760px) {
        th:first-child {
            position: static;
        }
    }
</style>
