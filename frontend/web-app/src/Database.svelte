<script lang="ts">
    import { untrack } from "svelte";
    import Columns from "@lucide/svelte/icons/columns-3";
    import List from "@lucide/svelte/icons/list";
    import Filter from "@lucide/svelte/icons/list-filter";
    import Search from "@lucide/svelte/icons/search";
    import History from "@lucide/svelte/icons/history";
    import Download from "@lucide/svelte/icons/download";
    import Plus from "@lucide/svelte/icons/plus";
    import { requestPersistence } from "./imports";
    import { basename, downloadFile, inFolder, titleOf } from "./files";
    import { message, Submission } from "./forms.svelte";
    import { type Entry, type Vault } from "./storage";
    import {
        columnsFor,
        folderView,
        query,
        readBase,
        serializeBase,
        type Row,
        type TableView
    } from "./base";
    import { emptyValue, patchProperty, type Column } from "./frontmatter";
    import ColumnForm from "./ColumnForm.svelte";
    import DatabaseFilters from "./DatabaseFilters.svelte";
    import DatabaseColumns from "./DatabaseColumns.svelte";
    import DatabaseTable from "./DatabaseTable.svelte";

    let {
        db,
        files,
        folder,
        base,
        showFiles,
        open,
        peek,
        history,
        report,
        refresh
    }: {
        db: Vault;
        files: Entry[];
        folder: string;
        base: Entry | undefined;
        showFiles: () => void;
        open: (id: string) => void;
        peek: (id: string) => void;
        history: () => void;
        report: (error: unknown) => void;
        refresh: () => void;
    } = $props();

    let rows = $state.raw<Row[]>([]);
    let views = $state.raw<TableView[]>([]);
    let active = $state(0);
    let view = $state(untrack(() => folderView(folder)));

    let panel = $state<
        "filters" | "columns" | "save" | "new" | "add" | undefined
    >();
    let search = $state("");
    let name = $state("");
    let editing = $state<Column>();

    let loadError = $state("");
    let readError = $state("");
    let loading = $state(true);

    let source = $state<string>();
    let limit = $state(100);
    const form = new Submission();

    let path = $derived(base?.path);
    let fileId = $derived(base?.id);
    let revision = $derived(base?.revision);
    let loaded: { id: string; revision: string; folder: string } | undefined;
    let heading = $derived(path ? titleOf(path) : basename(folder) || "Files");

    let catalogue = $derived.by(() => {
        const all = columnsFor(rows, view.columns);

        for (const key of [
            ...(view.order ?? []),
            view.sort,
            ...view.filters.map((f) => f.key)
        ]) {
            if (key && !all.some((c) => c.name === key)) {
                all.push({ name: key, type: "text", options: [] });
            }
        }

        return all;
    });

    let visible = $derived(
        view.order?.flatMap((key) =>
            catalogue.filter((col) => col.name === key)
        ) ?? catalogue
    );
    let results = $derived(query(rows, view, search));
    let modified = $derived(
        !!base && source !== undefined && serializeBase(view, folder) !== source
    );

    function choose(index: number, selected: TableView) {
        active = index;
        view = structuredClone(selected);
        panel = undefined;
        search = "";
        limit = 100;
    }

    $effect(() => {
        const id = fileId;
        const version = revision;
        const parent = folder;

        // Opening a row replaces the workspace route while this table stays
        // mounted. Keep the current filters and column selection in that case.
        if (
            id === undefined ||
            version === undefined ||
            (loaded?.id === id &&
                loaded.revision === version &&
                loaded.folder === parent)
        ) {
            return;
        }

        const request = new AbortController();
        loadError = "";
        views = [];
        source = undefined;
        loaded = undefined;

        void db
            .readText(id, version)
            .then((text) => {
                if (
                    request.signal.aborted ||
                    db.entry(id)?.revision !== version
                ) {
                    return;
                }

                if (text === undefined) {
                    throw new Error("This .base file is not valid UTF-8.");
                }

                const available = readBase(text, parent);
                views = available;
                loaded = { id, revision: version, folder: parent };

                // Imported views may contain comments or settings we cannot preserve.
                // Only replace files that round-trip byte for byte.
                const [first] = available;
                if (
                    available.length === 1 &&
                    serializeBase(first, parent) === text
                ) {
                    source = text;
                }

                choose(0, first);
            })
            .catch((error) => {
                if (!request.signal.aborted) {
                    loadError = message(error);
                }
            });

        return () => request.abort();
    });

    $effect(() => {
        if (base && !views.length) {
            return;
        }

        const request = new AbortController();
        const scope = {
            ...folderView(folder),
            folder: view.folder,
            recursive: view.recursive,
            extensions: [...view.extensions]
        };
        loading = true;

        void db.properties
            .rows(files, scope, request.signal)
            .then((list) => {
                if (!request.signal.aborted) {
                    rows = list;
                    readError = "";
                    loading = false;
                }
            })
            .catch((error) => {
                if (!request.signal.aborted) {
                    readError = message(error);
                    loading = false;
                }
            });

        return () => request.abort();
    });

    function show(next: typeof panel) {
        form.error = "";
        editing = undefined;
        panel = next;

        if (next === "save") {
            name = base ? heading + " copy" : heading;
        } else if (next === "new") {
            name = "";
        }
    }

    function configure(column: Column) {
        if (!editing && catalogue.some((c) => c.name === column.name)) {
            throw new Error("This column already exists.");
        }

        if (!editing && view.order) {
            view.order = [...view.order, column.name];
        }

        view.columns = [
            ...view.columns.filter((c) => c.name !== column.name),
            column
        ];
    }

    function serialize() {
        return serializeBase(
            { ...view, order: visible.map((c) => c.name), columns: catalogue },
            folder
        );
    }

    async function save() {
        if (!base || source === undefined) {
            return;
        }

        if (
            loaded?.id !== base.id ||
            loaded.revision !== base.revision ||
            loaded.folder !== folder
        ) {
            throw new Error("The view changed. Reload it before saving.");
        }

        await db.edit(loaded.id, loaded.revision, serialize());
        refresh();
    }

    async function create() {
        const saveView = panel === "save";
        const extension = saveView ? ".base" : ".md";
        const stem = name
            .trim()
            .replace(saveView ? /\.base$/iu : /\.md$/iu, "");

        if (!stem || /[\\/]/u.test(stem)) {
            throw new Error("Enter a name without slashes.");
        }

        let text = "";

        if (saveView) {
            text = serialize();
        } else {
            for (const col of visible) {
                const { type } = col;
                const match = view.filters.find(
                    (filter) => filter.key === col.name && filter.op === "=="
                );
                let value = emptyValue(type);

                if (match) {
                    value =
                        type === "number"
                            ? Number(match.value)
                            : type === "checkbox"
                              ? match.value === "true"
                              : type === "multi"
                                ? [match.value]
                                : match.value;
                }

                text = patchProperty(text, col.name, { ...col, value });
            }
        }

        requestPersistence();
        const destination = saveView ? folder : (view.folder ?? folder);

        const file = await db.create(
            inFolder(destination, stem + extension),
            new Blob([text])
        );
        show(undefined);

        if (saveView) {
            open(file.id);
        } else {
            peek(file.id);
        }
    }

    async function download() {
        const file = base && (await db.snapshot(base.id));
        if (file) {
            downloadFile(file.entry.path, file.blob);
        }
    }
