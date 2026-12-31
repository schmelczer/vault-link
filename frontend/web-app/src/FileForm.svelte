<script lang="ts">
    import { normalizePath } from "sync-client/host";
    import type { Submission } from "./forms.svelte";
    import { onMount, untrack } from "svelte";
    import { inFolder, isNote, withoutExtension, pathForTitle } from "./files";

    let {
        kind,
        initial,
        folder,
        save,
        close,
        form
    }: {
        kind: "new" | "delete" | "rename";
        initial: string;
        folder: string;
        save: (path: string) => Promise<void>;
        close: () => void;
        form: Submission;
    } = $props();

    let path = $state(
        untrack(() => (kind === "rename" ? withoutExtension(initial) : initial))
    );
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

            await save(
                kind === "new"
                    ? inFolder(folder, name)
                    : kind === "rename"
                      ? pathForTitle(initial, name)
                      : name
            );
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
            Delete <strong>{withoutExtension(initial)}</strong> from this workspace?
            This deletion will sync to your connected vault.
        </p>
    {:else}<label>
            {kind === "rename" ? "File path" : "Note name"}<input
                required
                bind:this={field}
                bind:value={path}
                autocomplete="off"
            />
        </label>
        <p class="hint">
            {kind === "rename"
                ? "The file extension stays the same."
                : folder
                  ? "Create in " + folder
                  : "Use a slash to organize files in folders."}
        </p>{/if}
    {#if form.error}<p class="notice" role="alert">{form.error}</p>{/if}
    <div class="actions">
        <div class="flex-space"></div>
        <button
            type="button"
            class="secondary"
            disabled={form.busy}
            onclick={close}
        >
            Cancel
        </button><button class="primary" disabled={form.busy}>
            {kind === "new"
                ? "Create note"
                : kind === "rename"
                  ? "Save"
                  : "Delete file"}
        </button>
    </div>
</form>
