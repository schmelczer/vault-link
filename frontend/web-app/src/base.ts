import { parse, stringify } from "yaml";
import { folderOf, isMarkdown, titleOf } from "./files";
import {
    display,
    isOptions,
    isKind,
    type Column,
    type Properties,
    type Value
} from "./frontmatter";
import type { Entry } from "./storage";

export interface Row extends Properties {
    entry: Entry;
}

export const operators = {
    "==": "is",
    "!=": "is not",
    contains: "contains",
    ">": "is greater than",
    "<": "is less than",
    empty: "is empty"
};

export interface Filter {
    key: string;
    op: keyof typeof operators;
    value: string;
}

export interface TableView {
    name: string;
    folder: string | undefined;
    recursive: boolean;
    extensions: string[];
    order?: string[];
    columns: Column[];
    filters: Filter[];
    sort: string;
    descending: boolean;
}

export function folderView(folder: string): TableView {
    return {
        name: "Table",
        folder,
        recursive: false,
        extensions: ["md", "markdown"],
        filters: [],
        columns: [],
        sort: "",
        descending: false
    };
}

export function inView(view: TableView, path: string): boolean {
    const { folder, recursive, extensions } = view;

    return (
        isMarkdown(path) &&
        extensions.includes(
            path.slice(path.lastIndexOf(".") + 1).toLowerCase()
        ) &&
        (folder === undefined ||
            folderOf(path) === folder ||
            (recursive && (!folder || path.startsWith(folder + "/"))))
    );
}

export function columnsFor(rows: Row[], configured: Column[]): Column[] {
    const columns = new Map<string, Column>();

    for (const { fields } of rows) {
        for (const { name, type, options, value } of fields) {
            const prior = columns.get(name);

            if (
                !prior ||
                (prior.type === "text" && value !== null && type !== "text")
            ) {
                columns.set(name, { name, type, options: [...options] });
            } else if (type === "select" || type === "multi") {
                prior.options = [...new Set([...prior.options, ...options])];
            }
        }
    }

    for (const column of configured) {
        columns.set(column.name, column);
    }

    return [...columns.values()];
}

export function fieldValue(row: Row, key: string): Value {
    return key
        ? (row.fields.find((f) => f.name === key)?.value ?? null)
        : titleOf(row.entry.path);
}

const collator = new Intl.Collator(undefined, {
    numeric: true,
    sensitivity: "base"
});

function compare(a: Value, b: Value): number {
    return typeof a === "number" && typeof b === "number"
        ? a - b
        : collator.compare(display(a), display(b));
}

function matches(row: Row, { key, op, value }: Filter): boolean {
    const item = fieldValue(row, key);

    if (op === "empty") {
        return display(item) === "";
    }

    if (op === "contains") {
        return Array.isArray(item)
            ? item.includes(value)
            : display(item).includes(value);
    }

    if (op === "==" || op === "!=") {
        return (display(item) === value) === (op === "==");
    }

    if (item === null) {
        return false;
    }

    const delta = compare(
        item,
        typeof item === "number" ? Number(value) : value
    );

    return op === ">" ? delta > 0 : delta < 0;
}

export function query(rows: Row[], view: TableView, search = ""): Row[] {
    const term = search.trim().toLowerCase();

    return rows
        .filter(
            (row) =>
                view.filters.every((filter) => matches(row, filter)) &&
                (!term ||
                    titleOf(row.entry.path).toLowerCase().includes(term) ||
                    row.fields.some((f) =>
                        display(f.value).toLowerCase().includes(term)
                    ))
        )
        .sort((a, b) => {
            const left = fieldValue(a, view.sort),
                right = fieldValue(b, view.sort);
            if ((left === null) !== (right === null)) {
                return left === null ? 1 : -1;
            }

            return (
                compare(left, right) * (view.descending ? -1 : 1) ||
                a.entry.path.localeCompare(b.entry.path)
            );
        });
}

function property(key: string): string {
    return key ? "note." + key : "file.name";
}

function expression(filter: Filter, columns: Column[]): string {
    const { key, op, value } = filter;
    const ref =
        key && !/^[a-zA-Z_]\w*$/u.test(key)
            ? "note[" + JSON.stringify(key) + "]"
            : property(key);

    if (op === "empty") {
        return ref + ".isEmpty()";
    }

    if (op === "contains") {
        return ref + ".contains(" + JSON.stringify(value) + ")";
    }

    const type = columns.find((c) => c.name === key)?.type;
    const encoded =
        type === "number" && value.trim() && Number.isFinite(Number(value))
            ? String(Number(value))
            : type === "checkbox" && ["true", "false"].includes(value)
              ? value
              : JSON.stringify(value);

    return ref + " " + op + " " + encoded;
}

// Keep the folder relative when possible so a whole folder can be moved.
// Only the optional column hints are VaultLink-specific.
export function serializeBase(view: TableView, parent: string): string {
    const and: unknown[] = [];

    if (view.folder !== undefined) {
        and.push(
            view.recursive
                ? "file.inFolder(" + JSON.stringify(view.folder) + ")"
                : "file.folder == " +
                      (view.folder === parent
                          ? "this.file.folder"
                          : JSON.stringify(view.folder))
        );
    }

    const extensions = view.extensions.map(
        (ext) => "file.ext == " + JSON.stringify(ext)
    );
    and.push(extensions.length === 1 ? extensions[0] : { or: extensions });

    return stringify(
        {
            filters: { and },
            views: [
                {
                    type: "table",
                    name: view.name,
                    order: view.order
                        ? ["file.name", ...view.order.map(property)]
                        : undefined,
                    sort: [
                        {
                            property: property(view.sort),
                            direction: view.descending ? "DESC" : "ASC"
                        }
                    ],
                    filters: view.filters.length
                        ? {
                              and: view.filters.map((f) =>
                                  expression(f, view.columns)
                              )
                          }
                        : undefined,
                    vaultlinkColumns: view.columns.length
                        ? view.columns.map(({ name, type, options }) => ({
                              name,
                              type,
                              options: [...options]
                          }))
                        : undefined
                }
            ]
        },
        { lineWidth: 0 }
    );
}

