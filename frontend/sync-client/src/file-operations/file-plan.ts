import type { DocumentId, FileState } from "../persistence/database";
import type { HashedSnapshot } from "../snapshot";
import type { LocalChangesDuringReconciliation } from "../errors/errors";

export interface PlannedContentWrite {
    // Rebase edits made after planning against the observed local bytes.
    expected?: HashedSnapshot;
    replacement: HashedSnapshot;
    // Reconcile live edits against server inputs, not an already merged replacement.
    reconciliation?: { base?: HashedSnapshot; remote: HashedSnapshot };
}

export interface FilePlan {
    readonly target: FileState;
    readonly writes: Readonly<Partial<Record<DocumentId, PlannedContentWrite>>>;
    readonly localEventRevision: number;
}

export type FileExecutionResult =
    | { type: "complete"; files: FileState }
    | {
          type: "interrupted";
          files: FileState;
          error: LocalChangesDuringReconciliation;
      };