</script>

<section class="database" aria-label="Database">
    <div class="heading">
        <div>
            <div class="eyeline">{base ? "Saved table" : "Folder table"}</div>
            <h1>{heading}</h1>
        </div>
        <div class="flex-space"></div>
        {#if base}
            <button
                class="icon"
                aria-label="File history"
                title="File history"
                onclick={history}
            >
                <History size={17} />
            </button>
            <button
                class="icon"
                aria-label="Download file"
                title="Download file"
                onclick={() => download().catch(report)}
            >
                <Download size={17} />
            </button>
        {/if}
        <button class="secondary" onclick={showFiles}>
            <List size={16} />View as files
        </button>
    </div>

    {#if loadError}
        <p class="notice" role="alert">
            {loadError} The original file is unchanged.
        </p>
    {:else if base && !views.length}
        <p role="status">Opening view…</p>
    {:else}
        {#if views.length > 1}
            <div class="tabs">
                {#each views as v, i (v)}
                    <button
                        aria-pressed={active === i}
                        onclick={() => choose(i, v)}
                    >
                        {v.name}
                    </button>
                {/each}
            </div>
        {/if}

        <div class="tools">
            <div class="inline-search">
                <Search size={16} /><input
                    aria-label="Search table"
                    placeholder="Search this table…"
                    bind:value={search}
                />
            </div>
            <button
                class="secondary"
                aria-pressed={panel === "filters"}
                onclick={() =>
                    show(panel === "filters" ? undefined : "filters")}
            >
                <Filter size={16} />Filter{view.filters.length
                    ? " · " + view.filters.length
                    : ""}
            </button>
            <button
                class="secondary"
                aria-pressed={panel === "columns"}
                onclick={() =>
                    show(panel === "columns" ? undefined : "columns")}
            >
                <Columns size={16} />Columns
            </button>
            {#if modified}
                <button
                    class="secondary"
                    disabled={form.busy}
                    onclick={() => form.run(save)}
                >
                    Save changes
                </button>
            {/if}
            <button class="secondary" onclick={() => show("save")}>
                {base ? "Save as" : "Save view"}
            </button>
            <button class="primary" onclick={() => show("new")}>
                <Plus size={16} />New row
            </button>
        </div>

        {#if panel === "filters"}
            <section class="panel" aria-label="Table filters">
                <DatabaseFilters bind:view {catalogue} />
            </section>
        {:else if panel === "columns"}
            <section class="panel" aria-label="Manage columns">
                <DatabaseColumns
                    bind:view
                    {catalogue}
                    {visible}
                    edit={(column) => {
                        show("add");
                        editing = column;
                    }}
                />
            </section>
        {:else if panel === "add"}
            <ColumnForm
                table
                column={editing}
                save={configure}
                close={() => show(undefined)}
            />
        {:else if panel === "new" || panel === "save"}
            <form
                class="panel create"
                onsubmit={(e) => {
                    e.preventDefault();
                    void form.run(create);
                }}
            >
                <input
                    required
                    class="field"
                    aria-label={panel === "save" ? "View name" : "Row name"}
                    placeholder={panel === "save" ? "View name" : "Row name"}
                    bind:value={name}
                />
                <button
                    type="button"
                    class="secondary"
                    onclick={() => show(undefined)}
                >
                    Cancel
                </button>
                <button class="primary" disabled={form.busy}>
                    {panel === "save" ? "Save .base file" : "Create row"}
                </button>
            </form>
        {/if}

        {#if readError || form.error}<p role="alert" class="notice">
                {readError || form.error}
            </p>{/if}
        <DatabaseTable
            {db}
            {heading}
            bind:view
            {visible}
            {results}
            {limit}
            {peek}
            addColumn={() => show("add")}
        />

        {#if !results.length && !loading}
            <p class="empty">
                {rows.length
                    ? "No rows match these filters."
                    : "Create a row or add Markdown notes to this folder."}
            </p>
        {/if}

        <div class="summary">
            <span>
                {loading
                    ? "Reading notes…"
                    : results.length +
                      " " +
                      (results.length === 1 ? "row" : "rows")}
            </span>
            {#if results.length > limit}<button
                    class="secondary"
                    onclick={() => (limit += 100)}
                >
                    Show more rows
                </button>{/if}
            {#if modified}<span>Unsaved view changes</span>{/if}
        </div>
    {/if}
</section>

<style>
    .database {
        margin: auto;
        padding: 42px clamp(20px, 4vw, 72px) 72px;
        max-width: 1800px;
    }

    .heading,
    .tools,
    .summary,
    .create,
    .tabs {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
    }
    .heading {
        margin-bottom: 26px;
    }
    h1 {
        margin-top: 7px;
        overflow-wrap: anywhere;
    }
    .heading div:first-child {
        min-width: 0;
    }

    .tools {
        margin-bottom: 15px;
    }
    .tabs {
        margin-bottom: 12px;
    }
    .tabs button {
        border-radius: 5px;
        padding: 6px 12px;
    }
    button[aria-pressed="true"] {
        color: var(--coral);
        background: var(--light-coral);
    }
    .inline-search {
        flex: 1 1 180px;
        min-width: 0;
    }

    .panel {
        padding: 12px;
        background: var(--panel);
        border-radius: 8px;
        margin-bottom: 14px;
    }
    .panel :global(.field) {
        background: var(--field);
        padding: 8px 10px;
        color: var(--ink);
        border: 1px solid var(--line);
        border-radius: 6px;
        flex: 1 1 120px;
    }
    .summary {
        justify-content: space-between;
        margin-top: 12px;
        color: var(--dim);
        font-size: 12px;
    }

    @media (max-width: 760px) {
        .database {
            padding: 24px 16px;
        }
        .inline-search {
            flex-basis: 100%;
        }
        .heading {
            margin-bottom: 18px;
        }
        .secondary,
        .panel :global(.secondary),
        .primary {
            padding: 7px 10px;
            gap: 5px;
        }
        .panel :global(.field) {
            font-size: 16px;
        }
    }
</style>
