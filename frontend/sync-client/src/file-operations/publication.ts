import type { DocumentId } from "../domain";
import { SyncError } from "../errors/errors";
import type { FileBatch } from "./file-apply";
import {
    observedFile,
    withFile,
    type DownloadedContent
} from "../persistence/state";
import type { PlannedContentWrite } from "../sync-operations/content";
import { createParentDirectory, type Destination } from "./file-paths";
import type {
    FileStat,
    FileSystemOperations,
    RecordPublication
} from "./filesystem-operations";
import { deferStorageError } from "./storage-errors";

type Replacement = Extract<PlannedContentWrite, { kind: "replace" }>;

export async function publishContent(
    { context: { fs }, journal, files }: FileBatch,
    id: DocumentId,
    destination: Destination,
    write: Replacement,
    content: DownloadedContent
): Promise<boolean> {
    const { path } = destination;
    const before = journal.state.docs[id] ?? {};
    const creating = before.observedHash === undefined;

    await journal.beginFile(id, { kind: "write", path, ...content });

    // Keep metadata errors distinct from a full disk during the file write.
    const record: RecordPublication = async (publicationId, outcome) => {
        try {
            await journal.recordPublication(id, publicationId, outcome);
        } catch (cause) {
            throw new Error(`Could not record the write to “${path}”`, {
                cause
            });
        }
    };

    let attempted = false;
    let committed: FileStat | undefined = undefined;

    try {
        if (creating) {
            await createParentDirectory(fs, path);
        }

        attempted = true;
        committed = await writeFile(fs, destination, write, record);
    } catch (error) {
        const receipt = journal.state.inFlight?.[id];
        const staged =
            receipt?.kind === "write" && receipt.publicationId !== undefined;

        if (receipt && !staged && !creating && SyncError.isLocalChange(error)) {
            await journal.finishFile(id, before);
            throw error;
        }

        // A write can fail after becoming visible. Keep its receipt unless
        // the old file is intact or we never reached the write.
        deferStorageError(files, error, path);

        if (
            !attempted ||
            (receipt &&
                !staged &&
                before.fingerprint !== undefined &&
                (await fs.stat(path))?.fingerprint === before.fingerprint)
        ) {
            await journal.finishFile(id, journal.state.docs[id]);
        }

        return false;
    }

    const receipt = journal.state.inFlight?.[id];
    if (!receipt) {
        // The adapter already confirmed the publication through record().
        return true;
    }

    const file = observedFile(path, content.resultHash, committed ?? {});
    if (receipt.kind === "write" && receipt.publicationId !== undefined) {
        file.publicationId = receipt.publicationId;
    }

    // A later stat can supply the stable ID, but may describe a newer edit.
    if (creating && file.localId === undefined) {
        const created = await fs.stat(path);
        if (created?.localId !== undefined) {
            file.localId = created.localId;
        }
    }

    await journal.finishFile(id, withFile(before, file, content));

    return true;
}

async function writeFile(
    fs: FileSystemOperations,
    { path, folders }: Destination,
    { expected, replacement }: Replacement,
    record: RecordPublication
): Promise<FileStat | undefined> {
    if ("publish" in replacement) {
        await replacement.publish(path, expected?.hash, record);
        return undefined;
    }

    const committed = await fs.writeIfUnchanged(
        path,
        expected?.content,
        { content: replacement.content },
        folders,
        record
    );

    return committed ?? undefined;
}
