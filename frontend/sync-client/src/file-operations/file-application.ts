import {
    cloneFileState,
    type Database,
    type DocumentId,
    type FileState,
    type RelativePath,
    type StoredDatabase
} from "../persistence/database";
import type { LocalEventJournal } from "../sync-operations/local-event-journal";
import type { FileSystemOperations } from "./filesystem-operations";
import type { ServerConfig } from "../services/server-config";
import { FilePlanExecutor } from "./file-plan-executor";
import type { PlannedContentWrite } from "./file-plan";
import { isInternalPath } from "../utils/portable-path";
import { toHashedSnapshot, type HashedSnapshot } from "../snapshot";

// Own the durability boundary around filesystem effects.
export class FileApplication {
    private executor?: FilePlanExecutor;
    private working?: FileState;
    private applyingCursor?: number;

    public constructor(
        public readonly fs: FileSystemOperations,
        private readonly database: Database,
        private readonly serverConfig: Pick<ServerConfig, "getConfig">,
        private readonly onPathsChanged: (
            paths: readonly RelativePath[]
        ) => void = () => undefined,
        private readonly isProtectedFile: (
            path: RelativePath,
            size: number
        ) => boolean = () => false
    ) {}

    public async readSnapshot(
        path: RelativePath
    ): Promise<HashedSnapshot | undefined> {
        const snapshot = await this.fs.read(path);
        return snapshot && toHashedSnapshot(snapshot);
    }

    public async listFilesRecursively(): Promise<RelativePath[]> {
        return (await this.fs.listFilesRecursively()).filter(
            (path) => !isInternalPath(path)
        );
    }

    public async readWorkingIdentityState(): Promise<StoredDatabase> {
        const files = this.executor?.workingFiles ?? this.working;
        if (!files) {
            await this.database.reloadFromSave();
        }

        return structuredClone({
            ...this.database.state,
            ...files,
            ...(files ? { lastSeenUpdateId: this.applyingCursor } : {})
        });
    }

    public async executeFilePlan(
        next: StoredDatabase,
        writes: Readonly<Partial<Record<DocumentId, PlannedContentWrite>>>,
        localEvents: LocalEventJournal,
        localEventRevision: number
    ): Promise<void> {
        localEvents.assertRevision(localEventRevision);
        const changedPaths = new Set<RelativePath>();
        // Notification attribution must not wait on a metadata save holding the store lock.
        this.working = cloneFileState(this.database.state);
        this.applyingCursor = this.database.state.lastSeenUpdateId;
        try {
            await this.saveApplicationReceipts(next, writes);
            // Configuration is a plan input; execution never calls the network.
            const extensions = Object.keys(writes).length
                ? (await this.serverConfig.getConfig()).mergeableFileExtensions
                : [];
            const executor = new FilePlanExecutor(
                this.fs,
                extensions,
                (paths) => {
                    for (const path of paths) {changedPaths.add(path);}
                },
                this.isProtectedFile
            );
            this.executor = executor;
            this.applyingCursor = next.lastSeenUpdateId;
            const outcome = await executor.execute(
                {
                    target: cloneFileState(next),
                    writes,
                    localEventRevision
                },
                this.database.state,
                localEvents
            );
            this.working = outcome.files;
            if (outcome.type === "interrupted") {
                await this.database.commit({
                    ...this.database.state,
                    ...outcome.files
                });
                throw outcome.error;
            }

            await this.database.commit({ ...next, ...outcome.files });
        } finally {
            this.executor = undefined;
            this.working = undefined;
            this.applyingCursor = undefined;
            this.onPathsChanged([...changedPaths]);
        }
    }

    private async saveApplicationReceipts(
        next: StoredDatabase,
        writes: Readonly<Partial<Record<DocumentId, PlannedContentWrite>>>
    ): Promise<void> {
        const before = this.database.cloneState();
        let changed = false;
        for (const [id, write] of Object.entries(writes)) {
            const base = next.documents[id]?.base;
            if (write && base && base.vaultUpdateId !== null) {
                (before.documents[id] ??= {}).application = {
                    base: {
                        vaultUpdateId: base.vaultUpdateId,
                        hash: base.hash
                    },
                    resultHash: write.replacement.hash
                };
                changed = true;
            }
        }

        if (changed) {
            await this.database.commit(before);
        }
    }
}
