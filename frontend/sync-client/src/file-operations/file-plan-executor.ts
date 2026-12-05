import { FileKind } from "./filesystem-operations";
import type { FileSystemOperations } from "./filesystem-operations";
import { FilePlanSession } from "./file-plan-session";
import type { LocalEventJournal } from "../sync-operations/local-event-journal";
import type {
    DocumentId,
    FileState,
    RelativePath
} from "../persistence/database";
import { toHashedSnapshot, type FileSnapshot } from "../snapshot";
import { isInternalPath } from "../utils/portable-path";
import { FileRenamer } from "./file-renamer";
import { mergeContent } from "../sync-operations/content";
import { hash } from "../utils/hash";
import { createTextMerger } from "../utils/text-merge";
import { LocalChangesDuringReconciliation } from "../errors/errors";
import { cloneFileState } from "../persistence/database";
import type {
    FilePlan,
    FileExecutionResult,
    PlannedContentWrite
} from "./file-plan";

export class FilePlanExecutor {
    private activeSession?: FilePlanSession;
    // Keep attribution current while the caller resumes and commits the outcome.
    private completedFiles?: FileState;
    private readonly renamer: FileRenamer;

    public constructor(
        public readonly fs: FileSystemOperations,
        private readonly mergeableExtensions: readonly string[],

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

    public get workingFiles(): FileState | undefined {
        return this.activeSession?.current ?? this.completedFiles;
    }

    public async execute(
        plan: FilePlan,
        current: FileState,
        localEvents: LocalEventJournal
    ): Promise<FileExecutionResult> {
        this.completedFiles = undefined;
        await localEvents.flush();
        const session = new FilePlanSession(
            cloneFileState(current),
            cloneFileState(plan.target),
            plan.writes,
            localEvents,
            plan.localEventRevision,
            (path) => isInternalPath(path) || this.isProtectedFile(path, 0)
        );
        session.abortIfStale();
        this.activeSession = session;
        try {
            for (const id of new Set([
                ...Object.keys(session.current.actualFileManifest),
                ...Object.keys(plan.target.actualFileManifest)
            ])) {
                await session.incorporateLocalEvents();
                await this.applyDocument(id, session);
            }

            await session.incorporateLocalEvents();
            this.completedFiles = session.result;
            return { type: "complete", files: session.result };
        } catch (error) {
            if (
                error instanceof LocalChangesDuringReconciliation &&
                session.hasMutations
            ) {
                await session.incorporateInterruptedEvents();
                this.completedFiles = session.current;
                return { type: "interrupted", files: session.current, error };
            }

            throw error;
        } finally {
            this.activeSession = undefined;
            this.onPathsChanged([...session.affectedPaths]);
        }
    }

    private async applyDocument(
        id: DocumentId,
        session: FilePlanSession
    ): Promise<void> {
        const {
            current,
            result,
            plannedWrites,
            affectedPaths: paths
        } = session;
        let from =
            current.documents[id]?.observedHash !== undefined
                ? current.actualFileManifest[id]
                : undefined;
        let to = result.actualFileManifest[id];
        const plannedWrite = plannedWrites[id];
        if (!plannedWrite && (from === undefined || from === to)) {
            return;
        }

        if (from !== undefined) {
            paths.add(from);
            const info = await this.fs.stat(from);
            session.abortIfStale();
            if (info?.kind !== FileKind.File) {
                Reflect.deleteProperty(result.actualFileManifest, id);
                return;
            }

            if (this.isProtectedFile(from, info.size)) {
                result.actualFileManifest[id] = from;
                result.documents[id] = structuredClone(
                    current.documents[id] ?? {}
                );
                (result.excluded ??= {})[id] =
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
            result.actualFileManifest[id] = to;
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
                Reflect.deleteProperty(result.actualFileManifest, id);
                return;
            }

            const extensions = [...this.mergeableExtensions];
            const destination = to;
            (result.documents[id] ??= {}).observedHash =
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
        current.documents[id] = structuredClone(result.documents[id] ?? {});
    }

    private async mergeAndWriteContent(
        path: RelativePath,
        current: FileSnapshot | undefined,
        plannedWrite: PlannedContentWrite,
        extensions: string[],
        beforeMutation: () => void
    ): Promise<string> {
        const { replacement, reconciliation } = plannedWrite;
        const base = reconciliation
            ? reconciliation.base
            : plannedWrite.expected;
        const incoming = reconciliation?.remote ?? replacement;
        const canReconcile =
            current !== undefined &&
            (reconciliation !== undefined || base !== undefined);
        const mergeText = canReconcile
            ? createTextMerger(path, base, current, incoming, extensions)
            : undefined;
        if (mergeText) {
            beforeMutation();
            const text = await this.fs.atomicUpdateText(path, mergeText);
            return hash(new TextEncoder().encode(text));
        }

        const result = canReconcile
            ? await mergeContent(
                  path,
                  base,
                  await toHashedSnapshot(current),
                  incoming,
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
