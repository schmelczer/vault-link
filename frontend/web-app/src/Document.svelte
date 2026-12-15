<script lang="ts">
    import { untrack } from "svelte";
    import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
    import type { EditorSelection } from "@codemirror/state";
    import type { EditorView } from "@codemirror/view";
    import { moveLineUp, moveLineDown, undo, redo } from "@codemirror/commands";
    import { openSearchPanel } from "@codemirror/search";
    import type { SyncClient, MaybeOutdatedClientCursors } from "sync-client";
    import { setRemoteCursors } from "./cursors";
    import Bold from "@lucide/svelte/icons/bold";
    import Italic from "@lucide/svelte/icons/italic";
    import Heading2 from "@lucide/svelte/icons/heading-2";
    import List from "@lucide/svelte/icons/list";
    import ListTodo from "@lucide/svelte/icons/list-todo";
    import ArrowUp from "@lucide/svelte/icons/arrow-up";
    import ArrowDown from "@lucide/svelte/icons/arrow-down";
    import Undo2 from "@lucide/svelte/icons/undo-2";
    import Redo2 from "@lucide/svelte/icons/redo-2";
    import Search from "@lucide/svelte/icons/search";
    import Paperclip from "@lucide/svelte/icons/paperclip";
    import File from "@lucide/svelte/icons/file";
    import History from "@lucide/svelte/icons/history";
    import Download from "@lucide/svelte/icons/download";
    import Star from "@lucide/svelte/icons/star";
    import Trash2 from "@lucide/svelte/icons/trash-2";
    import { createEditor, applyIncoming, format, type Format } from "./editor";
    import { downloadFile, formatBytes, isMarkdown, isNote, mimeFor, titleOf } from "./files";
    import FileTitle from "./FileTitle.svelte";
    import { setLinks } from "./previews";
    import { attachmentLink, linkedPaths, resolveHref, WikiIndex } from "./links";
    import type { Entry, Vault } from "./storage";
    import type { DocumentSession } from "./document-session.svelte";

    let {
        session,
        entry,
        client,
        lastEditor,
        remoteCursors,
        queued,
        onmissing,
        vault,
        files,
        ondelete,
        onattach,
        onopen,
        onhistory,
        report,
        focusBody = false
    }: {
        session: DocumentSession;
        entry: Entry;
        client?: SyncClient;
        lastEditor?: string;
        remoteCursors: MaybeOutdatedClientCursors[];
        queued: boolean;
        onmissing: () => void;
        vault: Vault;
        files: Pick<Entry, "path" | "id">[];
        ondelete: () => void;
        onattach: () => void;
        onopen: (id: string) => void;
        onhistory: () => void;
        report: (err: unknown) => void;
        focusBody?: boolean;
    } = $props();
    let editable = $derived(session.snapshot.text !== undefined);
    let pdf = $derived(mimeFor(entry.path) === "application/pdf");
    let canDownloadFile = $derived(!editable || !isMarkdown(entry.path));
    let editorHost = $state<HTMLDivElement>();
    let view = $state.raw<EditorView>();
    let visibility = $state<DocumentVisibilityState>();
    let cursorPath = $derived(entry.path);
    let selection = $state.raw<EditorSelection>();
    let url = $state("");
    let previewReason = $derived(
        isNote(entry.path) && !editable ? "This file contains binary data or invalid UTF-8." : ""
    );
    let filesByPath = $derived(new Map(files.map((file) => [file.path, file])));
    let wiki = $derived(new WikiIndex(filesByPath.keys()));
    $effect(() => {
        if (!view) {
            return;
        }
        const index = wiki;
        const entries = filesByPath;
        const note = cursorPath;
        view.dispatch({
            effects: setLinks.of({
                resolve: (href, internal) => {
                    const target = internal ? index.resolve(note, href) : resolveHref(note, href);
                    return target ? entries.get(target)?.id : undefined;
                },
                open: onopen,
                choices: imagesOnly => index.suggestions(note, imagesOnly),
                image: async id => {
                    const snapshot = await vault.snapshot(id);
                    if (snapshot) {
                        const mime = mimeFor(snapshot.entry.path);
                        if (mime.startsWith("image/")) {
                            return snapshot.blob.slice(0, snapshot.blob.size, mime);
                        }
                    }
                }
            })
        });
    });
    let paths = $derived.by(() => {
        const text = session.savedText;
        const state = view?.state;
        if (state && syntaxTreeAvailable(state, state.doc.length) && state.sliceDoc() === text) {
            return linkedPaths(state.doc.toString(), entry.path, syntaxTree(state), wiki);
        }
        return linkedPaths(text, entry.path, undefined, wiki);
    });
    let linked = $derived(
        Array.from(paths, (path) => filesByPath.get(path)).filter((file) => file !== undefined)
    );

    $effect(() => {
        const host = editorHost;
        if (!host) {
            return;
        }
        const editor = untrack(() =>
            createEditor(host, session.text, (read) => session.edit(read), (next) => (selection = next))
        );
        selection = editor.state.selection;
        view = editor;
        if (untrack(() => focusBody)) {
            editor.focus();
        }
        return () => {
            editor.destroy();
            view = undefined;
        };
    });
    $effect(() => {
        const { text, blob, entry } = session.snapshot;
        if (text !== undefined) {
            if (view && !session.dirty) {
                applyIncoming(view, text);
            }
            return;
        }
        const objectURL = URL.createObjectURL(blob.slice(0, blob.size, mimeFor(entry.path)));
        url = objectURL;
        return () => URL.revokeObjectURL(objectURL);
    });

    $effect(() => {
        const sync = client;
        const path = cursorPath;
        if (!view || !sync || visibility !== "visible") {
            return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        $effect(() => {
            if (!selection || session.dirty || queued || timer !== undefined) {
                return;
            }
            timer = setTimeout(() => {
                timer = undefined;
                // The sync client can version these offsets once it knows about the edit.
                if (!selection || session.dirty || queued) {
                    return;
                }
                const spans = selection.ranges.map(({ from, to }) => ({
                    start: from, end: to
                }));
                void sync.updateLocalCursors({ [path]: spans }).catch(report);
            }, 60);
        });
        return () => {
            clearTimeout(timer);
            void sync.updateLocalCursors({}).catch(report);
        };
    });
    $effect(() => {
        if (view && session.snapshot.text !== undefined) {
            view.dispatch({
                effects: setRemoteCursors.of({
                    path: cursorPath,
                    clients: client ? remoteCursors : [],
                    localEdits: session.dirty || queued
                })
            });
        }
    });

    export function insertAttachment(path: string) {
        if (!view) {
            return;
        }
        view.dispatch(view.state.replaceSelection(attachmentLink(entry.path, path)));
        view.focus();
    }
    async function recover() {
        const copy = await session.saveCopy();
        if (copy) {
            onopen(copy.id);
        }
    }
    async function discard() {
        if (!(await session.discard())) {
            onmissing();
        }
    }
    function download() {
        downloadFile(entry.path, editable ? new Blob([session.text]) : session.snapshot.blob);
    }
    const formats = [
        ["heading", "Heading", Heading2],
        ["bold", "Bold", Bold],
        ["italic", "Italic", Italic],
        ["bullet", "Bulleted list", List],
        ["task", "Task list", ListTodo]
    ] as const;
    const lineMoves = [
        [moveLineUp, "Move line up", ArrowUp],
        [moveLineDown, "Move line down", ArrowDown]
    ] as const;
</script>

<svelte:document bind:visibilityState={visibility} />
<article class="document document-column" class:pdf>
    <FileTitle path={entry.path} rename={(from, to) => session.rename(from, to)} {report} />
    <div class="doc-info">
        <span>
            {formatBytes(entry.size)}
            {#if lastEditor}
                · Last edited by <strong>{lastEditor}</strong>
            {/if}
        </span>
        <div class="flex-space"></div>
        <button class="icon" title="File history" aria-label="File history" onclick={onhistory}
            ><History size={17} /></button
        >
        <button
            class:starred={entry.starred}
            class="icon"
            title={entry.starred ? "Remove star" : "Star file"}
            aria-label={entry.starred ? "Remove star" : "Star file"}
            onclick={() => vault.star(entry.path).catch(report)}
            ><Star size={17} fill={entry.starred ? "currentColor" : "none"} /></button
        >
        {#if canDownloadFile}
            <button class="icon" title={pdf ? "Download file" : "Download"} aria-label={pdf ? "Download file" : "Download"} onclick={download}
                ><Download size={17} /></button
            >
        {/if}
        <button class="icon" title="Delete file" aria-label="Delete file" onclick={ondelete}
            ><Trash2 size={16} /></button
        >
    </div>
    {#if session.problem}
        <div class="notice" role="alert">
            {session.problem} <button onclick={() => session.flush().catch(report)}>Retry</button>
            <button onclick={() => recover().catch(report)}>Save draft as new note</button>
            <button onclick={download}>Download draft</button>
            <button onclick={() => discard().catch(report)}>Discard draft</button>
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
            {#each lineMoves as [move, label, Icon]}
                <button
                    class="icon"
                    aria-label={label}
                    title={label}
                    onmousedown={(e) => e.preventDefault()}
                    onclick={() => {
                        if (view) {
                            move(view);
                            view.focus();
                        }
                    }}><Icon size={18} /></button
                >
            {/each}
            <i></i><button
                class="icon"
                aria-label="Link a file"
                title="Link a file"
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
                        ><Paperclip size={14} />{titleOf(file.path)}</button
                    >{/each}
            </div>
        {/if}
    {:else if url && pdf}
        <iframe class="pdf-viewer" title={titleOf(entry.path)} src={url}></iframe>
    {:else if url}
        <div class="preview">
            {#if mimeFor(entry.path).startsWith("image/")}<img
                    src={url}
                    alt={titleOf(entry.path)}
                />
            {:else}<File size={40} />
                <p>{previewReason || "Download this file to open it in another app."}</p>{/if}
        </div>
        {#if canDownloadFile}
            <button class="secondary" onclick={download}><Download size={16} />Download file</button
            >
        {/if}
    {/if}
</article>
