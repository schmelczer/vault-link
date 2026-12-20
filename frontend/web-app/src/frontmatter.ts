import { isMap, isScalar, isSeq, parseDocument, stringify } from "yaml";

export const types = {
    text: "Text",
    number: "Number",
    checkbox: "Checkbox",
    date: "Date",
    select: "Select",
    multi: "Multi-select"
};
export type Kind = keyof typeof types;

export function isKind(value: unknown): value is Kind {
    return typeof value === "string" && Object.hasOwn(types, value);
}

export type Value = string | number | boolean | string[] | null;

export interface Column {
    name: string;
    type: Kind;
    options: string[];
}

export interface Property extends Column {
    value: Value;
}

export interface Properties {
    fields: Property[];
    unsupported: string[];
    error?: string;
}

interface Location {
    start: number;
    key: number;
    keyEnd: number;
    from: number;
    to: number;
    end: number;
}

const marker = "# vaultlink: ";
const isoDate = /^\d{4}-\d\d-\d\d$/u;

export function infer(value: Value): Kind {
    if (Array.isArray(value)) {
        return "multi";
    }

    if (typeof value === "boolean") {
        return "checkbox";
    }

    if (typeof value === "number") {
        return "number";
    }

    return value !== null &&
        isoDate.test(value) &&
        Number.isFinite(Date.parse(value)) &&
        new Date(value).toISOString().startsWith(value)
        ? "date"
        : "text";
}

export function isOptions(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((v) => typeof v === "string");
}

export function compatible(type: Kind, value: Value): boolean {
    return (
        value === null ||
        type === infer(value) ||
        ((type === "select" || type === "text") && typeof value === "string")
    );
}

export function emptyValue(type: Kind): Value {
    if (type === "multi") {
        return [];
    }

    return type === "checkbox" ? false : null;
}

export function display(value: Value): string {
    return Array.isArray(value) ? value.join(", ") : String(value ?? "");
}

// Hints only disambiguate types YAML cannot express, such as a single
// choice versus free text. Other Markdown clients can ignore the comment.
function hint(line: string): Pick<Column, "type" | "options"> | undefined {
    if (!line.startsWith(marker)) {
        return;
    }

    try {
        const data: unknown = JSON.parse(line.slice(marker.length));

        if (
            data !== null &&
            typeof data === "object" &&
            "type" in data &&
            isKind(data.type) &&
            "options" in data &&
            isOptions(data.options)
        ) {
            return { type: data.type, options: data.options };
        }
    } catch {
        // An unrelated or edited comment is ordinary user text.
    }

    return undefined;
}

function parseHeader(
    header: string,
    locations?: Map<string, Location>
): Properties {
    const fields: Property[] = [];
    const unsupported: string[] = [];
    const doc = parseDocument(header, {
        prettyErrors: false,
        logLevel: "error"
    });

    const problem = doc.errors[0] ?? doc.warnings[0];
    if (problem) {
        throw new Error(problem.message);
    }

    if (!doc.contents) {
        return { fields, unsupported };
    }

    if (!isMap(doc.contents) || doc.contents.flow === true) {
        throw new Error("Use a YAML mapping with one property per line.");
    }

    for (const { key, value } of doc.contents.items) {
        if (
            !isScalar(key) ||
            typeof key.value !== "string" ||
            !key.value.trim() ||
            key.value.includes("\n")
        ) {
            throw new Error("Property names must be single-line text.");
        }

        const name = key.value;
        const [keyStart, keyEnd] = key.range;
        const previous = header
            .slice(header.lastIndexOf("\n", keyStart - 2) + 1, keyStart)
            .trimEnd();
        const meta = hint(previous);
        let data: unknown = undefined;

        if (isScalar(value)) {
            data = value.value;
        } else if (isSeq(value)) {
            data = value.items.map((item) =>
                isScalar(item) ? item.value : null
            );
        }

        if (
            !(isScalar(value) || isSeq(value)) ||
            (keyStart && header[keyStart - 1] !== "\n") ||
            value.anchor !== undefined ||
            !(
                data === null ||
                typeof data === "boolean" ||
                (typeof data === "string" && !/[\r\n]/u.test(data)) ||
                (typeof data === "number" && Number.isFinite(data)) ||
                (isOptions(data) &&
                    isSeq(value) &&
                    value.commentBefore == null &&
                    !value.items.some(
                        (item) =>
                            isScalar(item) &&
                            (item.comment != null ||
                                item.commentBefore != null ||
                                item.anchor !== undefined)
                    ))
            )
        ) {
            unsupported.push(name);
            continue;
        }

        const [from, rawEnd] = value.range;
        const to = header.slice(0, rawEnd).trimEnd().length;
        const end = header.indexOf("\n", Math.max(from, to));
        const start = meta ? header.lastIndexOf(previous, keyStart) : keyStart;

        locations?.set(name, {
            start,
            key: keyStart,
            keyEnd,
            from,
            to: Math.max(to, from),
            end: end < 0 ? header.length : end + 1
        });

        fields.push({
            name,
            value: data,
            type: meta?.type ?? infer(data),
            options: meta?.options ?? []
        });
    }

    return { fields, unsupported };
}

