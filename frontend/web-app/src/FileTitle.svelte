<script lang="ts">
    import Pencil from "@lucide/svelte/icons/pencil";
    import { tick, type Snippet } from "svelte";
    import type { DocumentSession } from "./document-session.svelte";
    import { basename, pathForSegment, titleOf } from "./files";
    import { Submission } from "./forms.svelte";

    let {
        path,
        session,
        breadcrumb = false,
        folder,
        children,
        report
    }: {
        path: string;
        session: DocumentSession;
        breadcrumb?: boolean;
        folder?: string;
        children?: Snippet;
        report: (error: unknown) => void;
    } = $props();

    const name = $derived(folder ? basename(folder) : titleOf(path));
    let source = $state<string>();
    let draft = $state("");
    const form = new Submission();
    let field = $state<HTMLInputElement>();
    let title = $state<HTMLButtonElement>();

    async function edit() {
        // Defer the focus change until click so closing the previous input
        // cannot move this button out from under the pointer on mousedown.
        title?.focus({ preventScroll: true });

        if (session.pendingRename) {
            await session.pendingRename.catch(() => undefined);

            if (document.activeElement !== title) {
                return;
            }
        }

        source = path;
        draft = name;

        await tick();

        field?.focus();
        field?.select();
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
            const destination = pathForSegment(from, draft, folder);
            if (destination !== from) {
                await session.rename(from, destination);
            }

            await finish();
        });

        if (form.error && (breadcrumb || !field?.isConnected)) {
            report(form.error);

            if (document.activeElement !== field) {
                await finish();
            }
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

{#snippet editor()}
    {#if source !== undefined}
        <input
            bind:this={field}
            bind:value={draft}
            aria-label={folder ? "Folder name" : "File name"}
            aria-invalid={!!form.error}
            aria-describedby={form.error && !breadcrumb
                ? "title-error"
                : undefined}
            readonly={form.busy}
            autocomplete="off"
            spellcheck="false"
            enterkeyhint="done"
            oninput={() => (form.error = "")}
            onkeydown={keydown}
            onblur={save}
        />
    {:else}
        {@render children?.()}
        <button
            bind:this={title}
            class:edit-folder={!!folder}
            aria-label={folder ? "Edit " + name + " in file path" : undefined}
            title={folder
                ? "Change this folder for the open file"
                : "Edit file name"}
            onmousedown={(event) => event.preventDefault()}
            onclick={edit}
        >
            {#if folder}<Pencil size={12} />{:else}{name}{/if}
        </button>
    {/if}
{/snippet}

{#if folder}
    <span class="folder-crumb">{@render editor()}</span>
{:else if breadcrumb}
    <strong aria-current="page">{@render editor()}</strong>
{:else}
    <h1 class="doc-title">{@render editor()}</h1>
    {#if form.error}<p id="title-error" class="notice" role="alert">
            {form.error}
        </p>{/if}
{/if}
