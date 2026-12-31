import {
    type ContentHash,
    type RecoveryId,
    isRecoveryId,
    parseRecoveryId,
    type RelativePath,
    isLocalPath,
    isContentHash,
    parseRelativePath
} from "../domain";
import { INTERNAL_DIRECTORY } from "../consts";
import { SyncError } from "../errors/errors";
import { hash, tryDecodeText } from "../utils/content-utils";
import type { FileSystemOperations } from "./filesystem-operations";
import { validatePath } from "./local-paths";
import { inspectFile, type StagedFile } from "./streams";

export interface RecoveryEntry {
    id: RecoveryId;
    path: RelativePath;
    reason: "replace" | "delete";
    timestamp: number;
    hash: ContentHash;
}

export interface RecoveryWarning {
    code:
        | "missingRecoveryIndex"
        | "incompleteRecoveryEntry"
        | "unreadableRecoveryEntry";
    path: string;
}

export interface RecoveryBin {
    save: (entry: RecoveryEntry, operation?: string) => Promise<void>;
    list: (
        warn?: (warning: RecoveryWarning) => void
    ) => Promise<RecoveryEntry[]>;
    read: (id: RecoveryId) => Promise<Uint8Array | undefined>;
    stage?: (id: RecoveryId) => Promise<StagedFile | undefined>;
}

const folder = INTERNAL_DIRECTORY + "/recovery";

export async function archiveFile(
    fs: FileSystemOperations,
    path: RelativePath,
    reason: RecoveryEntry["reason"],
    digest: ContentHash,
    operation: string
): Promise<void> {
    await fs.recovery?.save(
        {
            id: parseRecoveryId(crypto.randomUUID()),
            path,
            timestamp: Date.now(),
            reason,
            hash: digest
        },
        operation
    );
}

export async function restoreCopy(
    fs: FileSystemOperations,
    id: RecoveryId
): Promise<RelativePath> {
    const entry = (await fs.recovery?.list())?.find((item) => item.id === id);
    if (!entry || !isRecoveryId(id)) {
        throw new Error("Recovery entry unavailable");
    }

    const extension = /\.[^./]{1,32}$/u.exec(entry.path)?.[0] ?? "";
    const path = parseRelativePath(
        "recovered-" + crypto.randomUUID() + extension
    );
    validatePath(path);

    const staged = await fs.recovery?.stage?.(id);
    if (staged) {
        try {
            if (staged.hash !== entry.hash) {
                throw new Error("Recovery copy is missing or damaged");
            }

            await staged.publish(path, undefined);
            return path;
        } finally {
            staged.dispose();
        }
    }

    const bytes = await fs.recovery?.read(id);
    if (!bytes || (await hash(bytes)) !== entry.hash) {
        throw new Error("Recovery copy is missing or damaged");
    }

    await fs.writeIfUnchanged(path, undefined, { content: bytes });

    return path;
}

