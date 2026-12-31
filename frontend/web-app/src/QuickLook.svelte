<script lang="ts">
    import { tick } from "svelte";
    import ChevronLeft from "@lucide/svelte/icons/chevron-left";
    import ChevronRight from "@lucide/svelte/icons/chevron-right";
    import X from "@lucide/svelte/icons/x";
    import Expand from "@lucide/svelte/icons/expand";
    import { basename, downloadFile, isMarkdown } from "./files";
    import type { Entry, VaultSnapshot } from "./storage";
    import type { Workspace } from "./workspace.svelte";
    import { message } from "./forms.svelte";

    let { workspace }: { workspace: Workspace } = $props();
    let { db, current, openFile } = $derived(workspace);

    let dialog: HTMLDialogElement;
    let items = $state.raw<Entry[]>([]);
    let index = $state(0);
    let file = $derived(items.at(index));

    let data = $state.raw<VaultSnapshot>();
    let error = $state("");
    let url = $state("");
    let full = $state(false);
    let type = $derived(data?.blob.type ?? "");

    export function show(id: string, list: Entry[]) {
        full = false;
        index = list.findIndex((item) => item.id === id);
        items = list;

        if (index >= 0) {
            void tick().then(() => dialog.showModal());
        }
    }

    function note(parent: HTMLElement, snapshot: VaultSnapshot) {
        let active = true;
        let editor: { destroy: () => void } | undefined;

        void import("./editor")
            .then(({ previewNote }) => {
                if (active) {
                    editor = previewNote(
                        parent,
                        snapshot.text ?? "",
                        snapshot.entry,
                        workspace,
                        (id) => {
                            dialog.close();
                            openFile(id);
                        }
                    );
                }
            })
            .catch((e) => {
                if (active) {
                    error = message(e);
                }
            });

        return () => {
            active = false;
            editor?.destroy();
        };
    }

    function step(delta: number) {
        if (items.length) {
            index = (index + delta + items.length) % items.length;
        }
    }

    function key(event: KeyboardEvent) {
        if (!dialog.open || event.defaultPrevented) {
            return;
        }

        if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
            step(-1);
        } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
            step(1);
        } else if (event.key === " ") {
            dialog.close();
        } else {
            return;
        }

        event.preventDefault();
    }

    $effect(() => {
        const item = file;
        data = undefined;
        error = "";

        if (!item) {
            return;
        }

        let active = true;
        const draft =
            current?.id === item.id && current.dirty ? current.text : undefined;

        void db
            .snapshot(item.id)
            .then((value) => {
                if (!active) {
                    return;
                }
                if (!value) {
                    throw new Error("This file is no longer available.");
                }

                data = draft === undefined ? value : { ...value, text: draft };
            })
            .catch((e) => {
                if (active) {
                    error = message(e);
                }
            });

        return () => {
            active = false;
        };
    });

    $effect(() => {
        if (!data || data.text !== undefined) {
            return;
        }

        const src = URL.createObjectURL(data.blob);
        url = src;

        return () => {
            URL.revokeObjectURL(src);
            url = "";
        };
    });
</script>

<svelte:window onkeydown={key} />
<dialog
    bind:this={dialog}
    aria-label="Quick Look"
    class:full
    onclose={() => {
        items = [];
        index = 0;
    }}
>
    {#if file}
        <header>
            <button
                class="icon"
                aria-label="Previous file"
                disabled={items.length < 2}
                onclick={() => step(-1)}
            >
                <ChevronLeft size={18} />
            </button>
            <span class="muted">{index + 1} / {items.length}</span>
            <button
                class="icon"
                aria-label="Next file"
                disabled={items.length < 2}
                onclick={() => step(1)}
            >
                <ChevronRight size={18} />
            </button>
            <strong class="ellip" title={file.path}>
                {basename(file.path)}
            </strong>
            <button
                class="icon"
                aria-label="Toggle full screen"
                onclick={() => (full = !full)}
            >
                <Expand size={16} />
            </button>
            <button
                class="text-btn"
                onclick={() => {
                    if (file) {
                        openFile(file.id);
                    }
                    dialog.close();
                }}
            >
                Open
            </button>
            <button
                class="icon"
                aria-label="Close preview"
                onclick={() => dialog.close()}
            >
                <X size={18} />
            </button>
        </header>
        {#key file.id}
            <div class="stage">
                {#if error}<p role="alert">{error}</p>
                {:else if !data}<p>Loading…</p>
                {:else if data.text !== undefined && isMarkdown(data.entry.path)}
                    {@const snapshot = data}
                    <div
                        class="note"
                        aria-label="Note preview"
                        role="document"
                        {@attach (parent) => note(parent, snapshot)}
                    ></div>
                {:else if data.text !== undefined}
                    <pre>{data.text}</pre>
                {:else if type.startsWith("image/")}
                    <img src={url} alt={basename(file.path)} />
                {:else if type === "application/pdf"}
                    <iframe src={url} title={basename(file.path)}></iframe>
                {:else}
                    <button
                        class="secondary"
                        onclick={() =>
                            data && downloadFile(data.entry.path, data.blob)}
                    >
                        Download file
                    </button>
                {/if}
            </div>
        {/key}
    {/if}
</dialog>

<style>
    dialog {
        padding: 0;
        width: min(1080px, 94vw);
        height: 85dvh;
        overflow: hidden;
    }
    dialog[open] {
        display: flex;
        flex-direction: column;
    }
    .full {
        width: 100vw;
        height: 100dvh;
        max-width: none;
        max-height: none;
        border-radius: 0;
    }

    header {
        display: flex;
        gap: 5px;
        align-items: center;
        padding: 9px;
        border-bottom: 1px solid var(--line);
    }
    strong {
        flex: 1;
        margin: 0 4px;
        font-size: 13px;
    }

    .stage {
        display: grid;
        flex: 1;
        min-height: 0;
        grid-template: minmax(0, 1fr) / minmax(0, 1fr);
        place-items: center;
        background: var(--panel);
    }
    iframe,
    img,
    pre {
        width: 100%;
        height: 100%;
        object-fit: contain;
        border: 0;
    }

    .note {
        overflow: auto;
        width: 100%;
        height: 100%;
        background: var(--paper);
        padding: 8px clamp(22px, 5vw, 56px);
    }
    .note :global(.cm-editor) {
        max-width: 780px;
        margin: auto;
    }
    .note :global(.md-table),
    .note :global(.md-image) {
        cursor: default;
    }

    pre {
        padding: clamp(16px, 5vw, 56px);
        background: var(--paper);
        font:
            var(--editor-size, 16px) / var(--editor-leading, 1.7) "DM Sans",
            sans-serif;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        overflow-y: auto;
    }

    @media (max-width: 540px) {
        .muted {
            display: none;
        }
        header {
            gap: 0;
        }
    }
</style>
