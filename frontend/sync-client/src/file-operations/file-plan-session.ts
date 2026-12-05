import type {
    DocumentId,
    RelativePath,
    StoredDatabase
} from "../persistence/database";
import { replayLocalEventIntoState } from "../sync-operations/local-events";
import type { LocalEventJournal } from "../sync-operations/local-event-journal";
import type { PlannedContentWrite } from "./file-plan-executor";

/**
 * Tracks one file manifest plan and the identities of files it has moved or written.
 * The accepted local-event revision stays fixed until mutations start. Afterward,
 * host events are incorporated into both states between documents before advancing it.
 * Events arriving inside a document operation invalidate captured paths. Completed
 * filesystem mutations remain available for the executor to save before retrying.
 */
export class FilePlanSession {
    public readonly affectedPaths = new Set<RelativePath>();
    private mutationsStarted = false;
    private acceptedLocalEventRevision: number;

    public constructor(
        public readonly current: StoredDatabase,
        public readonly planned: StoredDatabase,

        // Library content updates by document ID, with optional merge bases.
        public readonly plannedWrites: Partial<
            Record<DocumentId, PlannedContentWrite>
        >,

        // Host-reported creates, moves and deletes, including events arriving during execution.
        private readonly localEvents: LocalEventJournal,

        // Captured before preparing the target state and downloading its content.
        planningLocalEventRevision: number,

        private readonly isProtectedPath: (path: RelativePath) => boolean
    ) {
        this.acceptedLocalEventRevision = planningLocalEventRevision;
    }

    public get hasMutations(): boolean {
        return this.mutationsStarted;
    }

    public abortIfStale(): void {
        this.localEvents.assertRevision(this.acceptedLocalEventRevision);
    }

    public beforeFileMutation(): void {
        this.abortIfStale();
        this.mutationsStarted = true;
    }

    /** Update current and planned metadata for local filesystem changes that already happened. */
    public async incorporateLocalEvents(): Promise<void> {
        const batch = await this.localEvents.readBatchAfter(this.planned);
        if (!this.mutationsStarted) {
            this.abortIfStale();
        }

        for (const event of batch.events) {
            for (const state of [this.current, this.planned]) {
                replayLocalEventIntoState(state, event, this.isProtectedPath);
                state.lastAppliedLocalChangeId = event.changeId;
            }
        }

        this.acceptedLocalEventRevision = batch.revision;
    }
}
