<script lang="ts">
    import { onMount, untrack } from "svelte";
    import { inFolder, isNote, withoutExtension } from "./files";
    let {
        kind,
        initial,
        folder,
        save,
        close,
        busy = $bindable(false)
    }: {
        kind: "new" | "delete";
        initial: string;
        folder: string;
        save: (path: string) => Promise<void>;
        close: () => void;
        busy?: boolean;
    } = $props();
    let path = $state(untrack(() => initial));
    let field = $state<HTMLInputElement>();
    let error = $state("");
    onMount(() => {
        field?.focus();
        field?.select();
    });
    async function submit() {
        if (busy) {
            return;
        }
        busy = true;
        try {
            let name = path.trim().normalize("NFC");
            if (!name) {
                throw new Error("Enter a filename.");
            }
            if (kind === "new" && !isNote(name)) {
                name += ".md";
            }
            await save(kind === "new" ? inFolder(folder, name) : name);
            close();
        } catch (e) {
            error = e instanceof Error ? e.message : String(e);
        } finally {
            busy = false;
        }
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
    {#if error}<p class="notice" role="alert">{error}</p>{/if}
    <div class="actions">
        <div class="flex-space"></div>
        <button type="button" class="secondary" disabled={busy} onclick={close}>Cancel</button
        ><button class="primary" disabled={busy}
            >{kind === "new" ? "Create note" : "Delete file"}</button
        >
    </div>
</form>