export function fileRecovery(
    fs: Pick<
        FileSystemOperations,
        | "stat"
        | "read"
        | "streams"
        | "listFilesRecursively"
        | "writeIfUnchanged"
        | "createDirectory"
    >,
    copy?: (
        source: string,
        target: string,
        digest: ContentHash
    ) => Promise<void>
): RecoveryBin {
    return {
        save: async (original, operation): Promise<void> => {
            // Choose the same slot across retries and process restarts.
            // A prior copy only counts after rechecking both files.
            const entry =
                operation === undefined
                    ? original
                    : {
                          ...original,
                          id: await recoveryId(original, operation)
                      };
            const prefix = recoveryPath(entry.id);
            await fs.createDirectory(folder);

            const existing = await inspectFile(fs, prefix + ".data");
            if (existing && existing.hash !== entry.hash) {
                throw new Error("Could not verify the recovery copy");
            }

            const prior = await fs.read(prefix + ".json");
            if (prior) {
                const saved: unknown = JSON.parse(
                    tryDecodeText(prior.content) ?? "null"
                );
                if (
                    !existing ||
                    !validEntry(saved) ||
                    saved.id !== entry.id ||
                    saved.hash !== entry.hash ||
                    saved.path !== entry.path ||
                    saved.reason !== entry.reason
                ) {
                    throw new Error("Could not verify the recovery index");
                }

                return;
            }

            // Publish the index entry last. A partial backup must never be
            // offered for restore or allow the destructive operation to start.
            if (!existing && copy) {
                await copy(entry.path, prefix + ".data", entry.hash);
            } else if (!existing) {
                const file = await fs.read(entry.path);
                if (!file || (await hash(file.content)) !== entry.hash) {
                    throw SyncError.localChange(entry.path);
                }

                await fs.writeIfUnchanged(prefix + ".data", undefined, file);

                const saved = await fs.read(prefix + ".data");
                if (!saved || (await hash(saved.content)) !== entry.hash) {
                    throw new Error("Could not verify the recovery copy");
                }
            }

            const metadata = JSON.stringify(entry);
            await fs.writeIfUnchanged(prefix + ".json", undefined, {
                content: new TextEncoder().encode(metadata)
            });

            const index = await fs.read(prefix + ".json");
            if (!index || tryDecodeText(index.content) !== metadata) {
                throw new Error("Could not verify the recovery index");
            }
        },
        list: async (warn): Promise<RecoveryEntry[]> => {
            if (!(await fs.stat(folder))) {
                return [];
            }

            const entries: RecoveryEntry[] = [];
            const { files } = await fs.listFilesRecursively({
                root: folder,
                readOnly: true
            });

            const names = new Set(files.map((file) => file.path));

            for (const path of names) {
                if (
                    path.endsWith(".data") &&
                    !names.has(path.slice(0, -5) + ".json")
                ) {
                    warn?.({ code: "missingRecoveryIndex", path });
                }

                if (!path.endsWith(".json")) {
                    continue;
                }

                // An interrupted index write affects only this backup. Never
                // rewrite it or hide unrelated copies during a read-only check.
                try {
                    const file = await fs.read(path);
                    const text = file && tryDecodeText(file.content);
                    const entry: unknown =
                        text === undefined ? undefined : JSON.parse(text);

                    if (
                        !validEntry(entry) ||
                        recoveryPath(entry.id) + ".json" !== path ||
                        !names.has(recoveryPath(entry.id) + ".data")
                    ) {
                        warn?.({ code: "incompleteRecoveryEntry", path });
                        continue;
                    }

                    entries.push(entry);
                } catch {
                    warn?.({ code: "unreadableRecoveryEntry", path });
                }
            }

            return entries;
        },
        read: async (id) =>
            (await fs.read(recoveryPath(id) + ".data"))?.content,
        stage: async (id): Promise<StagedFile | undefined> => {
            // CLI reads are bounded by the text merge limit. Stream binary
            // copies through the same verified staging path as downloads.
            const { streams } = fs;
            if (!streams) {
                return undefined;
            }

            const source = await streams.inspect(recoveryPath(id) + ".data");
            if (!source) {
                throw new Error("Recovery copy is missing or damaged");
            }

            return streams.stage(
                async (consume) =>
                    source.pump(async (chunk) => {
                        consume(chunk);
                    }),
                source.size
            );
        }
    };
}

async function recoveryId(
    { path, reason, hash: digest }: RecoveryEntry,
    operation: string
): Promise<RecoveryId> {
    const key = JSON.stringify([operation, path, reason, digest]);
    const hex = await hash(new TextEncoder().encode(key));

    return parseRecoveryId(
        [
            hex.slice(0, 8),
            hex.slice(8, 12),
            hex.slice(12, 16),
            hex.slice(16, 20),
            hex.slice(20, 32)
        ].join("-")
    );
}

function recoveryPath(id: RecoveryId): string {
    if (!isRecoveryId(id)) {
        throw new Error("Invalid recovery ID");
    }

    return folder + "/" + id;
}

function validEntry(entry: unknown): entry is RecoveryEntry {
    return (
        typeof entry === "object" &&
        entry !== null &&
        "id" in entry &&
        typeof entry.id === "string" &&
        isRecoveryId(entry.id) &&
        "path" in entry &&
        isLocalPath(entry.path) &&
        "timestamp" in entry &&
        typeof entry.timestamp === "number" &&
        "hash" in entry &&
        isContentHash(entry.hash) &&
        "reason" in entry &&
        (entry.reason === "replace" || entry.reason === "delete")
    );
}
