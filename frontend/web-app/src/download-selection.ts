import { Zip, ZipPassThrough } from "fflate";
import { basename, downloadFile } from "./files";
import type { Entry, Vault } from "./storage";

export async function downloadSelection(
    db: Vault,
    files: Entry[]
): Promise<void> {
    const parts: BlobPart[] = [];

    const zip = new Zip((error, chunk) => {
        if (error) {
            throw error;
        }

        parts.push(new Uint8Array(chunk));
    });

    for (const file of files) {
        const snapshot = await db.snapshot(file.id);

        if (
            !snapshot ||
            snapshot.entry.revision !== file.revision ||
            snapshot.entry.path !== file.path
        ) {
            throw new Error("The selection changed. Please try again.");
        }

        if (files.length === 1) {
            downloadFile(file.path, snapshot.blob);
            return;
        }

        const stream = new ZipPassThrough(basename(file.path));
        zip.add(stream);

        const reader = snapshot.blob.stream().getReader();

        for (;;) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            stream.push(value);
        }

        stream.push(new Uint8Array(), true);
    }

    zip.end();
    downloadFile("VaultLink.zip", new Blob(parts, { type: "application/zip" }));
}
