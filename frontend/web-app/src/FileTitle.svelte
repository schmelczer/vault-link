<script lang="ts">
    import { Submission } from "./forms.svelte";
    import { tick } from "svelte";
    import { pathForTitle, titleOf, withoutExtension } from "./files";

    let {
        path,
        rename,
        report
    }: {
        path: string;
        rename: (from: string, to: string) => Promise<void>;
        report: (error: unknown) => void;
    } = $props();
    let source = $state<string>();
    let draft = $state("");
    const form = new Submission();
    let field = $state<HTMLInputElement>();
    let title = $state<HTMLButtonElement>();

    async function edit() {
        source = path;
        draft = withoutExtension(path);
        await tick();
        const start = draft.lastIndexOf("/") + 1;
        field?.focus();
        field?.setSelectionRange(start, draft.length);
    }

    async function finish() {
        const focused = field && document.activeElement === field;
        source = undefined;
        form.error = "";
        if (focused) {
            await tick();
            title?.focus();
        }
    }

    async function save() {
        const from = source;
        if (from === undefined) {
            return;
        }
        await form.run(async () => {
            const destination = pathForTitle(from, draft);
            if (destination !== from) {
                await rename(from, destination);
            }
            await finish();
        });
        if (form.error && !field?.isConnected) {
            report(form.error);
        }
    }

    function keydown(event: KeyboardEvent) {
        if (event.isComposing || form.busy) {
            return;
        }
        if (event.key === "Enter" || event.key === "Escape") {
            event.preventDefault();
            if (event.key === "Escape") {
                void finish();
            } else {
                void save();
            }
        }
    }
</script>

<h1 class="doc-title">
    {#if source === undefined}
        <button bind:this={title} title="Edit file title and path" onclick={edit}
            >{titleOf(path)}</button
        >
    {:else}
        <input
            bind:this={field}
            bind:value={draft}
            aria-label="File path"
            aria-invalid={!!form.error}
            aria-describedby={form.error ? "title-error" : undefined}
            readonly={form.busy}
            autocomplete="off"
            spellcheck="false"
            enterkeyhint="done"
            oninput={() => (form.error = "")}
            onkeydown={keydown}
            onblur={save}
        />
    {/if}
</h1>
{#if form.error}<p id="title-error" class="notice" role="alert">{form.error}</p>{/if}
