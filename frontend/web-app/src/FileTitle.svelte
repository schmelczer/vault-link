<script lang="ts">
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
    let error = $state("");
    let saving = $state(false);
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
        error = "";
        if (focused) {
            await tick();
            title?.focus();
        }
    }

    async function save() {
        if (source === undefined || saving) {
            return;
        }
        saving = true;
        try {
            const destination = pathForTitle(source, draft);
            if (destination !== source) {
                await rename(source, destination);
            }
            await finish();
        } catch (e) {
            if (field?.isConnected) {
                error = e instanceof Error ? e.message : String(e);
            } else {
                report(e);
            }
        } finally {
            saving = false;
        }
    }

    function keydown(event: KeyboardEvent) {
        if (event.isComposing || saving) {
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
            aria-invalid={!!error}
            aria-describedby={error ? "title-error" : undefined}
            readonly={saving}
            autocomplete="off"
            spellcheck="false"
            enterkeyhint="done"
            oninput={() => (error = "")}
            onkeydown={keydown}
            onblur={save}
        />
    {/if}
</h1>
{#if error}<p id="title-error" class="notice" role="alert">{error}</p>{/if}
