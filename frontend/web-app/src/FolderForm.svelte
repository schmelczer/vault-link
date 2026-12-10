<script lang="ts">
    import { onMount, untrack } from "svelte";
    import { basename, folderOf, inFolder, titleOf } from "./files";

    let {
        kind,
        source,
        folders,
        fileCount,
        save,
        close,
        busy = $bindable(false)
    }: {
        kind: "new-folder" | "edit-folder" | "delete-folder" | "move-file";
        source: string;
        folders: string[];
        fileCount: number;
        save: (path: string) => Promise<void>;
        close: () => void;
        busy?: boolean;
    } = $props();
    let parent = $state(untrack(() => (kind === "new-folder" ? source : folderOf(source))));
    let name = $state(untrack(() => (kind === "new-folder" ? "" : basename(source))));
    let error = $state("");
    let field = $state<HTMLInputElement>();
    let choices = $derived(
        folders.filter(
            (p) => kind !== "edit-folder" || (p !== source && !p.startsWith(source + "/"))
        )
    );
    onMount(() => {
        field?.focus();
        field?.select();
    });

    async function submit(event: SubmitEvent) {
        event.preventDefault();
        if (busy) {
            return;
        }
        busy = true;
        try {
            if (kind === "delete-folder") {
                await save(source);
            } else {
                const leaf = kind === "move-file" ? name : name.trim().normalize("NFC");
                if (!leaf) {
                    throw new Error("Enter a folder name.");
                }
                await save(inFolder(parent, leaf));
            }
            close();
        } catch (e) {
            error = e instanceof Error ? e.message : String(e);
        } finally {
            busy = false;
        }
    }
</script>

<form onsubmit={submit}>
    {#if kind === "delete-folder"}
        <p>
            Delete <strong>{source}</strong> and all its contents?
            {#if fileCount}The deletion of {fileCount}
                {fileCount === 1 ? "file" : "files"} will sync to your connected vault.{/if}
        </p>
    {:else}
        {#if kind === "move-file"}
            <p>Move <strong>{titleOf(source)}</strong> to a folder.</p>
        {:else}
            <label
                >Folder name<input
                    required
                    bind:this={field}
                    bind:value={name}
                    autocomplete="off"
                /></label
            >
        {/if}
        <label
            >{kind === "move-file" ? "Destination folder" : "Parent folder"}
            <select bind:value={parent}>
                <option value="">Workspace root</option>
                {#each choices as path (path)}<option value={path}>{path}</option>{/each}
            </select>
        </label>
        {#if kind === "new-folder"}<p class="hint">
                Empty folders stay on this device. Files in them sync to your vault.
            </p>{/if}
    {/if}
    {#if error}<p class="notice" role="alert">{error}</p>{/if}
    <div class="actions">
        <div class="flex-space"></div>
        <button type="button" class="secondary" disabled={busy} onclick={close}>Cancel</button>
        <button class="primary" disabled={busy}>
            {kind === "new-folder"
                ? "Create folder"
                : kind === "delete-folder"
                  ? "Delete folder"
                  : kind === "move-file"
                    ? "Move file"
                    : "Save"}
        </button>
    </div>
</form>

<style>
    select {
        display: block;
        margin-top: 5px;
        width: 100%;
        max-width: none;
        font-size: 16px;
    }
    strong {
        overflow-wrap: anywhere;
    }
</style>
