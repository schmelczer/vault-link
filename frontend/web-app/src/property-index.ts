import { inView, type Row, type TableView } from "./base";
import {
    patchProperty,
    readNote,
    type Property,
    type Properties
} from "./frontmatter";
import { isMarkdown } from "./files";
import type { Entry, Vault } from "./storage";

// Derived data only. Never retain note bodies. Reading one note at a time
// keeps the vault's serialized queue available for edits and incoming sync.
export class PropertyIndex {
    private readonly cache = new Map<
        string,
        { revision: string; data: Properties }
    >();

    public async rows(
        vault: Vault,
        files: Entry[],
        view: TableView,
        signal: AbortSignal
    ): Promise<Row[]> {
        const active = new Set(files.map((f) => f.id));

        for (const id of this.cache.keys()) {
            if (!active.has(id)) {
                this.cache.delete(id);
            }
        }

        const rows: Row[] = [];

        for (const entry of files) {
            if (signal.aborted) {
                return [];
            }

            if (!inView(view, entry.path)) {
                continue;
            }

            const { id, revision } = entry;
            let cached = this.cache.get(id);

            if (cached?.revision !== revision) {
                const text = await vault.readText(id, revision);
                if (vault.entry(id)?.revision !== revision) {
                    continue;
                }

                const { fields, unsupported, error } =
                    text === undefined
                        ? {
                              fields: [],
                              unsupported: [],
                              error: "Invalid UTF-8 or binary note."
                          }
                        : readNote(text);

                cached = {
                    revision,
                    data: {
                        fields,
                        unsupported,
                        ...(error !== undefined && { error })
                    }
                };
                this.cache.set(id, cached);
            }

            rows.push({ entry, ...cached.data });
        }

        return rows;
    }
}

export async function editCell(
    vault: Vault,
    entry: Entry,
    field: Property
): Promise<void> {
    const snapshot = await vault.snapshot(entry.id);

    if (
        snapshot?.entry.revision !== entry.revision ||
        snapshot.entry.path !== entry.path ||
        snapshot.text === undefined ||
        !isMarkdown(entry.path)
    ) {
        throw new Error(
            "This note changed. Check the latest value before editing again."
        );
    }

    const next = patchProperty(snapshot.text, field.name, field);
    if (next !== snapshot.text) {
        await vault.edit(entry.id, entry.revision, next);
    }
}
