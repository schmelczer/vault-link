<script lang="ts">
    import { onMount, onDestroy, tick, untrack } from "svelte";
    import type { EditorView } from "@codemirror/view";
    import { undo, redo } from "@codemirror/commands";
    import { openSearchPanel } from "@codemirror/search";
    import Bold from "@lucide/svelte/icons/bold";
    import Italic from "@lucide/svelte/icons/italic";
    import Heading2 from "@lucide/svelte/icons/heading-2";
    import List from "@lucide/svelte/icons/list";
    import ListTodo from "@lucide/svelte/icons/list-todo";
    import Undo2 from "@lucide/svelte/icons/undo-2";
    import Redo2 from "@lucide/svelte/icons/redo-2";
    import Search from "@lucide/svelte/icons/search";
    import Paperclip from "@lucide/svelte/icons/paperclip";
    import File from "@lucide/svelte/icons/file";
    import Download from "@lucide/svelte/icons/download";
    import Star from "@lucide/svelte/icons/star";
    import Pencil from "@lucide/svelte/icons/pencil";
    import Trash2 from "@lucide/svelte/icons/trash-2";
    import Check from "@lucide/svelte/icons/check";
    import LoaderCircle from "@lucide/svelte/icons/loader-circle";
    import { createEditor, applyIncoming, format, type Format } from "./editor";
    import {
        basename,
        encoder,
        folderOf,
        formatBytes,
        isNote,
        mimeFor,
        titleOf
    } from "./files";
    import { attachmentLink, linkedPaths } from "./links";
    import type { Entry, Vault, VaultSnapshot } from "./storage";

    let {
        initial,
        vault,
        files,
        onrename,
        ondelete,
        onattach,
        onopen,
        report,
        focusBody = false
    }: {
        initial: VaultSnapshot;
        vault: Vault;
        files: Entry[];
        onrename: () => void;
        ondelete: () => void;
        onattach: () => void;
        onopen: (id: string) => void;
        report: (err: unknown) => void;
        focusBody?: boolean;
    } = $props();
    const original = untrack(() => initial);
    let entry = $derived(files.find((f) => f.id === original.entry.id) ?? original.entry);
    let baseline = "",
        revision = original.entry.revision,
        loadedPath = original.entry.path;
    let content = $state(""),
        problem = $state(""),
        saving = $state(false),
        editable = $state(false);
    let editorHost: HTMLDivElement = $state()!,
        view: EditorView | undefined,
        pending: Promise<void> | undefined;
    let url = $state(""),
        previewReason = $state(""),
        dead = false;
    let linked = $derived.by(() => {
        const paths = linkedPaths(content, entry.path);
        return files.filter((f) => paths.has(f.path));
    });
    function releaseURL() {
        if (url) URL.revokeObjectURL(url);
        url = "";
    }
    async function show(snapshot: typeof initial) {
        revision = snapshot.entry.revision;
        loadedPath = snapshot.entry.path;
        const { blob, text } = snapshot;
        previewReason = text === undefined && isNote(snapshot.entry.path)
            ? "This file contains binary data or invalid UTF-8."
            : "";
        releaseURL();
        if (text === undefined) {
            editable = false;
            view?.destroy();
            view = undefined;
            url = URL.createObjectURL(blob.slice(0, blob.size, mimeFor(snapshot.entry.path)));
            return;
        }
        editable = true;
        baseline = content = text;
        await tick();
        if (dead) return;
        if (view) applyIncoming(view, text);
        else {
            view = createEditor(editorHost, text, (value) => {
                content = value;
                void flush().catch(() => {});
            });
            if (focusBody) view.focus();
        }
    }

    export function isDirty() {
        return content !== baseline || saving;
    }
    export function flush(): Promise<void> {
        if (pending) return pending;
        if (content === baseline) return Promise.resolve();
        saving = true;
        pending = (async () => {
            while (baseline !== content) {
                const next = content;
                const stored = await vault.edit(original.entry.id, revision, next);
                revision = stored.revision;
                baseline = next;
            }
            problem = "";
        })()
            .catch((error) => {
                problem = String(error instanceof Error ? error.message : error);
                throw error;
            })
            .finally(() => {
                saving = false;
                pending = undefined;
            });
        return pending;
    }

    export async function refresh() {
        await pending?.catch(() => {});
        const snapshot = await vault.snapshot(original.entry.id);
        if (
            dead ||
            isDirty() ||
            !snapshot ||
            (revision === snapshot.entry.revision && loadedPath === snapshot.entry.path)
        )
            return;
        await show(snapshot);
    }
    export function insertAttachment(path: string) {
        if (!view) return;
        view.dispatch(view.state.replaceSelection(attachmentLink(entry.path, path)));
        view.focus();
    }

    async function recover() {
        try {
            await pending?.catch(() => {});
            const draft = content;
            const name = titleOf(entry.path);
            let path = name + " (draft).md";
            for (let i = 2; files.some((f) => f.path === path); i++)
                path = name + " (draft " + i + ").md";
            const copy = await vault.create(path, encoder.encode(draft));
            // Navigation is safe only after the current draft has been committed.
            if (content !== draft) return;
            baseline = content;
            problem = "";
            onopen(copy.id);
        } catch (e) {
            report(e);
        }
    }

    async function download() {
        try {
            const blob = editable ? new Blob([content]) : (await vault.snapshot(original.entry.id))?.blob;
            if (!blob) throw new Error("This file is no longer in the vault.");
            const temp = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = temp;
            a.download = basename(entry.path);
            a.click();
            setTimeout(() => URL.revokeObjectURL(temp), 30000);
        } catch (e) {
            report(e);
        }
    }

    const formats = [
        ["heading", "Heading", Heading2],
        ["bold", "Bold", Bold],
        ["italic", "Italic", Italic],
        ["bullet", "Bulleted list", List],
        ["task", "Task list", ListTodo]
    ] as const;
    onMount(() => {
        void show(original).then(refresh).catch(report);
    });
    onDestroy(() => {
        dead = true;
        view?.destroy();
        releaseURL();
    });
