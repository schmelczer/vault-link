import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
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
    removeValidated,
    discardStagedFile,
    temporary,
    stageCopy,
    copyIfVacant,
    recoverCapture
} from "./staged-files";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const stagingName =
    /^\.vaultlink-(write|move|hold|origin)-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.tmp$/iu;

export async function readDirectoryAfterRecovery(
    directory: string,
    pendingMoves: ReadonlySet<string> | undefined,
    rollbacks: Map<string, string>,
    afterRecovery?: () => void
): Promise<string[]> {
    const names = await fs.promises.readdir(directory);
    const moves: { staged: string; id: string }[] = [];
    const writes: string[] = [];
    const captures = new Set<string>();

    for (const name of names) {
        const match = stagingName.exec(name);
        if (!match) {
            continue;
        }

        const [, operation, id] = match;
        assert(operation !== undefined && id !== undefined);

        if (pendingMoves?.has(id) === true) {
            continue;
        }

        const staged = path.join(directory, name);
        if (operation === "hold" || operation === "origin") {
            captures.add(id);
        } else if (operation.toLowerCase() === "move") {
            moves.push({ staged, id });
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
        if (publishedName(directory, id) === undefined) {
            await restoreMove(staged, id);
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
        if (stagingName.exec(name)?.[1] !== "write") {
            continue;
        }

        const staged = path.join(parent, name);
        if (sameFile(entry, entryAtSync(staged))) {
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
    ticket: string,
    recovering: boolean,
    verifyRoot: () => void,
    probes: NativeFileProbes
): Promise<boolean> {
    assert.match(ticket, uuid);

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
        return false;
    }

    assert(isIndependentFile(saved), `Invalid move receipt: ${receipt}`);

    const marker = temporary(parent, "write", ticket);

    if (!entryAtSync(marker) && !entryAtSync(source.absolute)) {
        const created = await copyIfVacant(
            receipt,
            target.absolute,
            (candidate, copied) => {
                if (!sameVersion(saved, entryAtSync(receipt))) {
                    throw SyncError.localChange(source.relative);
                }

                // A hard link retains the staged identity. An exclusive copy
                // receives a new one. Until recorded, keep the move receipt.
                if (copied) {
                    fs.unlinkSync(marker);
                }

                fs.writeFileSync(
                    marker,
                    [
                        identity(candidate),
                        path.basename(target.absolute),
                        revision(saved)
                    ].join("\0"),
                    {
                        flag: "wx",
                        mode: 0o600,
                        flush: true
                    }
                );

                flush(parent, true);
            }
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

export function finishMove(parent: string, ticket: string): void {
    assert.match(ticket, uuid);

    // A writer can retain an open handle to the original while the caller
    // commits its checkpoint. Leave both names for the recovery scan.
    if (
        entryAtSync(temporary(parent, "move", ticket)) &&
        publishedName(parent, ticket) === undefined
    ) {
        throw SyncError.localChange(parent);
    }

    for (const kind of ["move", "write"]) {
        fs.rmSync(temporary(parent, kind, ticket), { force: true });
    }

    flush(parent, true);
}

async function restoreMove(
    receipt: string,
    ticket: string,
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

function publishedName(parent: string, ticket: string): string | undefined {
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

    if (extra !== undefined || !saved || revision(saved) !== original) {
        return undefined;
    }

    if (
        name === undefined ||
        name.length === 0 ||
        name !== path.basename(name)
    ) {
        return undefined;
    }

    const current = entryAtSync(path.join(parent, name));
    return current && identity(current) === id ? name : undefined;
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
                removeValidated(source, before, digest);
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
