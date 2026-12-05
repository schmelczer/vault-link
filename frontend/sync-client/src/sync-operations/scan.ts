import { v4 as uuid } from "uuid";
import type { FileApplication } from "../file-operations/file-application";
import type {
    Database,
    DocumentId,
    FileState,
    RelativePath
} from "../persistence/database";
import type { VaultSnapshot } from "../services/types/VaultSnapshot";
import {
    observeDiskInventory,
    type FileObservationPolicy
} from "./disk-inventory";
import {
    applyLocalEvent,
    bindLocalEvent,
    getPendingLocalEvents
} from "./local-events";
import { reconstructLocalFiles } from "./local-identities";
import type { LocalEventJournal } from "./local-event-journal";

export interface LocalScanResult {
    files: FileState;
    ignoredFiles: Set<RelativePath>;
    revision: number;
    eventCount: number;
}

/** Observe and reconstruct local files; the coordinator owns persistence. */
export class LocalFileScanner {
    public constructor(
        private readonly database: Pick<Database, "state">,
        private readonly localEvents: LocalEventJournal,
        private readonly files: Pick<FileApplication, "fs">,
        private readonly policy: FileObservationPolicy,
        private readonly createId: () => DocumentId = uuid
    ) {}

    public async scan(initial?: VaultSnapshot): Promise<LocalScanResult> {
        const { events, revision } = await this.localEvents.readSnapshot();
        let identities: FileState = this.database.state;
        for (const event of getPendingLocalEvents(identities, events)) {
            const bound = bindLocalEvent(
                identities,
                event,
                this.createId,
                initial?.fileManifest.entries
            );
            identities = applyLocalEvent(identities, bound, (path) =>
                this.policy.isIgnored(path)
            );
            identities.lastAppliedLocalChangeId = event.changeId;
        }

        const inventory = await observeDiskInventory(
            this.files.fs,
            Object.values(identities.actualFileManifest),
            this.policy
        );
        const observed = reconstructLocalFiles(
            identities,
            inventory,
            (path) => this.policy.isIgnored(path),
            this.createId,
            initial?.fileManifest.entries
        );

        this.localEvents.assertRevision(revision);
        return {
            files: observed,
            ignoredFiles: new Set(inventory.ignoredFiles),
            revision,
            eventCount: events.length
        };
    }

    /** Consume notifications only after their reconstructed identities have been saved. */
    public acknowledgeScan(result: LocalScanResult): void {
        this.localEvents.entries.splice(0, result.eventCount);
        this.localEvents.assertRevision(result.revision);
    }
}
