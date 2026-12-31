import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { SyncError } from "sync-client";
import {
    parsePublicationId,
    type RequestId,
    type PublicationId
} from "sync-client/host";
import { parseRecoveryId, type RecoveryId } from "../src/domain";
import {
    entryAtSync,
    flush,
    hasCode,
    isIndependentFile,
    sameFile,
    sameVersion,
    type VaultPath
} from "./fs-utils";

export interface NativeFileProbes {
    checkpoint?: (label: string) => void;
    write?: typeof fs.writeFileSync;
    unsupported?: (relative: string) => void;
    skipped?: (relative: string) => void;
}

export function identity(entry: fs.BigIntStats): PublicationId {
    return parsePublicationId(`${entry.dev}:${entry.ino}:${entry.birthtimeNs}`);
}

export function hashFile(absolute: string): string {
    const fd = fs.openSync(
        absolute,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    );

    try {
        assert(isIndependentFile(fs.fstatSync(fd, { bigint: true })));

        const hash = createHash("sha256");
        const buffer = Buffer.allocUnsafe(64 * 1024);

        for (;;) {
            const size = fs.readSync(fd, buffer);
            if (!size) {
                return hash.digest("hex");
            }

            hash.update(buffer.subarray(0, size));
        }
    } finally {
        fs.closeSync(fd);
    }
}

export function discardStagedFile(staged: string): void {
    const entry = entryAtSync(staged);
    assert(
        entry && isIndependentFile(entry),
        `Unexpected staging entry: ${staged}`
    );

    fs.unlinkSync(staged);
}

export function temporary(
    parent: string,
    ...[kind, id]:
        | [kind: "hold" | "origin", id: RecoveryId]
        | [kind: "move" | "write", id: RequestId]
        | [kind: "write", id: RecoveryId]
): string {
    return path.join(parent, `.vaultlink-${kind}-${id}.tmp`);
}

// Never rename over a reservation. Another writer can save to that name
// between the last identity check and rename, even on a single-threaded host.
export function publishIfVacant(
    staged: string,
    target: string,
    copied?: (entry: fs.BigIntStats) => void
): boolean {
    try {
        fs.linkSync(staged, target);
    } catch (error) {
        if (hasCode(error, "EEXIST")) {
            return false;
        }

        if (!hasCode(error, "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS")) {
            throw error;
        }

        if (!copyExclusive(staged, target, copied)) {
            return false;
        }
    }

    fs.unlinkSync(staged);
    return true;
}

export function copyExclusive(
    staged: string,
    target: string,
    copied?: (entry: fs.BigIntStats) => void
): boolean {
    const source = entryAtSync(staged);
    assert(source && isIndependentFile(source));

    try {
        fs.copyFileSync(staged, target, fs.constants.COPYFILE_EXCL);
    } catch (failure) {
        if (hasCode(failure, "EEXIST")) {
            return false;
        }

        throw failure;
    }

    const published = entryAtSync(target);
    if (
        !published ||
        !isIndependentFile(published) ||
        hashFile(target) !== hashFile(staged)
    ) {
        throw SyncError.localChange(target);
    }

    flush(target);
    copied?.(published);

    // Flushing a copy and recording move evidence can both take time.
    // In recovery the source may be the only copy of a displaced edit.
    if (
        !sameVersion(source, entryAtSync(staged)) ||
        !sameVersion(published, entryAtSync(target)) ||
        hashFile(target) !== hashFile(staged)
    ) {
        throw SyncError.localChange(target);
    }

    return true;
}

export async function stageCopy(
    saved: string,
    parent: string
): Promise<string> {
    const staged = temporary(parent, "write", parseRecoveryId(randomUUID()));
    await fs.promises.copyFile(
        saved,
        staged,
        fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE
    );

    try {
        flush(staged);
        return staged;
    } catch (error) {
        fs.rmSync(staged, { force: true });
        throw error;
    }
}

export async function copyIfVacant(
    saved: string,
    target: string,
    beforePublish?: (candidate: fs.BigIntStats, copied: boolean) => void
): Promise<fs.BigIntStats | undefined> {
    const staged = await stageCopy(saved, path.dirname(target));

    try {
        let candidate = fs.lstatSync(staged, { bigint: true });
        beforePublish?.(candidate, false);

        if (
            !publishIfVacant(staged, target, (entry) => {
                candidate = entry;
                beforePublish?.(entry, true);
            })
        ) {
            return undefined;
        }

        const published = entryAtSync(target);
        return published && identity(candidate) === identity(published)
            ? published
            : undefined;
    } finally {
        fs.rmSync(staged, { force: true });
    }
}

