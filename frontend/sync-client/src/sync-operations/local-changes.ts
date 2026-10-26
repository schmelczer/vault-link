/** Compatibility names for consumers outside sync-client. */
export {
    LocalEventType as LocalChangeType,
    type LocalEvent as LocalChange,
    getPendingLocalEvents as getUnappliedChanges,
    replayLocalEventIntoState as applyLocalChange,
    findUntrackedRemoteDocument
} from "./local-events";
