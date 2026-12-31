import { documentEntries, type RelativePath } from "../domain";
import { SyncError } from "../errors/errors";
import type { FileListing } from "../file-operations/filesystem-operations";
import type { SyncJournal } from "../persistence/journal";
import {
    observedFile,
    withFile,
    withoutFile,
    type DocState,
    type DownloadedContent,
    type MaterializedFile,
    type PendingOperation
} from "../persistence/state";
import type { FileMatches, ScannedFile } from "./match-files";

interface ScanEvidence {
    verifyRemoval: FileListing["verifyRemoval"];
    isBlocked: (path: RelativePath) => boolean;
}

export function recordScan(
    journal: SyncJournal,
    { files, removed }: FileMatches,
    { verifyRemoval, isBlocked }: ScanEvidence,
    historyReset: boolean
): void {
    let latest = 0;
    for (const [id, doc] of documentEntries(journal.state.docs)) {
        latest = Math.max(latest, doc.changeGeneration ?? 0);

        if (doc.path === undefined) {
            journal.pruneDocument(id);
        }
    }

    // A possible replacement must upload before a deletion from the same scan.
    const generation = removed.size ? latest + 1 : latest;
    if (!Number.isSafeInteger(generation)) {
        throw SyncError.protocol("Local change counter exhausted", "manual");
    }

    for (const [id, doc] of removed) {
        if (doc.path !== undefined && doc.publicationId !== undefined) {
            verifyRemoval?.(doc.path, doc.publicationId);
        }

        journal.setDoc(id, {
            ...withoutFile(doc),
            changeGeneration: generation
        });
    }

    for (const [id, file] of files) {
        const doc = journal.state.docs[id] ?? {};
        const recovery = recoverWrite(
            journal.state.inFlight?.[id],
            doc,
            file,
            historyReset
        );
        if (recovery === undefined && unchanged(doc, file)) {
            continue;
        }

        const observed = observedFile(file.path, file.observedHash, file);
        const download = recovery === "preserve" ? undefined : recovery;
        const next = withFile(doc, observed, download);

        if (!download && generation && possibleReplacement(doc, file)) {
            next.changeGeneration = generation;
        }

        journal.setDoc(id, next);

        if (recovery === "preserve") {
            journal.fork(id);
        }
    }

    for (const [id, operation] of documentEntries(
        journal.state.inFlight ?? {}
    )) {
        if (operation.kind !== "write" && operation.kind !== "delete") {
            continue;
        }

        const doc = journal.state.docs[id];
        if (doc && (doc.path === undefined || !isBlocked(doc.path))) {
            journal.setOperation(id, undefined);
        }
    }
}

function unchanged(doc: DocState, file: ScannedFile): boolean {
    return (
        doc.discardedWriteHash === undefined &&
        doc.path === file.path &&
        doc.observedHash === file.observedHash &&
        doc.fingerprint === file.fingerprint &&
        doc.publicationId === file.publicationId &&
        (file.localId === undefined || doc.localId === file.localId)
    );
}

function possibleReplacement(doc: DocState, file: MaterializedFile): boolean {
    if (
        doc.localId !== undefined &&
        file.localId !== undefined &&
        doc.observedHash !== undefined
    ) {
        return doc.localId !== file.localId;
    }

    return (
        doc.publicationId !== file.publicationId ||
        doc.observedHash !== file.observedHash
    );
}

// A receipt proves a write was planned. Only matching bytes or a published
// file identity prove it finished. Keep an ambiguous edit as its own file.
function recoverWrite(
    operation: PendingOperation | undefined,
    doc: DocState,
    file: ScannedFile,
    historyReset: boolean
): DownloadedContent | "preserve" | undefined {
    if (operation?.kind !== "write") {
        return undefined;
    }

    const { observedHash, publicationId } = file;
    if (
        operation.resultHash === observedHash ||
        (publicationId !== undefined &&
            publicationId === operation.publicationId)
    ) {
        return operation;
    }

    if (doc.observedHash === undefined) {
        return "preserve";
    }

    if (historyReset) {
        return undefined;
    }

    if (
        doc.observedHash !== observedHash ||
        (doc.localId !== undefined &&
            file.localId !== undefined &&
            doc.localId !== file.localId)
    ) {
        return "preserve";
    }

    // Restoring the original bytes can change both the inode and its timestamp.
    const samePublication =
        publicationId !== undefined && publicationId === doc.publicationId;
    if (
        operation.publicationId !== undefined &&
        (file.rolledBack === operation.publicationId || samePublication)
    ) {
        return undefined;
    }

    const sameIdentity =
        doc.publicationId !== undefined
            ? samePublication
            : doc.localId !== undefined && doc.localId === file.localId;
    const sameRevision =
        doc.fingerprint !== undefined && doc.fingerprint === file.fingerprint;

    return sameIdentity && sameRevision ? undefined : "preserve";
}
