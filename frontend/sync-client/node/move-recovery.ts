import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
    parseRequestId,
    type RequestId,
    type PublicationId
} from "sync-client/host";
import { parseRecoveryId, type RecoveryId } from "../src/domain";
import { SyncError } from "sync-client";
import {
    entryAtSync,
    flush,
    hasCode,
    isIndependentFile,
    sameFile,
    sameVersion,
    type VaultPath
} from "./fs-utils";
import {
    type NativeFileProbes,
    identity,
    hashFile,
    capture,
    discardStagedFile,
    temporary,
    stageCopy,
    copyExclusive,
    copyIfVacant,
    recoverCapture
} from "./staged-files";

const stagingName =
    /^\.vaultlink-(write|move|hold|origin)-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.tmp$/iu;

export async function readDirectoryAfterRecovery(
    directory: string,
    pendingMoves: ReadonlySet<RequestId> | undefined,
    rollbacks: Map<PublicationId, PublicationId>,
    afterRecovery?: () => void
): Promise<string[]> {
    const names = await fs.promises.readdir(directory);
    const moves: { staged: string; id: RequestId }[] = [];
    const writes: string[] = [];
    const captures = new Set<RecoveryId>();

    for (const name of names) {
        const match = stagingName.exec(name);
        if (!match) {
            continue;
        }

        const [, kind, id] = match;
        assert(kind !== undefined && id !== undefined);

        const operation = kind.toLowerCase();

        if (operation === "hold" || operation === "origin") {
            captures.add(parseRecoveryId(id));
            continue;
        }

        const ticket = parseRequestId(id);
        if (pendingMoves?.has(ticket) === true) {
            continue;
        }

        const staged = path.join(directory, name);
        if (operation === "move") {
            moves.push({ staged, id: ticket });
        } else {
            writes.push(staged);
        }
    }

    if (!moves.length && !writes.length && !captures.size) {
        return names;
    }

    // A process can stop between linking a complete file and unlinking
    // its staging name. Recover those links before validating move copies.
    for (const staged of writes) {
        const entry = entryAtSync(staged);
        if (entry?.isFile() === true && entry.nlink === 2n) {
            fs.unlinkSync(staged);
        }
    }

    for (const id of captures) {
        const rollback = recoverCapture(directory, id);
        if (rollback) {
            rollbacks.set(rollback.restoredId, rollback.stagedId);
        }
    }

    // A move can depend on a write marker to prove publication.
    for (const { staged, id } of moves) {
        const published = publishedName(directory, id);
        if (published === undefined) {
            await restoreMove(staged, id);
        } else if (
            sameFile(
                entryAtSync(staged),
                entryAtSync(path.join(directory, published))
            )
        ) {
            // Interrupted between linking the original and installing its backup.
            fs.unlinkSync(staged);
        } else {
            discardStagedFile(staged);
        }
    }

    for (const staged of writes) {
        if (entryAtSync(staged)) {
            discardStagedFile(staged);
        }
    }

    flush(directory, true);
    afterRecovery?.();
    return fs.promises.readdir(directory);
}

// Journaled moves are recovered before the first directory scan.
export function recoverStagedLink(
    target: string,
    entry: fs.BigIntStats
): boolean {
    const parent = path.dirname(target);

    for (const name of fs.readdirSync(parent)) {
        const match = stagingName.exec(name);
        const kind = match?.[1];
        const ticket = match?.[2];
        if (kind !== "write" && kind !== "move") {
            continue;
        }

        const staged = path.join(parent, name);
        if (sameFile(entry, entryAtSync(staged))) {
            if (
                kind === "move" &&
                (ticket === undefined ||
                    publishedName(parent, parseRequestId(ticket)) !==
                        path.basename(target))
            ) {
                continue;
            }

            fs.unlinkSync(staged);
            flush(parent, true);
            return true;
        }
    }

    return false;
}

