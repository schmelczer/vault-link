<script lang="ts">
    import Plus from "@lucide/svelte/icons/plus";
    import Pencil from "@lucide/svelte/icons/pencil";
    import ArrowUp from "@lucide/svelte/icons/arrow-up";
    import ArrowDown from "@lucide/svelte/icons/arrow-down";
    import { types, type Column } from "./frontmatter";
    import type { TableView } from "./base";

    let {
        view = $bindable(),
        catalogue,
        visible,
        edit
    }: {
        view: TableView;
        catalogue: Column[];
        visible: Column[];
        edit: (column?: Column) => void;
    } = $props();

    function toggle(key: string) {
        const order = visible.map((c) => c.name);
        view.order = order.includes(key)
            ? order.filter((name) => name !== key)
            : [...order, key];
    }

    function move(key: string, delta: number) {
        const order = visible.map((c) => c.name);
        const i = order.indexOf(key);
        const other = order[i + delta];
        if (i < 0 || other === undefined) {
            return;
        }

        order[i] = other;
        order[i + delta] = key;
        view.order = order;
    }
</script>

{#each [...visible, ...catalogue.filter((c) => !visible.includes(c))] as col (col.name)}
    {@const i = visible.indexOf(col)}
    <div class="column">
        <label>
            <input
                type="checkbox"
                checked={i >= 0}
                onchange={() => toggle(col.name)}
            />{col.name}
        </label>
        <span class="muted">{types[col.type]}</span>
        <button
            class="icon"
            aria-label={"Configure " + col.name}
            onclick={() => edit(col)}
        >
            <Pencil size={14} />
        </button>
        {#if i >= 0}
            <button
                class="icon"
                disabled={!i}
                aria-label={"Move " + col.name + " left"}
                onclick={() => move(col.name, -1)}
            >
                <ArrowUp size={14} />
            </button>
            <button
                class="icon"
                disabled={i === visible.length - 1}
                aria-label={"Move " + col.name + " right"}
                onclick={() => move(col.name, 1)}
            >
                <ArrowDown size={14} />
            </button>
        {/if}
    </div>
{/each}
<button class="secondary" onclick={() => edit()}>
    <Plus size={15} />Add column
</button>

<style>
    .column {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        max-width: 470px;
        margin-bottom: 7px;
    }
    label {
        display: flex;
        align-items: center;
        gap: 8px;
        flex: 1;
        overflow-wrap: anywhere;
    }
    label input {
        accent-color: var(--coral);
    }
</style>
