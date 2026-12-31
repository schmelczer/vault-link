<script lang="ts">
    import Settings2 from "@lucide/svelte/icons/settings-2";
    import ChevronRight from "@lucide/svelte/icons/chevron-right";
    import House from "@lucide/svelte/icons/house";
    import PanelLeft from "@lucide/svelte/icons/panel-left";
    import FileTitle from "./FileTitle.svelte";
    import type { Workspace } from "./workspace.svelte";
    import type { FileDrag } from "./file-drag";
    import { basename, folderChain } from "./files";

    let {
        workspace,
        drag,
        report,
        openModal,
        toggleNavigation
    }: {
        workspace: Workspace;
        drag: FileDrag;
        report: (error: unknown) => void;
        openModal: (name: "activity" | "settings") => Promise<void>;
        toggleNavigation: () => void;
    } = $props();

    let {
        folder,
        current,
        currentFile,
        selectedPath,
        ready,
        sync,
        openFolder
    } = $derived(workspace);
    let trail = $state<HTMLElement>();

    $effect(() => {
        if (selectedPath && trail) {
            trail.scrollLeft = trail.scrollWidth;
        }
    });
</script>

<header class="topbar">
    <button
        class="icon nav-toggle"
        aria-label="Toggle navigation"
        onclick={toggleNavigation}
    >
        <PanelLeft size={18} />
    </button>
    {#if folder && !current}
        <button
            class="icon"
            aria-label="Workspace root"
            title="Workspace root"
            {...drag.folder("")}
            onclick={() => openFolder("")}
        >
            <House size={17} />
        </button>
    {/if}
    {#if selectedPath}
        <nav class="breadcrumbs" bind:this={trail} aria-label="Folder path">
            {#snippet folderLink(path: string)}
                <button {...drag.folder(path)} onclick={() => openFolder(path)}>
                    {basename(path)}
                </button>
            {/snippet}

            {#key current?.id}
                <!-- Renaming an ancestor changes every path below it. Keep each editor at its depth. -->
                {#each folderChain(folder) as path, index (index)}
                    {#if index > 0}<ChevronRight size={13} />{/if}
                    {#if current && currentFile}
                        <FileTitle
                            path={currentFile.path}
                            session={current}
                            breadcrumb
                            folder={path}
                            {report}
                        >
                            {@render folderLink(path)}
                        </FileTitle>
                    {:else if path === folder && !current}
                        <h1 aria-current="page" {...drag.folder(path)}>
                            {basename(path)}
                        </h1>
                    {:else}
                        {@render folderLink(path)}
                    {/if}
                {/each}
                {#if current && currentFile}
                    {#if folder}<ChevronRight size={13} />{/if}
                    <FileTitle
                        path={currentFile.path}
                        session={current}
                        breadcrumb
                        {report}
                    />
                {/if}
            {/key}
        </nav>
    {/if}

    <div class="flex-space"></div>
    <button
        class="sync-pill"
        title="Sync activity"
        disabled={!ready}
        onclick={() => openModal("activity")}
    >
        <i
            class:warn={sync.attempt === "failed" ||
                !sync.online ||
                !!current?.problem}
        ></i>{sync.label}
    </button>
    <button
        class="icon"
        disabled={!ready}
        title="Workspace settings"
        aria-label="Workspace settings"
        onclick={() => openModal("settings")}
    >
        <Settings2 size={17} />
    </button>
</header>
