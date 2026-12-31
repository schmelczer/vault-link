import { SyncError } from "sync-client";
import {
    parsePublicationId,
    validatePath,
    type FolderChanges,
    type RecordPublication
} from "sync-client/host";
import {
    asBlob,
    asBytes,
    type Change,
    type Entry,
    type FileBatch,
    type FileStore
} from "./vault-database";
import type { VaultIndex, Origin } from "./vault-index";

// Each mutation checks its preconditions and commits inside the same queue slot.
// A failed write rejects its caller without poisoning later operations.
export class VaultTransactions {
    private tail = Promise.resolve();
    private closed = false;

    public constructor(
        private readonly index: VaultIndex,
        private readonly store: FileStore,
        private readonly notify: (
            changes: Change[],
            origin: Origin | "metadata"
        ) => void
    ) {}

    public get idle(): Promise<void> {
        return this.tail;
    }

    public async close(): Promise<void> {
        this.closed = true;

        await this.tail;
    }

    public async run<T>(operation: () => Promise<T>): Promise<T> {
        if (this.closed) {
            throw new Error("This workspace is active in another tab.");
        }

        const result = this.tail.then(operation);

        this.tail = result.then(
            () => undefined,
            () => undefined
        );

        return result;
    }

    public async compareBytes(
        path: string,
        expected: Uint8Array | undefined
    ): Promise<void> {
        const file = this.index.entries.get(path);
        if (!file && !expected) {
            return;
        }

        if (file && file.size === expected?.length) {
            const bytes = await asBytes(await this.store.contents(file));

            if (bytes.every((byte, i) => byte === expected[i])) {
                return;
            }
        }

        throw SyncError.localChange(path);
    }

    public async commit(
        origin: Origin | "metadata",
        batch: FileBatch
    ): Promise<void> {
        const result = await this.store.commit(batch);

        this.index.apply(batch, result);
        this.notify(result.changes, origin);
    }

    public async put(
        path: string,
        content: Uint8Array | Blob,
        origin: Origin,
        folders?: FolderChanges,
        recordPublication?: RecordPublication
    ): Promise<Entry> {
        const prior = this.index.entries.get(path);
        if (!prior) {
            this.index.validateDestination(path, origin, folders);
        }

        const blob = asBlob(content);
        const entry = this.nextEntry(path, blob, prior);

        if (recordPublication) {
            entry.publicationId = parsePublicationId(entry.revision);
            await recordPublication(entry.publicationId);
        }

        await this.commit(origin, { updates: [{ entry, blob }], folders });

        return entry;
    }

    /** Commit a bounded batch together. The importer retries individual files on failure. */
    public async createBatch(
        files: { path: string; blob: Blob }[]
    ): Promise<Entry[]> {
        return this.run(async () => {
            const paths = new Set(this.index.entries.keys());

            const updates = files.map(({ path, blob }) => {
                validatePath(path, paths, this.index.explicitFolders);
                paths.add(path);

                return { entry: this.nextEntry(path, blob), blob };
            });

            await this.commit("local", { updates });

            return updates.map(({ entry }) => entry);
        });
    }

    private nextEntry(path: string, blob: Blob, prior?: Entry): Entry {
        return {
            id: prior?.id ?? crypto.randomUUID(),
            ...(prior?.publicationId !== undefined && {
                publicationId: prior.publicationId
            }),
            starred: prior?.starred ?? false,
            path,
            revision: crypto.randomUUID(),
            size: blob.size,
            modified: Date.now()
        };
    }
}