</script>

<article class="document">
    <div class="doc-meta">
        <span class="eyeline">{editable ? "Note" : "File"}</span><span class="meta-dot">/</span
        >{folderOf(entry.path) || "Workspace"}
    </div>
    <div class="doc-title">
        <h1>{titleOf(entry.path)}</h1>
        <button class="icon" title="Rename or move" aria-label="Rename or move" onclick={onrename}
            ><Pencil size={16} /></button
        >
    </div>
    <div class="doc-info">
        <span>{basename(entry.path)}</span><span>·</span><span>{formatBytes(entry.size)}</span>
        <div class="flex-space"></div>
        <button
            class:starred={entry.starred}
            class="icon"
            title={entry.starred ? "Remove star" : "Star file"}
            aria-label={entry.starred ? "Remove star" : "Star file"}
            onclick={() => vault.star(entry.path).catch(report)}
            ><Star size={17} fill={entry.starred ? "currentColor" : "none"} /></button
        >
        <button class="icon" title="Download" aria-label="Download" onclick={download}
            ><Download size={17} /></button
        >
        <button class="icon" title="Delete file" aria-label="Delete file" onclick={ondelete}
            ><Trash2 size={16} /></button
        >
    </div>
    {#if problem}
        <div class="notice" role="alert">
            {problem} <button onclick={() => flush().catch(report)}>Retry</button>
            <button onclick={recover}>Save draft as new note</button>
            <button onclick={download}>Download draft</button>
        </div>
    {/if}
    {#if editable}
        <div class="formatbar" role="toolbar" aria-label="Formatting">
            {#each formats as [command, label, Icon]}
                <button
                    class="icon"
                    aria-label={label}
                    title={label}
                    onmousedown={(e) => e.preventDefault()}
                    onclick={() => view && format(view, command as Format)}
                    ><Icon size={18} /></button
                >
            {/each}
            <i></i><button
                class="icon"
                aria-label="Attach file"
                title="Attach file"
                onclick={onattach}><Paperclip size={17} /></button
            >
            <div class="flex-space"></div>
            <button class="icon" title="Undo" aria-label="Undo" onclick={() => view && undo(view)}
                ><Undo2 size={16} /></button
            >
            <button class="icon" title="Redo" aria-label="Redo" onclick={() => view && redo(view)}
                ><Redo2 size={16} /></button
            >
            <button
                class="icon"
                title="Find in note"
                aria-label="Find in note"
                onclick={() => view && openSearchPanel(view)}><Search size={16} /></button
            >
        </div>
        <div class="editor-host" bind:this={editorHost}></div>
        {#if linked.length}
            <div class="linked">
                <span class="eyeline">Linked files</span>{#each linked as file (file.id)}<button
                        class="secondary"
                        onclick={() => onopen(file.id)}
                        ><Paperclip size={14} />{basename(file.path)}</button
                    >{/each}
            </div>
        {/if}
        <div class="editor-foot">
            <span
                >{#if saving}<LoaderCircle size={13} />{:else}<Check size={14} />{/if}{problem
                    ? "Draft needs saving"
                    : saving
                      ? "Saving…"
                      : "Saved on this device"}</span
            ><span
                >{content.trim() ? content.trim().split(/\s+/u).length.toLocaleString() : 0} words</span
            >
        </div>
    {:else if url}
        <div class="preview">
            {#if mimeFor(entry.path).startsWith("image/")}<img
                    src={url}
                    alt={basename(entry.path)}
                />
            {:else if mimeFor(entry.path) === "application/pdf"}<iframe
                    title={basename(entry.path)}
                    src={url}
                ></iframe>
            {:else}<File size={40} />
                <p>{previewReason || "Download this file to open it in another app."}</p>{/if}
        </div>
        <button class="secondary" onclick={download}><Download size={16} />Download file</button>
    {/if}
</article>