export async function moveFile(
    source: VaultPath,
    target: VaultPath,
    ticket: RequestId,
    recovering: boolean,
    verifyRoot: () => void,
    probes: NativeFileProbes
): Promise<boolean> {
    parseRequestId(ticket);

    const parent = path.dirname(target.absolute);
    const receipt = temporary(parent, "move", ticket);

    const checkpoint = (phase: string): void =>
        probes.checkpoint?.(
            `native:${phase}:${source.relative}->${target.relative}`
        );

    if (!recovering) {
        if (entryAtSync(target.absolute) || entryAtSync(receipt)) {
            throw SyncError.localChange(target.relative);
        }

        await stageMove(source, receipt, verifyRoot, checkpoint);
        checkpoint("unlinked");
    }

    const saved = entryAtSync(receipt);
    if (!saved) {
        return (
            recovering &&
            publishedName(parent, ticket) === path.basename(target.absolute)
        );
    }

    assert(isIndependentFile(saved), `Invalid move receipt: ${receipt}`);

    const marker = temporary(parent, "write", ticket);

    if (!entryAtSync(marker) && !entryAtSync(source.absolute)) {
        const created = await publishMove(
            receipt,
            marker,
            saved,
            target,
            checkpoint
        );

        if (created) {
            flush(parent, true);
            checkpoint("copied");
        }
    }

    if (publishedName(parent, ticket) === path.basename(target.absolute)) {
        return true;
    }

    await restoreMove(receipt, ticket, target.absolute);
    return false;
}

export function finishMove(parent: string, ticket: RequestId): void {
    parseRequestId(ticket);

    // Keep the backup if a different writer replaced the destination
    // while the caller was committing its checkpoint.
    if (
        entryAtSync(temporary(parent, "move", ticket)) &&
        publishedName(parent, ticket) === undefined
    ) {
        throw SyncError.localChange(parent);
    }

    for (const kind of ["move", "write"] as const) {
        fs.rmSync(temporary(parent, kind, ticket), { force: true });
    }

    flush(parent, true);
}

// Publish the captured inode itself so writers with an open descriptor
// keep editing the visible file. Keep an independent recovery copy until
// the journal commits, in case another writer replaces the destination.
async function publishMove(
    receipt: string,
    marker: string,
    saved: fs.BigIntStats,
    target: VaultPath,
    checkpoint: (phase: string) => void
): Promise<boolean> {
    const parent = path.dirname(receipt);
    const backup = await stageCopy(receipt, parent);

    function record(candidate: fs.BigIntStats, original: string): void {
        fs.writeFileSync(
            marker,
            [
                identity(candidate),
                path.basename(target.absolute),
                original
            ].join("\0"),
            { flag: "wx", mode: 0o600, flush: true }
        );
        flush(parent, true);
    }

    try {
        if (!sameVersion(saved, entryAtSync(receipt))) {
            throw SyncError.localChange(target.relative);
        }

        const copy = fs.lstatSync(backup, { bigint: true });
        record(saved, linkedRevision(copy));

        try {
            fs.linkSync(receipt, target.absolute);
        } catch (error) {
            if (hasCode(error, "EEXIST")) {
                return false;
            }

            if (!hasCode(error, "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS")) {
                throw error;
            }

            // Volumes without hard links require an exclusive copy. Keep
            // the original receipt and verify it through acknowledgement.
            fs.unlinkSync(marker);

            return copyExclusive(backup, target.absolute, (published) => {
                if (!sameVersion(saved, entryAtSync(receipt))) {
                    throw SyncError.localChange(target.relative);
                }

                record(published, revision(saved));
            });
        }

        checkpoint("linked");

        if (
            !sameFile(saved, entryAtSync(target.absolute)) ||
            !sameFile(saved, entryAtSync(receipt))
        ) {
            throw SyncError.localChange(target.relative);
        }

        flush(parent, true);
        fs.renameSync(backup, receipt);
        return true;
    } finally {
        fs.rmSync(backup, { force: true });
    }
}

