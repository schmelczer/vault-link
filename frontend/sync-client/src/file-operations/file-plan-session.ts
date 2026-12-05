import { v4 as uuid } from "uuid";
import type {
    DocumentId,
    FileState,
    RelativePath
} from "../persistence/database";
import {
    applyLocalEvent,
    bindLocalEvent
} from "../sync-operations/local-events";
import type { LocalEventJournal } from "../sync-operations/local-event-journal";
import type { PlannedContentWrite } from "./file-plan";

// current tracks physical identities; result records successful application outcomes.
export class FilePlanSession {
    public readonly affectedPaths = new Set<RelativePath>();
    private mutationsStarted = false;

    public constructor(
        public readonly current: FileState,
        public readonly result: FileState,
        public readonly plannedWrites: Readonly<
            Partial<Record<DocumentId, PlannedContentWrite>>
        >,
        private readonly localEvents: LocalEventJournal,
        private localEventRevision: number,
        private readonly isProtectedPath: (path: RelativePath) => boolean
    ) {}

    public get hasMutations(): boolean {
        return this.mutationsStarted;
    }

    public abortIfStale(): void {
        this.localEvents.assertRevision(this.localEventRevision);
    }

    public beforeFileMutation(): void {
        this.abortIfStale();
        this.mutationsStarted = true;
    }

    // Between complete documents, preserve host changes in the incorporation result.
    public async incorporateLocalEvents(): Promise<void> {
        const batch = await this.localEvents.readBatchAfter(this.result);
        if (!this.mutationsStarted) {
            this.abortIfStale();
        }

        for (const event of batch.events) {
            const bound = bindLocalEvent(this.current, event, uuid);
            Object.assign(
                this.current,
                applyLocalEvent(this.current, bound, this.isProtectedPath)
            );
            Object.assign(
                this.result,
                applyLocalEvent(this.result, bound, this.isProtectedPath)
            );
            this.current.lastAppliedLocalChangeId = event.changeId;
            this.result.lastAppliedLocalChangeId = event.changeId;
        }

        this.localEventRevision = batch.revision;
    }

    // On interruption, replay into physical identities once and discard the target.
    public async incorporateInterruptedEvents(): Promise<void> {
        const batch = await this.localEvents.readBatchAfter(this.current);
        for (const event of batch.events) {
            const bound = bindLocalEvent(this.current, event, uuid);
            Object.assign(
                this.current,
                applyLocalEvent(this.current, bound, this.isProtectedPath)
            );
            this.current.lastAppliedLocalChangeId = event.changeId;
        }
    }
}
