import { FileKind } from "../file-operations/filesystem-operations";
import { v4 as uuid } from "uuid";
import type { FilePlanExecutor } from "../file-operations/file-plan-executor";
import type {
    Database,
    DocumentId,
    RelativePath,
    StoredDatabase
} from "../persistence/database";
import type { Settings } from "../persistence/settings";
import type { VaultSnapshot } from "../services/types/VaultSnapshot";
import { EMPTY_HASH, hash } from "../utils/hash";
import { findPathWithSameSpelling } from "../utils/portable-path";
import {
    replayLocalEventIntoState,
    findUntrackedRemoteDocument,
    getPendingLocalEvents
} from "./local-events";
import type { LocalEventJournal } from "./local-event-journal";

interface DiskInventory {
    present: Set<RelativePath>;
    hashes: Map<RelativePath, string>;
    ignoredFiles: Set<RelativePath>;
}

// Commit complete disk scans before consuming saved local identity events.
export class LocalFileScanner {
    public constructor(
        private readonly database: Database,
        private readonly localEvents: LocalEventJournal,
        private readonly files: FilePlanExecutor,
        private readonly settings: Pick<Settings, "isIgnored" | "isOversized">
    ) {}

    /** Call after flushing the local event journal. */
    public async scan(initial?: VaultSnapshot): Promise<Set<RelativePath>> {
        const { events, revision: planningLocalEventRevision } =
            await this.localEvents.readSnapshot();
        const next = this.database.cloneState();

        for (const event of getPendingLocalEvents(next, events)) {
            replayLocalEventIntoState(
                next,
                event,
                (path) => this.settings.isIgnored(path),
                initial
            );
            next.lastAppliedLocalChangeId = event.changeId;
        }

        const paths = await this.listAccessiblePaths(next);
        const inventory = await this.readDiskInventory(paths);
        this.assignFileIdentities(next, inventory, initial);
        this.updateObservedFiles(next, inventory);

        this.localEvents.assertRevision(planningLocalEventRevision);
        await this.database.commit(next);
        // A persisted change ID makes replay safe after an uncertain save.
        this.localEvents.entries.splice(0, events.length);
        this.localEvents.assertRevision(planningLocalEventRevision);

        return inventory.ignoredFiles;
    }

    // Keep an accessible Unicode spelling when the filesystem reports an alias.
    private async listAccessiblePaths(
        database: StoredDatabase
    ): Promise<RelativePath[]> {
        const paths: RelativePath[] = [];
        const reportedPaths = await this.files.listFilesRecursively();

        for (const path of reportedPaths) {
            const alias = findPathWithSameSpelling(
                Object.values(database.actualFileManifest),
                path
            );
            const canKeepAlias =
                alias !== undefined &&
                !reportedPaths.includes(alias) &&
                (await this.files.fs.exists(alias));
            paths.push(canKeepAlias ? alias : path);
        }

        return paths;
    }

    private async readDiskInventory(
        paths: RelativePath[]
    ): Promise<DiskInventory> {
        const hashes = new Map<RelativePath, string>();
        const ignoredFiles = new Set<RelativePath>();

        for (const path of paths) {
            if (this.settings.isIgnored(path)) {
                ignoredFiles.add(path);
                continue;
            }

            const info = await this.files.fs.stat(path);
            if (info?.kind !== FileKind.File) {
                throw new Error(`File changed during scan: ${path}`);
            }

            if (this.settings.isOversized(info.size)) {
                ignoredFiles.add(path);
                continue;
            }

            const snapshot = await this.files.fs.read(path);
            if (snapshot === undefined) {
                throw new Error(`File changed during scan: ${path}`);
            }

            if (this.settings.isOversized(snapshot.content.length)) {
                ignoredFiles.add(path);
            } else {
                hashes.set(path, await hash(snapshot.content));
            }
        }

        return { present: new Set(paths), hashes, ignoredFiles };
    }

    // Match a rename only when both its old identity and new hash are unambiguous.
    private assignFileIdentities(
        next: StoredDatabase,
        { present, hashes }: DiskInventory,
        initial?: VaultSnapshot
    ): void {
        // Missing unmaterialized or ignored entries are not deletions.
        const missing = new Set(
            Object.entries(next.actualFileManifest)
                .filter(
                    ([id, path]) =>
                        next.documents[id]?.observedHash !== undefined &&
                        !this.settings.isIgnored(path) &&
                        !present.has(path)
                )
                .map(([id]) => id)
        );
        const knownPaths = new Set(Object.values(next.actualFileManifest));
        const unknown = [...hashes.entries()].filter(
            ([path]) => !knownPaths.has(path)
        );

        for (const [path, digest] of unknown) {
            const matches = [...missing].filter(
                (id) => next.documents[id]?.observedHash === digest
            );
            const matchingPaths = unknown.filter(
                ([, otherHash]) => otherHash === digest
            );
            let id: DocumentId | undefined = undefined;

            const [onlyMatch] = matches;
            if (
                digest !== EMPTY_HASH &&
                matches.length === 1 &&
                onlyMatch !== undefined &&
                matchingPaths.length === 1
            ) {
                id = onlyMatch;
                missing.delete(id);
            } else {
                id = findUntrackedRemoteDocument(next, path, initial);
            }

            id ??= uuid();
            next.actualFileManifest[id] = path;
            next.documents[id] ??= { observedHash: "" };
        }

        for (const id of missing) {
            Reflect.deleteProperty(next.actualFileManifest, id);
        }
    }

    private updateObservedFiles(
        next: StoredDatabase,
        { hashes, ignoredFiles }: DiskInventory
    ): void {
        for (const [id, path] of Object.entries(next.actualFileManifest)) {
            if (ignoredFiles.has(path) || this.settings.isIgnored(path)) {
                next.excluded ??= {};
                if (next.excluded[id] === undefined) {
                    next.excluded[id] =
                        next.parentFileManifest.entries[id] ?? null;
                }
            }

            const digest = hashes.get(path);
            if (digest === undefined) {
                continue;
            }

            const document = (next.documents[id] ??= {});
            // After a history reset, an edit to a formerly clean file gets a new
            // identity so the replacement server history cannot overwrite it.
            if (
                document.base?.vaultUpdateId === null &&
                document.base.hash !== digest
            ) {
                const recoveredId = uuid();
                next.actualFileManifest[recoveredId] = path;
                next.documents[recoveredId] = { observedHash: digest };
                const remotePath = next.parentFileManifest.entries[id];
                if (remotePath === undefined) {
                    Reflect.deleteProperty(next.actualFileManifest, id);
                } else {
                    // The edited file now belongs to recoveredId. Keep the restored
                    // remote document unmaterialized until it can be downloaded.
                    next.actualFileManifest[id] = remotePath;
                    delete document.observedHash;
                }
            } else {
                document.observedHash = digest;
            }
        }
    }
}