// The last check must examine the inode we actually displaced. Keep it recoverable
// through a crash, and never overwrite a new occupant while restoring a lost race.
export function capture(
    file: VaultPath,
    before: fs.BigIntStats,
    digest: string,
    replacement?: {
        identity: PublicationId;
        hash: string;
        install: () => void;
        restored: (id: PublicationId) => void;
    },
    probes?: NativeFileProbes
): void {
    const directory = path.dirname(file.absolute);
    const id = parseRecoveryId(randomUUID());
    const held = temporary(directory, "hold", id);
    const marker = temporary(directory, "origin", id);

    fs.writeFileSync(
        marker,
        JSON.stringify([
            path.basename(file.absolute),
            digest,
            replacement?.identity,
            replacement?.hash
        ]),
        {
            flag: "wx",
            mode: 0o600,
            flush: true
        }
    );
    flush(directory, true);

    try {
        fs.renameSync(file.absolute, held);
        probes?.checkpoint?.(
            `native:held-${replacement ? "replace" : "unlink"}:${file.relative}`
        );

        const captured = entryAtSync(held);

        if (
            !captured ||
            !isIndependentFile(captured) ||
            !sameFile(before, captured) ||
            hashFile(held) !== digest
        ) {
            throw SyncError.localChange(file.relative);
        }

        replacement?.install();
        flush(directory, true);

        // Coarse timestamps can hide an equal-length write through an open
        // handle to the displaced file while the replacement is published.
        if (
            hashFile(held) !== digest ||
            !sameVersion(captured, entryAtSync(held))
        ) {
            throw SyncError.localChange(file.relative);
        }

        fs.unlinkSync(held);
        flush(directory, true);
        fs.unlinkSync(marker);
        flush(directory, true);
    } catch (error) {
        const rollback = recoverCapture(directory, id);

        if (rollback && rollback.stagedId === replacement?.identity) {
            replacement.restored(rollback.restoredId);
        }

        throw error;
    }
}

export function recoverCapture(
    directory: string,
    id: RecoveryId
): { stagedId: PublicationId; restoredId: PublicationId } | undefined {
    const held = temporary(directory, "hold", id);
    const marker = temporary(directory, "origin", id);
    const entry = entryAtSync(held);
    const rollback: {
        copied?: { stagedId: PublicationId; restoredId: PublicationId };
    } = {};

    if (entry) {
        const meta = entryAtSync(marker);
        assert(
            meta && isIndependentFile(meta) && meta.size < 4096n,
            "Invalid recovery marker"
        );
        const data: unknown = JSON.parse(fs.readFileSync(marker, "utf8"));
        assert(Array.isArray(data));
        const values: unknown[] = data;
        const [name, digest, replacement, intendedHash] = values;

        assert(
            typeof name === "string" &&
                name &&
                name !== "." &&
                name !== ".." &&
                name === path.basename(name)
        );
        const target = path.join(directory, name);
        const current = entryAtSync(target);
        const sibling = path.join(
            directory,
            "recovered-" + id + path.extname(name).slice(0, 32)
        );

        if (sameFile(current, entry) || sameFile(entryAtSync(sibling), entry)) {
            fs.unlinkSync(held);
        } else if (
            current &&
            isIndependentFile(current) &&
            // An exclusive copy gets a new inode. A crash can predate its
            // receipt, so confirm the intended bytes before retiring the base.
            (typeof intendedHash === "string"
                ? hashFile(target) === intendedHash
                : identity(current) === replacement) &&
            hashFile(held) === digest &&
            sameVersion(current, entryAtSync(target)) &&
            sameVersion(entry, entryAtSync(held))
        ) {
            discardStagedFile(held);
        } else {
            assert(isIndependentFile(entry));

            // Only a verified restoration to the original name can explain
            // an identity change. A recovered sibling is a separate file.
            const restored = publishIfVacant(held, target, (copy) => {
                if (
                    typeof replacement === "string" &&
                    hashFile(target) === digest
                ) {
                    rollback.copied = {
                        stagedId: parsePublicationId(replacement),
                        restoredId: identity(copy)
                    };
                }
            });

            if (!restored && !publishIfVacant(held, sibling)) {
                throw new Error("Recovery path occupied: " + sibling);
            }
        }

        flush(directory, true);
    }

    fs.rmSync(marker, { force: true });
    flush(directory, true);

    return rollback.copied;
}
