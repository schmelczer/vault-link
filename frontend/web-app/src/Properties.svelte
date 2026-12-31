<script lang="ts">
    import {
        compatible,
        emptyValue,
        types,
        type Column,
        type Property,
        type Properties
    } from "./frontmatter";
    import PropertyInput from "./PropertyInput.svelte";
    import ColumnForm from "./ColumnForm.svelte";
    import Pencil from "@lucide/svelte/icons/pencil";
    import Plus from "@lucide/svelte/icons/plus";
    import X from "@lucide/svelte/icons/x";

    let {
        data,
        save,
        source,
        showProperties,
        report
    }: {
        data: Properties;
        save: (name: string, field?: Property) => void;
        source: boolean;
        showProperties: () => void;
        report: (e: unknown) => void;
    } = $props();

    let editing = $state<string>();
    let removing = $state<string>();
    let original = $derived(data.fields.find((f) => f.name === editing));

    function configure(column: Column) {
        if (!original && data.fields.some((f) => f.name === column.name)) {
            throw new Error("This property already exists.");
        }

        const value = original?.value ?? emptyValue(column.type);
        if (!compatible(column.type, value)) {
            throw new Error("Clear this value before changing its type.");
        }

        save(original?.name ?? column.name, { ...column, value });
    }

    function update(name: string, field?: Property) {
        try {
            save(name, field);
            removing = undefined;
        } catch (e) {
            report(e);
        }
    }
</script>

<section class="properties" aria-label="Properties">
    {#if !source}
        {#each data.fields as field (field.name)}
            <div class="property">
                <button
                    class="name"
                    title={types[field.type]}
                    aria-label={"Configure " + field.name}
                    onclick={() => {
                        editing = field.name;
                        removing = undefined;
                    }}
                >
                    <span class="ellip">{field.name}</span><Pencil size={12} />
                </button>
                {#if removing === field.name}
                    <div>
                        <button
                            class="secondary"
                            onclick={() => (removing = undefined)}
                        >
                            Cancel
                        </button>
                        <button
                            class="secondary"
                            onclick={() => update(field.name)}
                        >
                            Remove property
                        </button>
                    </div>
                {:else}
                    <PropertyInput
                        column={field}
                        value={field.value}
                        save={(value) =>
                            update(field.name, { ...field, value })}
                    />
                {/if}
                <button
                    class="icon"
                    aria-label={"Remove " + field.name}
                    onclick={() => (removing = field.name)}
                >
                    <X size={14} />
                </button>
            </div>
        {/each}
        {#if data.unsupported.length}
            <p class="hint">
                Use an external editor to change {data.unsupported.join(", ")}.
            </p>
        {/if}
        {#if editing !== undefined}
            {#key editing}<ColumnForm
                    column={original}
                    save={configure}
                    close={() => (editing = undefined)}
                />{/key}
        {/if}
    {:else if data.error}
        <p class="notice" role="alert">{data.error}</p>
    {/if}
    <div class="tools">
        {#if source}
            <button
                onclick={() => {
                    editing = undefined;
                    showProperties();
                }}
            >
                Show properties
            </button>
        {:else if editing === undefined}
            <button onclick={() => (editing = "")}>
                <Plus size={14} />Add property
            </button>
        {/if}
    </div>
</section>

<style>
    .properties {
        margin: -5px 0 12px;
        font-size: 14px;
    }
    .property {
        display: grid;
        grid-template-columns: minmax(85px, 26%) minmax(0, 1fr) 34px;
        align-items: center;
        gap: 6px;
    }

    .name,
    .tools button {
        display: flex;
        align-items: center;
        gap: 7px;
        padding: 7px 5px;
        color: var(--dim);
        border-radius: 5px;
    }
    .name {
        text-align: left;
        font-weight: 550;
    }
    .name:hover,
    .tools button:hover {
        background: var(--hover);
        color: var(--ink);
    }

    .tools {
        display: flex;
        font-size: 12px;
    }

    @media (hover: hover) {
        .name :global(svg),
        .property .icon {
            opacity: 0;
        }
        .property:hover :global(svg),
        .property:hover .icon,
        .property:focus-within .icon,
        .name:focus :global(svg) {
            opacity: 1;
        }
    }
</style>
