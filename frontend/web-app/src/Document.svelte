<script lang="ts">
    import { untrack } from "svelte";
    import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
    import type { EditorSelection } from "@codemirror/state";
    import type { EditorView } from "@codemirror/view";
    import { moveLineUp, moveLineDown, undo, redo } from "@codemirror/commands";
    import { openSearchPanel } from "@codemirror/search";
    import { formatBytes } from "sync-client/presentation";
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
    import Table from "@lucide/svelte/icons/table";
    import { insertTable, format, type Format } from "./editor-commands";
    import { createEditor, applyIncoming } from "./editor";
    import {
        downloadFile,
        isMarkdown,
        isNote,
        titleOf,
        inFolder,
        folderOf
    } from "./files";
    import SelectionToolbar from "./SelectionToolbar.svelte";
    import Backlinks from "./Backlinks.svelte";
    import X from "@lucide/svelte/icons/x";
    import FileTitle from "./FileTitle.svelte";
    import Properties from "./Properties.svelte";
    import { patchProperty, readNote, type Property } from "./frontmatter";
    import { noteLinks } from "./previews";
    import { attachmentLink, linkedPaths } from "./links";
    import type { Workspace } from "./workspace.svelte";
    import type { DocumentSession } from "./document-session.svelte";

    let {
        session,
        workspace,
        ondelete,
        onattach,
        onhistory,
        report
    }: {
        session: DocumentSession;
        workspace: Workspace;
        ondelete: () => void;
        onattach: () => void;
        onhistory: () => void;
        report: (err: unknown) => void;
    } = $props();

    let { db: vault, currentFile, sync, wiki, openFile } = $derived(workspace);
    let entry = $derived(currentFile ?? session.snapshot.entry);
    let client = $derived(
        currentFile && sync.enabled ? sync.client : undefined
    );
    let lastEditor = $derived(sync.file?.document?.userId);
    let queued = $derived(!!sync.file?.queued);

    let editable = $derived(session.snapshot.text !== undefined);
    let markdown = $derived(editable && isMarkdown(entry.path));
    let raw = $state(false);

    // Keep CodeMirror's lazy body reads. A body keystroke doesn't need to
    // reparse the header or materialize the whole document.
    let savedProperties = $derived(readNote(markdown ? session.savedText : ""));
    let draftProperties = $state.raw<ReturnType<typeof readNote>>();
    let properties = $derived(
        session.dirty && draftProperties ? draftProperties : savedProperties
    );

    let source = $derived(raw || !!properties.error);
    let editorVersion = $state(0);
    let prefix = $derived(source ? "" : properties.prefix);
    let offset = $derived(prefix.replaceAll("\r\n", "\n").length);

    export function insertAttachment(path: string) {
        if (!view) {
            return;
        }

        view.dispatch(
            view.state.replaceSelection(attachmentLink(entry.path, path))
        );
        view.focus();
    }

    function setProperty(name: string, field?: Property) {
        const next = patchProperty(session.text, name, field);
        draftProperties = readNote(next);
        session.edit(() => next);
    }

    function change(read: () => string) {
        if (!session.dirty) {
            draftProperties = undefined;
        }

        let header = prefix;
        if (header.endsWith("---")) {
            header += header.includes("\r\n") ? "\r\n" : "\n";
        }

        if (
            source ||
            (!header &&
                markdown &&
                view?.state.doc.line(1).text.trimEnd() === "---")
        ) {
            raw = true;
        }

        session.edit(header ? () => header + read() : read);
    }

    function showProperties() {
        const parsed = readNote(session.text);
        if (parsed.error) {
            report(parsed.error);
            return;
        }

        draftProperties = parsed;
        raw = false;
        editorVersion++;
    }

    let mime = $derived(session.snapshot.blob.type);
    let pdf = $derived(mime === "application/pdf");
    let image = $derived(mime.startsWith("image/"));
    let media = $derived(pdf || image);
    let canDownloadFile = $derived(!editable || !isMarkdown(entry.path));

    let editorHost = $state<HTMLDivElement>();
    let view = $state.raw<EditorView>();
    let visibility = $state<DocumentVisibilityState>();
    let cursorPath = $derived(entry.path);
    let selection = $state.raw<EditorSelection>();

    let url = $state("");
    let previewReason = $derived(
        isNote(entry.path) && !editable
            ? "This file contains binary data or invalid UTF-8."
            : ""
    );

    let lightbox: HTMLDialogElement;
    let enlarged = $state({ url: "", alt: "" });

    function enlarge(src: string, alt: string) {
        enlarged = { url: src, alt };
        lightbox.showModal();
    }

    async function createLinked(href: string) {
        const filename = isMarkdown(href) ? href : href + ".md";
        const destination = filename.includes("/")
            ? filename.replace(/^\//u, "")
            : inFolder(folderOf(entry.path), filename);

        await session.flush();

        const file = await vault.create(destination, new Blob());
        openFile(file.id);
    }

    $effect(() => {
        if (!view) {
            return;
        }

        view.dispatch({
            effects: noteLinks(
                workspace,
                { path: cursorPath, id: session.id },
                {
                    open: openFile,
                    create: (href) => createLinked(href).catch(report),
                    enlarge
                }
            )
        });
    });

    let paths = $derived.by(() => {
        const text = session.savedText;
        const state = view?.state;

        if (
            state &&
            syntaxTreeAvailable(state, state.doc.length) &&
            state.sliceDoc() === text
        ) {
            return linkedPaths(
                state.doc.toString(),
                entry.path,
                syntaxTree(state),
                wiki
            );
        }

        return linkedPaths(text, entry.path, undefined, wiki);
    });

    let linked = $derived(
        Array.from(paths, (path) => vault.entryAtPath(path)).filter(
            (file) => file !== undefined
        )
    );

    $effect(() => {
        const host = editorHost;
        if (!host) {
            return;
        }

        const editor = untrack(() =>
            createEditor(
                host,
                session.text.slice(prefix.length),
                change,
                (next) => (selection = next)
            )
        );
        selection = editor.state.selection;
        view = editor;

        if (untrack(() => workspace.focusBody)) {
            editor.focus();
        }

        return () => {
            editor.destroy();
            view = undefined;
        };
    });

    $effect(() => {
        const { text, blob } = session.snapshot;

        if (text !== undefined) {
            if (view && !session.dirty) {
                applyIncoming(view, text.slice(prefix.length));
            }

            return;
        }

        const objectURL = URL.createObjectURL(blob);
        url = objectURL;

        return () => URL.revokeObjectURL(objectURL);
    });

    $effect(() => {
        const activeClient = client;
        const path = cursorPath;

        if (!view || !activeClient || visibility !== "visible") {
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
                    start: from + offset,
                    end: to + offset
                }));
                activeClient.updateLocalCursors({ [path]: spans });
            }, 60);
        });

        return () => {
            clearTimeout(timer);
            activeClient.updateLocalCursors({});
        };
    });

    $effect(() => {
        if (view && session.snapshot.text !== undefined) {
            view.dispatch({
                effects: setRemoteCursors.of({
                    path: cursorPath,
                    offset,
                    clients: client ? sync.remoteCursors : [],
                    localEdits: session.dirty || queued
                })
            });
        }
    });

    async function recover() {
        const copy = await session.saveCopy();
        if (copy) {
            openFile(copy.id);
        }
    }

    async function discard() {
        if (!(await session.discard())) {
            await workspace.openFolder(workspace.folder, false);
        }
    }

    function download() {
        downloadFile(
            entry.path,
            editable ? new Blob([session.text]) : session.snapshot.blob
        );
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
<article
    class="document document-column"
    class:attachment={!editable}
    class:media
>
    <FileTitle path={entry.path} {session} {report} />
    <div class="doc-info">
        <span>
            {formatBytes(entry.size)}
            {#if lastEditor}
                · Last edited by <strong>{lastEditor}</strong>
            {/if}
        </span>
        <div class="flex-space"></div>
        <button
            class="icon"
            title="File history"
            aria-label="File history"
            onclick={onhistory}
        >
            <History size={17} />
        </button>
        <button
            class:starred={entry.starred}
            class="icon"
            title={entry.starred ? "Remove star" : "Star file"}
            aria-label={entry.starred ? "Remove star" : "Star file"}
            onclick={() => vault.star(entry.path).catch(report)}
        >
            <Star size={17} fill={entry.starred ? "currentColor" : "none"} />
        </button>
        {#if canDownloadFile}
            {@const label = media ? "Download file" : "Download"}
            <button
                class="icon"
                title={label}
                aria-label={label}
                onclick={download}
            >
                <Download size={17} />
            </button>
        {/if}
        <button
            class="icon"
            title="Delete file"
            aria-label="Delete file"
            onclick={ondelete}
        >
            <Trash2 size={16} />
        </button>
    </div>
    {#if session.problem}
        <div class="notice" role="alert">
            {session.problem}
            <button onclick={() => session.flush().catch(report)}>Retry</button>
            <button onclick={() => recover().catch(report)}>
                Save draft as new note
            </button>
            <button onclick={download}>Download draft</button>
            <button onclick={() => discard().catch(report)}>
                Discard draft
            </button>
        </div>
    {/if}

    {#if editable}
        {#if markdown}
            <Properties
                data={properties}
                save={setProperty}
                {source}
                {showProperties}
                {report}
            />
        {/if}
        <div class="formatbar" role="toolbar" aria-label="Formatting">
            {#each formats as [command, label, Icon] (command)}
                <button
                    class="icon"
                    aria-label={label}
                    title={label}
                    onmousedown={(e) => e.preventDefault()}
                    onclick={() => view && format(view, command as Format)}
                >
                    <Icon size={18} />
                </button>
            {/each}
            {#each lineMoves as [move, label, Icon] (move)}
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
                    }}
                >
                    <Icon size={18} />
                </button>
            {/each}
            <button
                class="icon"
                title="Insert table"
                aria-label="Insert table"
                onmousedown={(e) => e.preventDefault()}
                onclick={() => view && insertTable(view)}
            >
                <Table size={17} />
            </button>
            <i></i><button
                class="icon"
                aria-label="Link a file"
                title="Link a file"
                onclick={onattach}
            >
                <Paperclip size={17} />
            </button>
            <div class="flex-space"></div>
            <button
                class="icon"
                title="Undo"
                aria-label="Undo"
                onclick={() => view && undo(view)}
            >
                <Undo2 size={16} />
            </button>
            <button
                class="icon"
                title="Redo"
                aria-label="Redo"
                onclick={() => view && redo(view)}
            >
                <Redo2 size={16} />
            </button>
            <button
                class="icon"
                title="Find in note"
                aria-label="Find in note"
                onclick={() => view && openSearchPanel(view)}
            >
                <Search size={16} />
            </button>
        </div>

        {#key editorVersion}<div
                class="editor-host"
                bind:this={editorHost}
            ></div>{/key}
        {#if view && selection}<SelectionToolbar {view} {selection} />{/if}
        {#if linked.length}
            <div class="linked">
                <span class="eyeline">
                    Linked files
                </span>{#each linked as file (file.id)}<button
                        class="secondary"
                        onclick={() => openFile(file.id)}
                    >
                        <Paperclip size={14} />{titleOf(file.path)}
                    </button>{/each}
            </div>
        {/if}
    {:else if url && pdf}
        <iframe class="pdf-viewer" title={titleOf(entry.path)} src={url}
        ></iframe>
    {:else if url && image}
        <div class="preview">
            <button
                class="zoom"
                aria-label="View full image"
                onclick={() => enlarge(url, titleOf(entry.path))}
            >
                <img src={url} alt={titleOf(entry.path)} />
            </button>
        </div>
    {:else if url}
        <div class="preview">
            <File size={40} />
            <p>
                {previewReason ||
                    "Download this file to open it in another app."}
            </p>
        </div>
        <button class="secondary" onclick={download}>
            <Download size={16} />Download file
        </button>
    {/if}

    <Backlinks
        target={entry}
        files={workspace.files}
        {vault}
        {wiki}
        open={openFile}
    />
</article>

<dialog
    class="lightbox"
    bind:this={lightbox}
    aria-label="Image preview"
    onclose={() => (enlarged = { url: "", alt: "" })}
>
    <button
        class="icon"
        aria-label="Close image"
        onclick={() => lightbox.close()}
    >
        <X size={19} />
    </button>
    {#if enlarged.url}<img
            src={enlarged.url}
            alt={enlarged.alt}
            referrerpolicy="no-referrer"
        />{/if}
</dialog>
