<script module lang="ts">
    const date = new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric"
    }).format;
    const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" })
        .format;
    const timestamp = new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "medium"
    }).format;
</script>

<script lang="ts">
    import type { Entry } from "./storage";
    import type { Workspace } from "./workspace.svelte";

    let {
        workspace,
        file
    }: {
        workspace: Workspace;
        file: Entry;
    } = $props();

    let editor = $derived.by(() => {
        // Sync can change attribution without changing the local file.
        void workspace.sync.attempt;

        return workspace.sync.client?.getSyncedDocument(file.path, file.id)
            ?.userId;
    });
</script>

<small class="row-date modification" id={"modified-" + file.id}>
    <time
        datetime={new Date(file.modified).toISOString()}
        title={timestamp(file.modified)}
    >
        <span>{date(file.modified)}</span>
        <span>{time(file.modified)}</span>
    </time>
    {#if editor}
        <span class="ellip" title={"Last edited by " + editor}>
            <span class="editor-label">Last edited</span> by {editor}
        </span>
    {/if}
</small>

<style>
    .modification {
        display: grid;
        gap: 4px;
        max-width: 42%;
        text-align: right;
    }

    .modification time {
        display: flex;
        justify-content: flex-end;
        flex-wrap: wrap;
        column-gap: 6px;
        white-space: nowrap;
    }

    @media (max-width: 530px) {
        .editor-label {
            display: none;
        }
    }
</style>
