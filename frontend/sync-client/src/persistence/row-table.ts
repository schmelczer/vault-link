import { isDocumentId, type DocumentId } from "../domain";

type Table<T> = Record<DocumentId, T>;

interface Row<T> {
    id: DocumentId;
    order: number;
    value: T;
}

type Page<T> = Map<string, Row<T>>;

interface Index<T> {
    pages: Page<T>[];
    next: number;
}

// A Proxy preserves ID lookup and enumeration while each commit copies
// only the pages it changes.
export class RowTables<T> {
    private readonly indexes = new WeakMap<Table<T>, Index<T>>();

    public fork(base: Table<T>): Table<T> {
        const index = this.indexes.get(base);

        if (index && index.next <= index.pages.length ** 2) {
            return this.draft({ pages: index.pages.slice(), next: index.next });
        }

        const count = Object.keys(base).length;
        if (count < 128) {
            return { ...base };
        }

        // Balance copying the page directory against copying a single page.
        // Rebuild only when the number of inserted rows crosses a power of four.
        const slots = 2 ** Math.ceil(Math.log2(count) / 2);
        const table = this.draft({ pages: new Array<Page<T>>(slots), next: 0 });
        return Object.assign(table, base);
    }

    private draft(index: Index<T>): Table<T> {
        const writable = new Set<number>();

        function edit(id: DocumentId): Page<T> {
            const slot = pageIndex(id, index.pages.length);
            const page = index.pages[slot];

            if (page && writable.has(slot)) {
                return page;
            }

            const copy = new Map(page);
            index.pages[slot] = copy;
            writable.add(slot);

            return copy;
        }

        function find(id: PropertyKey): Row<T> | undefined {
            return typeof id === "string"
                ? index.pages[pageIndex(id, index.pages.length)]?.get(id)
                : undefined;
        }

        const table: Table<T> = new Proxy<Table<T>>(
            {},
            {
                get: (target, id): unknown =>
                    find(id)?.value ?? Reflect.get(target, id),
                has: (target, id) =>
                    find(id) !== undefined || Reflect.has(target, id),
                getOwnPropertyDescriptor: (
                    _,
                    id
                ): PropertyDescriptor | undefined => {
                    const row = find(id);
                    return (
                        row && {
                            configurable: true,
                            enumerable: true,
                            writable: true,
                            value: row.value
                        }
                    );
                },
                ownKeys: (): string[] => {
                    const rows = index.pages.flatMap((page) => [
                        ...page.values()
                    ]);

                    return rows
                        .sort((a, b) => a.order - b.order)
                        .map((row) => row.id);
                },
                set: (_, id, value: T): boolean => {
                    if (!isDocumentId(id)) {
                        return false;
                    }

                    const page = edit(id);
                    const order = page.get(id)?.order ?? index.next++;
                    page.set(id, { id, order, value });

                    return true;
                },
                deleteProperty: (_, id): boolean => {
                    if (isDocumentId(id)) {
                        edit(id).delete(id);
                    }

                    return true;
                }
            }
        );

        this.indexes.set(table, index);
        return table;
    }
}

// UUIDs are normally random. Mix the full ID for hosts using sequential keys.
function pageIndex(id: string, slots: number): number {
    let hash = 0;

    for (let i = 0; i < id.length; i++) {
        hash = Math.imul(hash, 31) + id.charCodeAt(i);
    }

    return hash & (slots - 1);
}
