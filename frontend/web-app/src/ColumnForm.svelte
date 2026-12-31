<script lang="ts">
    import { untrack } from "svelte";
    import { types, type Column, type Kind } from "./frontmatter";
    import { message } from "./forms.svelte";

    let {
        column,
        save,
        close,
        table = false
    }: {
        column: Column | undefined;
        save: (field: Column) => void;
        close: () => void;
        table?: boolean;
    } = $props();

    let name = $state(untrack(() => column?.name ?? ""));
    let type = $state<Kind>(untrack(() => column?.type ?? "text"));
    let choices = $state(untrack(() => column?.options.join(", ") ?? ""));
    let error = $state("");

    function submit(event: SubmitEvent) {
        event.preventDefault();

        try {
            const options = ["select", "multi"].includes(type)
                ? [
                      ...new Set(
                          choices
                              .split(",")
                              .map((s) => s.trim())
                              .filter(Boolean)
                      )
                  ]
                : [];

            if (!name.trim()) {
                throw new Error("Enter a property name.");
            }

            if (type === "select" && !options.length) {
                throw new Error("Enter at least one choice.");
            }

            save({ name: name.trim(), type, options });
            close();
        } catch (e) {
            error = message(e);
        }
    }
</script>

<form class="column-form" onsubmit={submit}>
    <input
        aria-label="Property name"
        placeholder="Property name"
        required
        bind:value={name}
        readonly={table && !!column}
    />
    <select aria-label="Property type" bind:value={type}>
        {#each Object.entries(types) as [key, label] (key)}<option value={key}>
                {label}
            </option>{/each}
    </select>
    {#if type === "select" || type === "multi"}
        <input
            aria-label="Choices"
            placeholder="Choices, separated by commas"
            bind:value={choices}
        />
    {/if}
    <button type="button" class="secondary" onclick={close}>Cancel</button>
    <button class="primary">
        {column ? "Apply" : table ? "Create column" : "Create property"}
    </button>
    {#if error}<p class="notice" role="alert">{error}</p>{/if}
</form>

<style>
    .column-form {
        display: flex;
        gap: 7px;
        flex-wrap: wrap;
        align-items: center;
        margin-block: 10px;
    }
    input {
        flex: 1 1 145px;
        min-width: 0;
        border: 1px solid var(--line);
        background: var(--field);
        color: var(--ink);
        border-radius: 6px;
        padding: 8px 10px;
    }
    p {
        width: 100%;
    }

    @media (max-width: 760px) {
        input,
        select {
            font-size: 16px;
        }
    }
</style>
