import { FileKind } from "./filesystem-operations";
import type { FileSystemOperations } from "./filesystem-operations";
import { FilePlanSession } from "./file-plan-session";
import type { LocalEventJournal } from "../sync-operations/local-event-journal";
import type {
    Database,
    DocumentId,
    StoredDatabase,
    RelativePath
} from "../persistence/database";
import {
    toHashedSnapshot,
    type FileSnapshot,
    type HashedSnapshot
} from "../snapshot";
import { isInternalPath } from "../utils/portable-path";
import { FileRenamer } from "./file-renamer";
import { mergeContent } from "../sync-operations/content";
import { hash } from "../utils/hash";
import { createTextMerger } from "../utils/text-merge";
import { LocalChangesDuringReconciliation } from "../errors/errors";
import type { ServerConfig } from "../services/server-config";

export interface PlannedContentWrite {
    // Local content observed during planning, used to merge edits arriving afterward.
    expected?: HashedSnapshot;
    // Desired content after reconciliation; it may already include local edits.
    replacement: HashedSnapshot;
}

// Apply files first, then save metadata because repeating a content merge is more or less idempotent: reconcile(p, a, a) == a is mostly true
export class FilePlanExecutor {
    private activeSession?: FilePlanSession;
    private readonly renamer: FileRenamer;

    public constructor(
        public readonly fs: FileSystemOperations,
        private readonly database: Database,
        private readonly serverConfig: ServerConfig,

        private readonly onPathsChanged: (
            paths: readonly RelativePath[]
        ) => void = () => undefined,

        private readonly isProtectedFile: (
            path: RelativePath,
            size: number
        ) => boolean = () => false
    ) {
        this.renamer = new FileRenamer(fs, isProtectedFile);
    }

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

    /** Snapshot identities for host events, including partially executed renames. */
    public async readWorkingIdentityState(): Promise<StoredDatabase> {
        if (this.activeSession === undefined) {
            await this.database.reloadFromSave();
        }

        return structuredClone(
            this.activeSession?.current ?? this.database.state
        );
    }

    /** Execute a library file plan whose revision was captured before planning. */
    public async executeFilePlan(
        planned: StoredDatabase,
        plannedWrites: Partial<Record<DocumentId, PlannedContentWrite>>,
        localEvents: LocalEventJournal,
        planningLocalEventRevision: number
    ): Promise<void> {
        await localEvents.flush();
        const current = structuredClone(this.database.state);
        const previousCursor = current.lastSeenUpdateId;
        current.lastSeenUpdateId = planned.lastSeenUpdateId;
        const session = new FilePlanSession(
            current,
            planned,
            plannedWrites,
            localEvents,
            planningLocalEventRevision,
            (path): boolean =>
                isInternalPath(path) || this.isProtectedFile(path, 0)
        );
        session.abortIfStale();
        this.activeSession = session;

        try {
            for (const id of new Set([
                ...Object.keys(current.actualFileManifest),
                ...Object.keys(planned.actualFileManifest)
            ])) {
                await session.incorporateLocalEvents();
                await this.executeDocumentPlan(id, session);
            }

            await session.incorporateLocalEvents();
            await this.database.commit(planned);
        } catch (error) {
            if (
                error instanceof LocalChangesDuringReconciliation &&
                session.hasMutations
            ) {
                // Save only the operations that finished, including identities
                // captured during partial swaps. Replay remote events on retry.
                await session.incorporateLocalEvents();
                current.lastSeenUpdateId = previousCursor;
                await this.database.commit(current);
            }

            throw error;
        } finally {
            this.activeSession = undefined;
            this.onPathsChanged([...session.affectedPaths]);
        }
    }

    private async executeDocumentPlan(
        id: DocumentId,
        session: FilePlanSession
    ): Promise<void> {
        const {
            current,
            planned,
            plannedWrites,
            affectedPaths: paths
        } = session;
        let from =
            current.documents[id]?.observedHash !== undefined
                ? current.actualFileManifest[id]
                : undefined;
        let to = planned.actualFileManifest[id];
        const plannedWrite = plannedWrites[id];
        if (!plannedWrite && (from === undefined || from === to)) {
            return;
        }

        if (from !== undefined) {
            paths.add(from);
            const info = await this.fs.stat(from);
            session.abortIfStale();
            if (info?.kind !== FileKind.File) {
                Reflect.deleteProperty(planned.actualFileManifest, id);
                return;
            }

            if (this.isProtectedFile(from, info.size)) {
                planned.actualFileManifest[id] = from;
                planned.documents[id] = structuredClone(
                    current.documents[id] ?? {}
                );
                (planned.excluded ??= {})[id] =
                    current.parentFileManifest.entries[id] ?? null;
                return;
            }
        }

        if (to === undefined) {
            if (from !== undefined) {
                const source = from;
                session.beforeFileMutation();
                Reflect.deleteProperty(current.actualFileManifest, id);
                await this.fs.deleteFile(source);
                await this.renamer.removeEmptyParents(from);
            }

            return;
        }

        if (from !== to) {
            to = await this.renamer.ensureClearPath(session, id, to);
            planned.actualFileManifest[id] = to;
            from =
                current.documents[id]?.observedHash !== undefined
                    ? current.actualFileManifest[id]
                    : undefined;
            if (from !== undefined) {
                const source = from;
                const destination = to;
                session.beforeFileMutation();
                current.actualFileManifest[id] = destination;
                await this.fs.rename(source, destination);
                await this.renamer.removeEmptyParents(from);
            }
        }

        if (plannedWrite) {
            const snapshot =
                from === undefined ? undefined : await this.fs.read(to);
            if (from !== undefined && !snapshot) {
                Reflect.deleteProperty(planned.actualFileManifest, id);
                return;
            }

            const extensions = (await this.serverConfig.getConfig())
                .mergeableFileExtensions;
            const destination = to;
            (planned.documents[id] ??= {}).observedHash =
                await this.mergeAndWriteContent(
                    destination,
                    snapshot,
                    plannedWrite,
                    extensions,
                    () => {
                        session.beforeFileMutation();
                        current.actualFileManifest[id] = destination;
                        current.documents[id] = {
                            ...current.documents[id],
                            observedHash: ""
                        };
                    }
                );
        }

        paths.add(to);
        current.actualFileManifest[id] = to;
        current.documents[id] = structuredClone(planned.documents[id] ?? {});
    }

    private async mergeAndWriteContent(
        path: RelativePath,
        current: FileSnapshot | undefined,
        plannedWrite: PlannedContentWrite,
        extensions: string[],
        beforeMutation: () => void
    ): Promise<string> {
        const { replacement, expected: base } = plannedWrite;
        const mergeText =
            current && base
                ? createTextMerger(path, base, current, replacement, extensions)
                : undefined;
        if (mergeText) {
            beforeMutation();
            const text = await this.fs.atomicUpdateText(path, mergeText);
            return hash(new TextEncoder().encode(text));
        }

        const result =
            current && base
                ? await mergeContent(
                    path,
                    base,
                    await toHashedSnapshot(current),
                    replacement,
                    extensions
                )
                : replacement;
        beforeMutation();
        await this.fs.write(path, {
            content: result.content,
            cursors: result.cursors
        });
        return result.hash;
    }
}