function split(text: string): {
    prefix: string;
    header: string;
    open: string;
    close: string;
    eol: string;
} {
    const open = /^\uFEFF?---[ \t]*(\r?\n)/u.exec(text);

    if (open?.[1] === undefined) {
        const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";

        return {
            prefix: bom,
            header: "",
            open: "",
            close: "",
            eol: text.includes("\r\n") ? "\r\n" : "\n"
        };
    }

    const rest = text.slice(open[0].length);
    const close = /^---[ \t]*(?:\r?\n|$)/mu.exec(rest);

    if (!close) {
        throw new Error("Missing closing --- in frontmatter.");
    }

    const prefix = text.slice(
        0,
        open[0].length + close.index + close[0].length
    );

    return {
        prefix,
        header: rest.slice(0, close.index),
        open: open[0],
        close: close[0],
        eol: open[1]
    };
}

export function readNote(text: string): Properties & { prefix: string } {
    try {
        const { prefix, header } = split(text);

        return {
            prefix,
            ...(header ? parseHeader(header) : { fields: [], unsupported: [] })
        };
    } catch (error) {
        return {
            prefix: "",
            fields: [],
            unsupported: [],
            error: String(error)
        };
    }
}

function encode(value: Value): string {
    if (Array.isArray(value)) {
        return JSON.stringify(value);
    }

    return stringify(value, { lineWidth: 0 }).trimEnd();
}

// Only replace the affected source ranges. In particular do not stringify
// the entire document or normalize line endings on an unrelated cell edit.
export function patchProperty(
    text: string,
    name: string,
    next?: Property
): string {
    const { prefix, header, open, close, eol } = split(text);
    const positions = new Map<string, Location>();
    const { fields, unsupported } = parseHeader(header, positions);
    const position = positions.get(name);

    const body = text.slice(prefix.length);
    const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
    let result = "";

    if (unsupported.includes(name)) {
        throw new Error("Use an external editor to change this property.");
    }

    if (!next) {
        if (!position) {
            return text;
        }

        result = header.slice(0, position.start) + header.slice(position.end);

        if (!result.trim()) {
            return bom + body;
        }
    } else {
        if (
            !next.name.trim() ||
            /[\r\n]/u.test(next.name) ||
            (name !== next.name &&
                (positions.has(next.name) || unsupported.includes(next.name)))
        ) {
            throw new Error("Choose a unique property name.");
        }

        if (!compatible(next.type, next.value)) {
            throw new Error("Choose a value of the correct type.");
        }

        const { type, options } = next;
        const metadata =
            type !== infer(next.value) || options.length
                ? marker + JSON.stringify({ type, options }) + eol
                : "";
        const key = encode(next.name);
        const value = encode(next.value);

        if (position) {
            const { start, key: offset, keyEnd, from, to } = position;
            const original = fields.find((field) => field.name === name);
            const change =
                JSON.stringify(original?.value) !== JSON.stringify(next.value);
            const padding =
                header[from - 1] === ":" || header[from - 1] === "\n"
                    ? " "
                    : "";

            result =
                header.slice(0, start) +
                metadata +
                (name === next.name ? header.slice(offset, keyEnd) : key) +
                header.slice(keyEnd, from) +
                (change
                    ? padding + value + (header[from] === "#" ? " " : "")
                    : header.slice(from, to)) +
                header.slice(to);
        } else {
            result = header + metadata + key + ": " + value + eol;
        }
    }

    const output =
        (open || bom + "---" + eol) + result + (close || "---" + eol) + body;
    const checked = readNote(output);

    if (
        checked.error !== undefined ||
        (next &&
            !checked.fields.some(
                (field) =>
                    field.name === next.name &&
                    field.type === next.type &&
                    JSON.stringify(field.value) === JSON.stringify(next.value)
            ))
    ) {
        throw new Error(
            "Could not change this property safely. Use an external editor."
        );
    }

    return output;
}
