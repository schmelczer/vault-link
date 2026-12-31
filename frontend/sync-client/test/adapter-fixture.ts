import type { DocumentId, RelativePath } from "../src/domain";
import { applyFilePlan } from "../src/file-operations/file-apply";
import { resolveDestination } from "../src/file-operations/file-paths";
import type { FileSystemOperations } from "../src/file-operations/filesystem-operations";
import { SyncJournal } from "../src/persistence/journal";
import type { SyncSnapshot } from "../src/persistence/state";
import {
    ClientStore,
    type MetadataPersistenceProvider
} from "../src/persistence/store";
import type { VaultDocument } from "../src/services/http-response";
import { scanLocal } from "../src/sync-operations/local-scan";
import {
    pendingTransfers,
    type IndexedFile,
    type PendingTransfers
} from "../src/sync-operations/pending-transfers";
import { fileFixture } from "./test-helpers";

// Exercise one side of a sync pass at a time so an adapter test can inspect
// files between publication, the next scan and any subsequent upload.
export class AdapterFixture {
    private constructor(
        private readonly fs: FileSystemOperations,
        private readonly store: ClientStore
    ) {}

    public static async open(
        fs: FileSystemOperations,
        persistence: MetadataPersistenceProvider
    ): Promise<AdapterFixture> {
        return new AdapterFixture(fs, await ClientStore.load(persistence));
    }

    public onCommit(listener: () => void): () => void {
        return this.store.onSyncStateChanged.add(listener);
    }

    public fingerprint(id: DocumentId): string | undefined {
        return this.store.state.docs[id]?.fingerprint;
    }

    public pending(files: readonly IndexedFile[]): PendingTransfers {
        return pendingTransfers(this.store, files);
    }

    public async apply(
        remote: VaultDocument,
        versions?: Record<number, Uint8Array>
    ): Promise<void> {
        const { context, journal, manifest } = fileFixture(
            this.fs,
            this.store,
            { [remote.documentId]: remote },
            versions
        );

        await applyFilePlan(context, journal, manifest);
    }

    public async scan(): Promise<SyncSnapshot["docs"]> {
        const journal = new SyncJournal(this.store);

        await scanLocal(this.fs, journal);

        return journal.state.docs;
    }
}

export async function incomingPath(
    fs: FileSystemOperations,
    id: DocumentId,
    wanted: RelativePath
): Promise<RelativePath> {
    const { path } = await resolveDestination(fs, {}, id, wanted);

    return path;
}
