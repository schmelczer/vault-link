<script lang="ts" module>
    function focus(node: HTMLInputElement) {
        node.focus();
    }
</script>

<script lang="ts">
    import {
        compatible,
        display,
        type Column,
        type Value
    } from "./frontmatter";
    import { message } from "./forms.svelte";
    import Plus from "@lucide/svelte/icons/plus";
    import X from "@lucide/svelte/icons/x";

    let {
        column,
        value,
        save,
        label = column.name
    }: {
        column: Column;
        value: Value;
        save: (next: Value) => void | Promise<void>;
        label?: string;
    } = $props();

    let adding = $state(false);
    let draft = $state("");
    let editing = $state<string>();
    let problem = $state("");
    let reset = $state(0);

    async function commit(next: Value) {
        problem = "";

        try {
            await save(next);
        } catch (error) {
            problem = message(error);
            reset++;
        }
    }

    function finish(input: HTMLInputElement) {
        if (
            input.value === (editing ?? display(value)) ||
            !input.validity.valid
        ) {
            return;
        }

        if (editing !== undefined && editing !== display(value)) {
            problem =
                "Changed elsewhere. Your entry was “" + input.value + "”.";
            reset++;

            return;
        }

        void commit(
            !input.value
                ? null
                : column.type === "number"
                  ? input.valueAsNumber
                  : input.value
        );
    }

    let selected = $derived(Array.isArray(value) ? value : []);
    let choices = $derived([...new Set([...column.options, ...selected])]);
    let valid = $derived(
        compatible(column.type, value) &&
            (column.type !== "select" ||
                !value ||
                column.options.includes(String(value)))
    );

    function accept() {
        const values = draft
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        if (values.length) {
            void commit([...new Set([...selected, ...values])]);
        }

        adding = false;
        draft = "";
    }

    function keys(e: KeyboardEvent & { currentTarget: HTMLInputElement }) {
        if (e.isComposing) {
            return;
        }

        if (e.key === "Escape") {
            e.currentTarget.value = display(value);
        }

        if (e.key === "Enter" || e.key === "Escape") {
            e.preventDefault();
            e.currentTarget.blur();
        }
    }
</script>

<div class="property-value" class:invalid={!valid}>
    {#key reset}
        {#if column.type === "select" && compatible("select", value)}
            <select
                aria-label={label}
                value={value ?? ""}
                onchange={(e) => commit(e.currentTarget.value || null)}
            >
                <option value="">Empty</option>
                {#if !valid}<option {value}>{value} · Check value</option>{/if}
                {#each column.options as option, index (index)}<option>
                        {option}
                    </option>{/each}
            </select>
        {:else if !valid}
            <span title="Edit this value in the note">
                Check value · {display(value)}
            </span>
        {:else if column.type === "checkbox"}
            <input
                type="checkbox"
                aria-label={label}
                checked={value === true}
                onchange={(e) => commit(e.currentTarget.checked)}
            />
        {:else if column.type === "multi"}
            {#each selected as item, index (index)}
                <button
                    class="chip"
                    aria-label={"Remove " + item + " from " + label}
                    onclick={() => commit(selected.filter((v) => v !== item))}
                >
                    {item}<X size={12} />
                </button>
            {/each}
            {#if adding}
                <input
                    class="add-value"
                    aria-label={"Add to " + label}
                    placeholder="Add values…"
                    bind:value={draft}
                    {@attach focus}
                    onblur={accept}
                    onkeydown={(e) => {
                        if (e.key === "Escape") {
                            draft = "";
                        }
                        if (
                            !e.isComposing &&
                            ["Escape", "Enter"].includes(e.key)
                        ) {
                            e.preventDefault();
                            e.currentTarget.blur();
                        }
                    }}
                />
                {#each choices as item, index (index)}
                    {#if !selected.includes(item)}
                        <button
                            class="choice"
                            onpointerdown={(e) => e.preventDefault()}
                            onclick={() => {
                                draft = item;
                                accept();
                            }}
                        >
                            {item}
                        </button>
                    {/if}
                {/each}
            {:else}
                <button
                    class="add"
                    aria-label={"Add to " + label}
                    onclick={() => (adding = true)}
                >
                    <Plus size={14} />{selected.length ? "" : "Add"}
                </button>
            {/if}
        {:else}
            <input
                aria-label={label}
                placeholder="Empty"
                type={column.type}
                step={column.type === "number" ? "any" : undefined}
                value={editing ?? display(value)}
                onkeydown={keys}
                onfocus={() => {
                    if (column.type !== "date") {
                        editing = display(value);
                    }
                    problem = "";
                }}
                onchange={(e) => finish(e.currentTarget)}
                onblur={() => (editing = undefined)}
            />
        {/if}
    {/key}
    {#if problem}<span role="alert">{problem}</span>{/if}
</div>

<style>
    .property-value {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        min-width: 0;
        min-height: 36px;
        gap: 4px;
        padding: 2px 5px;
        border-radius: 5px;
    }

    .property-value:hover {
        background: var(--hover);
    }
    .property-value:focus-within {
        box-shadow: inset 0 0 0 1.5px var(--coral);
        background: var(--field);
    }
    .invalid,
    [role="alert"] {
        color: var(--coral);
        overflow-wrap: anywhere;
    }

    input,
    select {
        background-color: transparent;
        color: inherit;
        width: 100%;
        max-width: none;
        padding: 5px 4px;
        border: none;
        outline: none;
    }

    select {
        padding-right: 28px;
    }
    option {
        background: var(--paper);
    }

    input[type="checkbox"] {
        width: 17px;
        height: 17px;
        accent-color: var(--coral);
        cursor: pointer;
    }

    button {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 4px 6px;
        border-radius: 5px;
        font-size: 12px;
        overflow-wrap: anywhere;
    }

    .chip,
    .choice:hover {
        color: var(--coral);
        background: var(--light-coral);
    }
    .add,
    .choice {
        color: var(--dim);
    }
    .add:hover {
        color: var(--coral);
    }

    @media (max-width: 760px) {
        input,
        select {
            font-size: 16px;
        }
    }
</style>