function object(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function keyOf(value: string): string {
    if (value === "file.name") {
        return "";
    }

    if (/^(?:file|formula)\./u.test(value)) {
        throw new Error(
            "This view uses unsupported file or formula properties."
        );
    }

    return value.replace(/^note\./u, "");
}

function literal(raw: string): string {
    const value: unknown = JSON.parse(raw);

    if (
        typeof value === "number" ||
        typeof value === "string" ||
        typeof value === "boolean"
    ) {
        return String(value);
    }

    throw new Error("Unsupported filter value.");
}

function isOperator(value: string): value is Filter["op"] {
    return Object.hasOwn(operators, value);
}

function readFilter(value: unknown, view: TableView, parent: string): void {
    if (object(value) && Array.isArray(value.and)) {
        for (const item of value.and) {
            readFilter(item, view, parent);
        }

        return;
    }

    if (
        object(value) &&
        isOptions(value.or) &&
        value.or.length === 2 &&
        value.or.includes('file.ext == "md"') &&
        value.or.includes('file.ext == "markdown"')
    ) {
        return;
    }

    if (typeof value !== "string") {
        throw new Error("This view uses an unsupported filter.");
    }

    const condition = value.trim();
    const folder = /^file\.inFolder\((.+)\)$/u.exec(condition)?.[1];
    const equal = /^file\.(folder|ext)\s*==\s*(.+)$/u.exec(condition);
    const operand = folder ?? equal?.[2];

    if (operand !== undefined) {
        if (equal?.[1] === "ext") {
            view.extensions = [literal(operand)];
            return;
        }

        if (view.folder !== undefined) {
            throw new Error("Multiple folder constraints are unsupported.");
        }

        view.recursive = folder !== undefined;
        view.folder =
            !view.recursive && operand === "this.file.folder"
                ? parent
                : literal(operand);

        return;
    }

    const match =
        /^(note\["(?:[^"\\]|\\.)*"\]|(?:note\.)?\w+|file\.name)(?:\s*(==|!=|>|<)\s*(.+)|\.(contains|isEmpty)\((.*)\))$/u.exec(
            condition
        );

    if (match?.[1] === undefined) {
        throw new Error("Unsupported filter: " + condition);
    }

    const key = match[1].startsWith("note[")
        ? literal(match[1].slice(5, -1))
        : keyOf(match[1]);
    const op =
        match[4] === "isEmpty"
            ? "empty"
            : match[4] === "contains"
              ? "contains"
              : match[2];

    if (op === undefined || !isOperator(op)) {
        throw new Error("Unsupported comparison.");
    }

    view.filters.push({
        key,
        op,
        value:
            op === "empty"
                ? ""
                : literal((op === "contains" ? match[5] : match[3]) ?? "")
    });
}

function readColumn(item: unknown): Column {
    if (
        !object(item) ||
        typeof item.name !== "string" ||
        !item.name ||
        !isKind(item.type) ||
        !isOptions(item.options)
    ) {
        throw new Error("Invalid column definition.");
    }

    return {
        name: item.name,
        type: item.type,
        options: item.options
    };
}

// Parse a small, declarative Bases subset. Never execute expressions from a vault.
export function readBase(
    text: string,
    parent: string
): [TableView, ...TableView[]] {
    const data: unknown = parse(text, { maxAliasCount: 0, logLevel: "error" });
    if (!object(data) || !Array.isArray(data.views)) {
        throw new Error("Expected a .base file with table views.");
    }

    const views: TableView[] = [];

    for (const item of data.views) {
        if (!object(item) || item.type !== "table") {
            continue;
        }

        const view = folderView(parent);
        view.folder = undefined;

        if (typeof item.name === "string") {
            view.name = item.name;
        }

        if (item.limit !== undefined || item.groupBy !== undefined) {
            throw new Error(
                "This table uses grouping or a row limit, which is unsupported."
            );
        }

        if (data.filters !== undefined) {
            readFilter(data.filters, view, parent);
        }

        if (item.filters !== undefined) {
            readFilter(item.filters, view, parent);
        }

        if (isOptions(item.order)) {
            view.order = [...new Set(item.order.map(keyOf).filter(Boolean))];
        }

        if (Array.isArray(item.vaultlinkColumns)) {
            view.columns = item.vaultlinkColumns.map(readColumn);
        }

        if (item.sort !== undefined) {
            if (
                !Array.isArray(item.sort) ||
                item.sort.length !== 1 ||
                !object(item.sort[0]) ||
                typeof item.sort[0].property !== "string"
            ) {
                throw new Error("This table uses an unsupported sort.");
            }

            view.sort = keyOf(item.sort[0].property);
            view.descending = item.sort[0].direction === "DESC";
        }

        views.push(view);
    }

    const [first, ...rest] = views;
    if (!first) {
        throw new Error("No supported table views in this file.");
    }

    return [first, ...rest];
}
