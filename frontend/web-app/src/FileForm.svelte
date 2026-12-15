<script lang="ts">
    import { normalizePath } from "sync-client";
    import type { Submission } from "./forms.svelte";
    import { onMount, untrack } from "svelte";
    import { inFolder, isNote, withoutExtension } from "./files";
    let {
        kind,
        initial,
        folder,
        save,
        close,
        form
    }: {
        kind: "new" | "delete";
        initial: string;
        folder: string;
        save: (path: string) => Promise<void>;
        close: () => void;
        form: Submission;
    } = $props();
    let path = $state(untrack(() => initial));
    let field = $state<HTMLInputElement>();
    onMount(() => {
        field?.focus();
        field?.select();
    });
    function submit() {
        return form.run(async () => {
            let name = normalizePath(path.trim());
            if (!name) {
                throw new Error("Enter a filename.");
            }
            if (kind === "new" && !isNote(name)) {
                name += ".md";
            }
            await save(kind === "new" ? inFolder(folder, name) : name);
            close();
        });
    }
</script>

<form
    onsubmit={(e) => {
        e.preventDefault();
        void submit();
    }}
>
    {#if kind === "delete"}<p>
            Delete <strong>{withoutExtension(initial)}</strong> from this workspace? This deletion will sync to your connected
            vault.
        </p>
    {:else}<label
            >Note name<input
                required
                bind:this={field}
                bind:value={path}
                autocomplete="off"
            /></label
        >
        <p class="hint">
            {folder ? "Create in " + folder : "Use a slash to organize files in folders."}
        </p>{/if}
    {#if form.error}<p class="notice" role="alert">{form.error}</p>{/if}
    <div class="actions">
        <div class="flex-space"></div>
        <button type="button" class="secondary" disabled={form.busy} onclick={close}>Cancel</button
        ><button class="primary" disabled={form.busy}
            >{kind === "new" ? "Create note" : "Delete file"}</button
        >
    </div>
</form>
