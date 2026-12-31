<script lang="ts">
    import FileText from "@lucide/svelte/icons/file-text";
    import ImageIcon from "@lucide/svelte/icons/image";
    import File from "@lucide/svelte/icons/file";
    import Table from "@lucide/svelte/icons/table-2";
    import { isBase, isNote, mimeFor } from "./files";
    import type { Workspace } from "./workspace.svelte";

    let {
        workspace,
        id,
        path,
        size = 16
    }: {
        workspace: Workspace;
        id: string;
        path: string;
        size?: number;
    } = $props();

    let mime = $derived(mimeFor(path));
    let visible = $state(false);
    let revision = $derived(visible && workspace.file(id)?.revision);
    let url = $state("");

    function observe(node: HTMLElement) {
        const observer = new IntersectionObserver(
            ([entry]) => {
                visible = entry?.isIntersecting ?? false;
            },
            { rootMargin: "100px" }
        );

        observer.observe(node);
        return () => observer.disconnect();
    }

    $effect(() => {
        const expected = revision;
        if (!expected || !mime.startsWith("image/")) {
            return;
        }

        let cancelled = false;
        let objectURL: string | undefined;

        void workspace.db
            .snapshot(id)
            .then((snapshot) => {
                if (!cancelled && snapshot?.entry.revision === expected) {
                    objectURL = URL.createObjectURL(snapshot.blob);
                    url = objectURL;
                }
            })
            .catch(() => {
                /* Keep the icon if a preview isn't available. */
            });

        return () => {
            cancelled = true;

            if (objectURL) {
                URL.revokeObjectURL(objectURL);
                url = "";
            }
        };
    });
</script>

{#if mime.startsWith("image/")}
    <span class="thumbnail" {@attach observe}>
        {#if url}
            <img
                src={url}
                alt=""
                draggable="false"
                decoding="async"
                onerror={() => (url = "")}
            />
        {:else}
            <ImageIcon {size} />
        {/if}
    </span>
{:else if isBase(path)}
    <Table {size} />
{:else if isNote(path)}
    <FileText {size} />
{:else}
    <File {size} />
{/if}

<style>
    .thumbnail {
        display: grid;
        place-items: center;
        width: 20px;
        height: 20px;
        flex: none;
        border-radius: 4px;
        overflow: hidden;
    }

    :global(.tile) .thumbnail {
        width: 34px;
        height: 34px;
        border-radius: 7px;
    }

    img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        min-height: 0;
        min-width: 0;
    }
</style>