async function restoreMove(
    receipt: string,
    ticket: RequestId,
    destination = ""
): Promise<void> {
    const parent = path.dirname(receipt);
    const extension = path.extname(destination).slice(0, 32);
    const target = path.join(parent, `recovered-${ticket}${extension}`);
    const saved = entryAtSync(receipt);

    assert(
        saved && isIndependentFile(saved),
        `Invalid move receipt: ${receipt}`
    );

    // A previous attempt may have copied the bytes but not removed the receipt.
    let copy = entryAtSync(target);

    if (!copy) {
        copy = await copyIfVacant(receipt, target);
    } else if (
        !isIndependentFile(copy) ||
        hashFile(receipt) !== hashFile(target)
    ) {
        throw Error(
            `Recovery conflict: ${target} is occupied. Move it aside to recover ${receipt}.`
        );
    }

    flush(parent, true);

    if (
        !copy ||
        !sameVersion(copy, entryAtSync(target)) ||
        !sameVersion(saved, entryAtSync(receipt))
    ) {
        throw SyncError.localChange(target);
    }

    fs.unlinkSync(receipt);
    flush(parent, true);
}

function revision(entry: fs.BigIntStats): string {
    return [identity(entry), entry.size, entry.ctimeNs, entry.mtimeNs].join(
        ":"
    );
}

// Installing the backup changes ctime. Its identity, size and mtime
// survive the rename and distinguish this marker from copy publications.
function linkedRevision(entry: fs.BigIntStats): string {
    return ["linked", identity(entry), entry.size, entry.mtimeNs].join(":");
}

function publishedName(parent: string, ticket: RequestId): string | undefined {
    // A write temporary named with the ticket records the published file's identity and basename.
    const marker = temporary(parent, "write", ticket);
    const stat = entryAtSync(marker);

    if (!stat || !isIndependentFile(stat) || stat.size > 4096n) {
        return undefined;
    }

    const [id, name, original, extra] = fs
        .readFileSync(marker, "utf8")
        .split("\0");
    const saved = entryAtSync(temporary(parent, "move", ticket));

    if (
        extra !== undefined ||
        original === undefined ||
        name === undefined ||
        name.length === 0 ||
        name !== path.basename(name)
    ) {
        return undefined;
    }

    const current = entryAtSync(path.join(parent, name));
    if (!current || identity(current) !== id) {
        return undefined;
    }

    if (original.startsWith("linked:")) {
        // Recovery may already have removed a second link to the visible
        // file. Otherwise require the independent backup we staged.
        return !saved ||
            sameFile(saved, current) ||
            linkedRevision(saved) === original
            ? name
            : undefined;
    }

    return saved && revision(saved) === original ? name : undefined;
}

async function stageMove(
    source: VaultPath,
    receipt: string,
    verifyRoot: () => void,
    checkpoint: (phase: string) => void
): Promise<void> {
    const parent = path.dirname(receipt);
    const before = entryAtSync(source.absolute);

    if (!before || !isIndependentFile(before)) {
        throw SyncError.localChange(source.relative);
    }

    checkpoint("move-staged");
    verifyRoot();

    if (!sameVersion(before, entryAtSync(source.absolute))) {
        throw SyncError.localChange(source.relative);
    }

    checkpoint("validated-move");

    // Capture the actual source, including any edit made after validation.
    // A cross-volume move must copy first and verify the displaced bytes.
    try {
        fs.renameSync(source.absolute, receipt);
    } catch (error) {
        if (!hasCode(error, "EXDEV")) {
            throw error;
        }

        const staged = await stageCopy(source.absolute, parent);
        try {
            const digest = hashFile(staged);
            verifyRoot();

            if (!sameVersion(before, entryAtSync(source.absolute))) {
                throw SyncError.localChange(source.relative);
            }

            fs.renameSync(staged, receipt);
            flush(parent, true);

            try {
                capture(source, before, digest);
            } catch (failure) {
                if (
                    SyncError.isLocalChange(failure) &&
                    entryAtSync(source.absolute)
                ) {
                    discardStagedFile(receipt);
                }

                throw failure;
            }
        } finally {
            fs.rmSync(staged, { force: true });
        }
    }

    flush(parent, true);
    flush(path.dirname(source.absolute), true);
}
