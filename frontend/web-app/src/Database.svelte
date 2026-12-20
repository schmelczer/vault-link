<script lang="ts" module>
    const indexes = new WeakMap<Vault, PropertyIndex>();
</script>

<script lang="ts">
    import { untrack } from "svelte";
    import ArrowUp from "@lucide/svelte/icons/arrow-up";
    import ArrowDown from "@lucide/svelte/icons/arrow-down";
    import Columns from "@lucide/svelte/icons/columns-3";
    import List from "@lucide/svelte/icons/list";
    import Filter from "@lucide/svelte/icons/list-filter";
    import FileText from "@lucide/svelte/icons/file-text";
    import Search from "@lucide/svelte/icons/search";
    import History from "@lucide/svelte/icons/history";
    import Download from "@lucide/svelte/icons/download";
    import Plus from "@lucide/svelte/icons/plus";
    import Pencil from "@lucide/svelte/icons/pencil";
    import X from "@lucide/svelte/icons/x";
    import { requestPersistence } from "./imports";
    import { basename, downloadFile, inFolder, titleOf } from "./files";
    import { message, Submission } from "./forms.svelte";
    import { type Entry, type Vault } from "./storage";
    import { columnsFor, fieldValue, folderView, operators, query, readBase, serializeBase,
        type Row, type TableView } from "./base";
    import { editCell, PropertyIndex } from "./property-index";
    import { emptyValue, patchProperty, types, type Column, type Value } from "./frontmatter";
    import PropertyInput from "./PropertyInput.svelte";
    import ColumnForm from "./ColumnForm.svelte";

    let {db, files, folder, base, showFiles, open, peek, history, report, refresh}: {
        db: Vault;
        files: Entry[];
        folder: string;
        base: Entry | undefined;
        showFiles: () => void;
        open: (id:string) => void;
        peek: (id:string) => void;
        history: () => void;
        report: (error:unknown) => void;
        refresh: () => void;
    } = $props();

    let rows = $state.raw<Row[]>([]);
    let views = $state.raw<TableView[]>([]);
    let active = $state(0);
    let view = $state(untrack(() => folderView(folder)));

    let panel = $state<"filters" | "columns" | "save" | "new" | "add" | undefined>();
    let search = $state("");
    let name = $state("");
    let editing = $state<Column>();

    let loadError = $state("");
    let readError = $state("");
    let loading = $state(true);

    let canUpdate = $state(false);
    let source = $state("");
    let limit = $state(100);
    const form = new Submission();

    let path = $derived(base?.path);
    let revision = $derived(base?.revision);
    let loadedRevision: string | undefined;
    let loadedFolder: string | undefined;
    let heading = $derived(path ? titleOf(path) : basename(folder) || "Files");

    let catalogue = $derived.by(() => {
        const all = columnsFor(rows,view.columns);

        for (const key of [...view.order ?? [],view.sort,...view.filters.map(f=>f.key)]) {
            if (key && !all.some(c=>c.name===key)) {
                all.push({name:key,type:"text",options:[]});
            }
        }

        return all;
    });

    let visible = $derived(view.order?.map(key => catalogue.find(col => col.name === key)!) ?? catalogue);
    let results = $derived(query(rows,view,search));
    let filterKeys = $derived(["",...catalogue.map(column => column.name)]);
    let modified = $derived(!!base && canUpdate && serializeBase(view,folder) !== source);

    function choose(index: number, selected: TableView) {
        active = index;
        view = structuredClone(selected);
        panel = undefined;
        search = "";
        limit = 100;
    }

    $effect(() => {
        const version = revision;
        const parent = folder;
        const file = untrack(() => base);

        // Opening a row replaces the workspace route while this table stays
        // mounted. Keep the current filters and column selection in that case.
        if (!file || (version === loadedRevision && parent === loadedFolder)) {
            return;
        }

        const request = new AbortController();
        loadError = "";
        views = [];

        void db.readText(file.id, file.revision).then(text => {
            if (request.signal.aborted || db.entry(file.id)?.revision !== version) {
                return;
            }

            if (text === undefined) {
                throw new Error("This .base file is not valid UTF-8.");
            }

            source = text;
            const available = readBase(text, parent);
            views = available;
            loadedRevision = version;
            loadedFolder = parent;

            // Imported Bases may have comments, other views or plugin settings.
            // Only replace files that round-trip byte for byte.
            const [first] = available;
            canUpdate = available.length === 1 && serializeBase(first, parent) === text;
            choose(0, first);
        }).catch(error => {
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

        const index = indexes.get(db) ?? new PropertyIndex();
        indexes.set(db,index);

        const request = new AbortController();
        const scope = {...folderView(folder),folder:view.folder,recursive:view.recursive,extensions:[...view.extensions]};
        loading = true;

        void index.rows(db,files,scope,request.signal).then(list => {
            if (!request.signal.aborted) {
                rows = list;
                readError = "";
                loading = false;
            }
        }).catch(error => {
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

    function sort(key:string) {
        view.descending = view.sort === key && !view.descending;
        view.sort = key;
    }

    function toggle(key:string) {
        const order = visible.map(c=>c.name);
        view.order = order.includes(key) ? order.filter(name => name !== key) : [...order,key];
    }

    function move(key:string,delta:number) {
        const order = visible.map(c=>c.name);
        const i = order.indexOf(key);
        const other = order[i + delta];
        if (i < 0 || other === undefined) {
            return;
        }

        order[i] = other;
        order[i + delta] = key;
        view.order = order;
    }

    function configure(column:Column) {
        if (!editing && catalogue.some(c => c.name === column.name)) {
            throw new Error("This column already exists.");
        }

        if (!editing && view.order) {
            view.order = [...view.order,column.name];
        }

        view.columns = [...view.columns.filter(c=>c.name!==column.name),column];
    }

    function setCell(row:Row,col:Column,value:Value) {
        const field = row.fields.find(f=>f.name===col.name);
        const specific = view.columns.some(c => c.name === col.name);
        const column = !specific && field && field.type === col.type &&
            (col.type !== "select" || field.options.includes(String(value))) ? field : col;

        return editCell(db,row.entry,{...column,value});
    }

    function serialize() {
        return serializeBase({...view,order:visible.map(c=>c.name),columns:catalogue},folder);
    }

    async function save() {
        if (!base || !canUpdate) {
            return;
        }

        const file = base;
        const latest = await db.snapshot(file.id);

        if (!latest || latest.entry.revision !== file.revision || (await latest.blob.text()) !== source) {
            throw new Error("The view changed. Reload it before saving.");
        }

        await db.edit(file.id,file.revision,serialize());
        refresh();
    }

    async function create() {
        const saveView = panel === "save";
        const extension = saveView ? ".base" : ".md";
        const stem = name.trim().replace(saveView ? /\.base$/iu : /\.md$/iu,"");

        if (!stem || /[\\/]/u.test(stem)) {
            throw new Error("Enter a name without slashes.");
        }

        let text = "";

        if (saveView) {
            text = serialize();
        } else {
            for (const col of visible) {
                const {type} = col;
                const match = view.filters.find(filter=>filter.key===col.name && filter.op==="==");
                let value = emptyValue(type);

                if (match) {
                    value = type === "number" ? Number(match.value) : type === "checkbox" ? match.value === "true" :
                        type === "multi" ? [match.value] : match.value;
                }

                text = patchProperty(text,col.name,{...col,value});
            }
        }

        requestPersistence();
        const destination = saveView ? folder : view.folder ?? folder;

        const file = await db.create(inFolder(destination,stem+extension),new Blob([text]));
        show(undefined);

        if (saveView) {
            open(file.id);
        } else {
            peek(file.id);
        }
    }

    async function download() {
        const file = base && await db.snapshot(base.id);
        if (file) {
            downloadFile(file.entry.path,file.blob);
        }
    }
</script>

{#snippet header(key:string)}
    <button class="sort" onclick={() => sort(key)} aria-label={"Sort by " + (key || "Name")}>
        <span class="ellip">{key || "Name"}</span>
        {#if view.sort === key}
            {#if view.descending}<ArrowDown size={14} />{:else}<ArrowUp size={14} />{/if}
        {/if}
    </button>
{/snippet}

<section class="database" aria-label="Database">
    <div class="heading">
        <div>
            <div class="eyeline">{base ? "Saved table" : "Folder table"}</div>
            <h1>{heading}</h1>
        </div>
        <div class="flex-space"></div>
        {#if base}
            <button class="icon" aria-label="File history" title="File history" onclick={history}><History size={17} /></button>
            <button class="icon" aria-label="Download file" title="Download file" onclick={() => download().catch(report)}><Download size={17} /></button>
        {/if}
        <button class="secondary" onclick={showFiles}><List size={16} />View as files</button>
    </div>

    {#if loadError}
        <p class="notice" role="alert">{loadError} The original file is unchanged.</p>
    {:else if base && !views.length}
        <p role="status">Opening view…</p>
    {:else}
        {#if views.length > 1}
            <div class="tabs">
                {#each views as v,i}
                    <button aria-pressed={active===i} onclick={() => choose(i, v)}>{v.name}</button>
                {/each}
            </div>
        {/if}

        <div class="tools">
            <div class="inline-search">
                <Search size={16} /><input aria-label="Search table" placeholder="Search this table…" bind:value={search}/>
            </div>
            <button class="secondary" aria-pressed={panel==="filters"} onclick={() => show(panel==="filters" ? undefined : "filters")}>
                <Filter size={16} />Filter{view.filters.length ? " · "+view.filters.length : ""}
            </button>
            <button class="secondary" aria-pressed={panel==="columns"} onclick={() => show(panel==="columns" ? undefined : "columns")}>
                <Columns size={16} />Columns
            </button>
            {#if modified}
                <button class="secondary" disabled={form.busy} onclick={() => form.run(save)}>Save changes</button>
            {/if}
            <button class="secondary" onclick={() => show("save")}>{base ? "Save as" : "Save view"}</button>
            <button class="primary" onclick={() => show("new")}><Plus size={16}/>New row</button>
        </div>

        {#if panel === "filters"}
            <section class="panel" aria-label="Table filters">
                {#each view.filters as filter,i}
                    <div class="constraint">
                        <span>{i ? "And" : "Where"}</span>
                        <select aria-label="Filter column" bind:value={filter.key}>
                            {#each filterKeys as key}<option value={key}>{key || "Name"}</option>{/each}
                        </select>
                        <select aria-label="Comparison" bind:value={filter.op}>
                            {#each Object.entries(operators) as [key,label]}<option value={key}>{label}</option>{/each}
                        </select>
                        {#if filter.op !== "empty"}
                            <input class="field" aria-label="Filter value" placeholder="Value" bind:value={filter.value} />
                        {/if}
                        <button class="icon" aria-label="Remove filter" onclick={() => (view.filters = view.filters.filter((_,j) => i!==j))}><X size={15} /></button>
                    </div>
                {/each}
                <button class="secondary" onclick={() => view.filters.push({key:"",op:"contains",value:""})}><Plus size={15} />Add filter</button>
            </section>
        {:else if panel === "columns"}
            <section class="panel" aria-label="Manage columns">
                {#each [...visible,...catalogue.filter(c => !visible.includes(c))] as col (col.name)}
                    {@const i = visible.indexOf(col)}
                    <div class="column">
                        <label><input type="checkbox" checked={i>=0} onchange={() => toggle(col.name)} />{col.name}</label>
                        <span class="muted">{types[col.type]}</span>
                        <button class="icon" aria-label={"Configure " + col.name} onclick={() => { show("add"); editing=col; }}><Pencil size={14} /></button>
                        {#if i>=0}
                            <button class="icon" disabled={!i} aria-label={"Move " + col.name + " left"} onclick={() => move(col.name,-1)}><ArrowUp size={14} /></button>
                            <button class="icon" disabled={i===visible.length-1} aria-label={"Move " + col.name + " right"} onclick={() => move(col.name,1)}><ArrowDown size={14} /></button>
                        {/if}
                    </div>
                {/each}
                <button class="secondary" onclick={() => show("add")}><Plus size={15}/>Add column</button>
            </section>
        {:else if panel === "add"}
            <ColumnForm table column={editing} save={configure} close={() => show(undefined)} />
        {:else if panel === "new" || panel === "save"}
            <form class="panel create" onsubmit={e=>{e.preventDefault(); void form.run(create);}}>
                <input required class="field" aria-label={panel==="save" ? "View name" : "Row name"}
                    placeholder={panel==="save" ? "View name" : "Row name"} bind:value={name}/>
                <button type="button" class="secondary" onclick={()=>show(undefined)}>Cancel</button>
                <button class="primary" disabled={form.busy}>{panel==="save" ? "Save .base file" : "Create row"}</button>
            </form>
        {/if}

        {#if readError || form.error}<p role="alert" class="notice">{readError || form.error}</p>{/if}
        <div class="grid">
            <table aria-label={heading}>
                <thead><tr>
                    <th aria-sort={view.sort ? undefined : view.descending ? "descending" : "ascending"}>{@render header("")}</th>
                    {#each visible as col (col.name)}
                        <th class:compact={col.type==="number" || col.type==="checkbox"}
                            aria-sort={view.sort !== col.name ? undefined : view.descending ? "descending" : "ascending"}>{@render header(col.name)}</th>
                    {/each}
                    <th><button class="sort" aria-label="New column" title="New column" onclick={() => show("add")}><Plus size={16}/></button></th>
                </tr></thead>
                <tbody>
                    {#each results.slice(0,limit) as row (row.entry.id)}
                        <tr>
                            <th scope="row">
                                <button class="page" title={row.entry.path} onclick={() => peek(row.entry.id)}>
                                    <FileText size={16}/><span class="ellip">{titleOf(row.entry.path)}</span>
                                </button>
                                {#if row.error}<span class="warning" title={row.error}>Check source</span>{/if}
                            </th>
                            {#each visible as col (col.name)}
                                <td class:compact={col.type==="number" || col.type==="checkbox"}>
                                    {#if row.error || row.unsupported.includes(col.name)}
                                        <span class="muted">{row.error ? "Edit in note" : "Read-only"}</span>
                                    {:else}
                                        <PropertyInput column={col} label={col.name+" · "+titleOf(row.entry.path)}
                                            value={fieldValue(row,col.name)} save={value => setCell(row,col,value)} />
                                    {/if}
                                </td>
                            {/each}
                            <td></td>
                        </tr>
                    {/each}
                </tbody>
            </table>
        </div>
        {#if !results.length && !loading}
            <p class="empty">{rows.length ? "No rows match these filters." : "Create a row or add Markdown notes to this folder."}</p>
        {/if}

        <div class="summary">
            <span>{loading ? "Reading notes…" : results.length+" "+(results.length===1 ? "row" : "rows")}</span>
            {#if results.length>limit}<button class="secondary" onclick={() => (limit+=100)}>Show more rows</button>{/if}
            {#if modified}<span>Unsaved view changes</span>{/if}
        </div>
    {/if}
</section>

<style>
    .database { margin: auto; padding: 42px clamp(20px,4vw,72px) 72px; max-width: 1800px; }

    .heading,.tools,.summary,.constraint,.column,.create,.tabs { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .heading { margin-bottom: 26px; }
    h1 { margin-top: 7px; overflow-wrap: anywhere; }
    .heading div:first-child { min-width: 0; }

    .tools { margin-bottom: 15px; }
    .tabs { margin-bottom: 12px; }
    .tabs button { border-radius: 5px; padding: 6px 12px; }
    button[aria-pressed="true"] { color: var(--coral); background: var(--light-coral); }
    .inline-search { flex: 1 1 180px; min-width: 0; }

    .panel { padding: 12px; background: var(--panel); border-radius: 8px; margin-bottom: 14px; }
    .field { background: var(--field); padding: 8px 10px; color: var(--ink); border: 1px solid var(--line); border-radius: 6px; flex: 1 1 120px; }
    .constraint { margin-bottom: 8px; font-size: 13px; }
    .column { max-width: 470px; margin-bottom: 7px; }
    label { display: flex; align-items: center; gap: 8px; flex: 1; overflow-wrap: anywhere; }
    label input { accent-color: var(--coral); }

    .grid { border: 1px solid var(--line); border-radius: 9px; overflow: auto; }
    table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 14px; text-align: left; }
    th,td { border-right: 1px solid var(--line); padding: 4px 6px; min-width: 168px; max-width: 300px; }
    .compact { min-width: 108px; width: 115px; }
    th:first-child { min-width: 190px; position: sticky; left: 0; z-index: 1; background: var(--paper); }
    th:last-child, td:last-child { min-width: 42px; width: 42px; border: none; }
    thead th, thead th:first-child { background: var(--panel); padding: 0; color: var(--dim); font-size: 13px; }
    tbody :is(td,th) { border-top: 1px solid var(--line); }
    tbody tr:hover, tbody tr:hover th, .sort:hover { background: var(--hover); }

    .sort,.page { display: flex; align-items: center; text-align: left; gap: 8px; width: 100%; padding: 12px; font-weight: 600; }
    .page { padding: 10px 7px; }
    .page :global(svg) { color: var(--muted); }
    .page:hover, .warning { color: var(--coral); }

    .summary { justify-content: space-between; margin-top: 12px; color: var(--dim); font-size: 12px; }

    @media (max-width:760px) {
        .database { padding: 24px 16px; }
        .inline-search { flex-basis: 100%; }
        .heading { margin-bottom: 18px; }
        .secondary, .primary { padding: 7px 10px; gap: 5px; }
        th:first-child { position: static; }
        .field { font-size: 16px; }
    }
</style>
