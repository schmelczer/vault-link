import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
    LocalChangesDuringReconciliation,
    type RecordPublication
} from "sync-client";
import {
    entryAtSync,
    flush,
    hasCode,
    isIndependentFile,
    sameFile,
    sameVersion,
    type VaultPath
} from "./fs-utils";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const stagingName =
    /^\.vaultlink-(write|move)-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.tmp$/iu;

export interface NativeFileProbes {
    checkpoint?: (label: string) => void;
    write?: typeof fs.writeFileSync;
    unsupported?: (relative: string) => void;
}

export interface WriteCondition {
    expected: Uint8Array | undefined;
    recordPublication?: RecordPublication | undefined;
}

type DestinationRequirement = "absent" | "present" | "either";

export async function readDirectoryAfterRecovery(
    directory: string
): Promise<string[]> {
    const names = await fs.promises.readdir(directory);
    const moves: { staged: string; id: string }[] = [];
    const writes: string[] = [];

    for (const name of names) {
        const match = stagingName.exec(name);
        if (!match) {
            continue;
        }

        const [, operation, id] = match;
        assert(operation !== undefined && id !== undefined);

        const staged = path.join(directory, name);
        if (operation.toLowerCase() === "move") {
            moves.push({ staged, id });
        } else {
            writes.push(staged);
        }
    }

    if (!moves.length && !writes.length) {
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
    return fs.promises.readdir(directory);
}

export async function replaceFile(
    file: VaultPath,
    content: Uint8Array | string,
    probes: NativeFileProbes,
    condition?: WriteCondition
): Promise<void> {
    const requirement = condition
        ? requiredDestination(condition.expected)
        : "either";
    const before = checkDestination(file, requirement);
    const parent = path.dirname(file.absolute);
    const staged = temporary(parent, "write", randomUUID());
    const fd = fs.openSync(staged, "wx", 0o600);

    try {
        try {
            probes.checkpoint?.(`native:staging:${file.relative}`);
            (probes.write ?? fs.writeFileSync)(fd, content);
            syncStagedFile(fd, before);
        } finally {
            fs.closeSync(fd);
        }

        const expected =
            condition?.expected === undefined
                ? undefined
                : createHash("sha256").update(condition.expected).digest("hex");

        await publish(
            file,
            staged,
            before,
            expected,
            condition?.recordPublication
        );
        probes.checkpoint?.(`native:published:${file.relative}`);
    } finally {
        fs.rmSync(staged, { force: true });
        flush(parent, true);
    }
}

export async function publishDownload(
    file: VaultPath,
    staged: string,
    fd: number,
    hash: string,
    expected: string | undefined,
    recordPublication?: RecordPublication
): Promise<void> {
    const before = checkDestination(file, requiredDestination(expected));
    const original = fs.fstatSync(fd, { bigint: true });

    if (
        !isIndependentFile(original) ||
        !sameVersion(original, entryAtSync(staged)) ||
        hashFile(staged) !== hash
    ) {
        throw new LocalChangesDuringReconciliation(file.relative);
    }

    syncStagedFile(fd, before);
    const parent = path.dirname(file.absolute);
    if (original.dev !== fs.statSync(parent, { bigint: true }).dev) {
        // The CLI stages first downloads at the vault root. A nested
        // destination may be on a different volume.
        const sibling = await stageCopy(staged, parent);
        try {
            await publish(file, sibling, before, expected, recordPublication);
        } finally {
            fs.rmSync(sibling, { force: true });
        }

        return;
    }

    await publish(file, staged, before, expected, recordPublication);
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
            throw new LocalChangesDuringReconciliation(target.relative);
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
            (candidate) => {
                // Persist evidence before publication so an interruption right
                // after the link cannot create a spurious recovered sibling.
                fs.writeFileSync(
                    marker,
                    identity(candidate) + "\0" + path.basename(target.absolute),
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

    for (const kind of ["move", "write"]) {
        fs.rmSync(temporary(parent, kind, ticket), { force: true });
    }

    flush(parent, true);
}

export function identity(entry: fs.BigIntStats): string {
    return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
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

function requiredDestination(
    expected: Uint8Array | string | undefined
): DestinationRequirement {
    return expected === undefined ? "absent" : "present";
}

function checkDestination(
    file: VaultPath,
    requirement: DestinationRequirement
): fs.BigIntStats | undefined {
    const { absolute, relative } = file;
    const before = entryAtSync(absolute);

    if (
        (requirement === "absent" && before) ||
        (requirement === "present" && !before)
    ) {
        throw new LocalChangesDuringReconciliation(relative);
    }

    if (before) {
        assert(isIndependentFile(before), `Unsupported file: ${relative}`);

        fs.closeSync(
            fs.openSync(
                absolute,
                fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW
            )
        );
    }

    return before;
}

function syncStagedFile(fd: number, before: fs.BigIntStats | undefined): void {
    if (before) {
        fs.fchmodSync(fd, Number(before.mode & 0o777n));
    }

    fs.fsyncSync(fd);
}

async function publish(
    file: VaultPath,
    staged: string,
    before: fs.BigIntStats | undefined,
    expected: string | undefined,
    recordPublication?: RecordPublication
): Promise<void> {
    const { absolute, relative } = file;

    if (recordPublication) {
        const candidate = fs.lstatSync(staged, { bigint: true });
        assert(isIndependentFile(candidate));
        await recordPublication(identity(candidate));

        if (!sameVersion(candidate, entryAtSync(staged))) {
            throw new LocalChangesDuringReconciliation(relative);
        }
    }

    if (before) {
        if (
            (expected !== undefined && hashFile(absolute) !== expected) ||
            !sameVersion(before, entryAtSync(absolute))
        ) {
            throw new LocalChangesDuringReconciliation(relative);
        }

        fs.renameSync(staged, absolute);
    } else if (!publishIfVacant(staged, absolute)) {
        throw new LocalChangesDuringReconciliation(relative);
    }

    flush(path.dirname(absolute), true);
}

function discardStagedFile(staged: string): void {
    const entry = entryAtSync(staged);
    assert(
        entry && isIndependentFile(entry),
        `Unexpected staging entry: ${staged}`
    );

    fs.unlinkSync(staged);
}

function temporary(parent: string, kind: string, id: string): string {
    return path.join(parent, `.vaultlink-${kind}-${id}.tmp`);
}

// Publish only complete files. link() is an atomic no-replace operation.
// Remove the private staging name before exposing the file to a vault scan.
function publishIfVacant(staged: string, target: string): boolean {
    try {
        fs.linkSync(staged, target);
    } catch (error) {
        if (hasCode(error, "EEXIST")) {
            return false;
        }

        if (!hasCode(error, "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS")) {
            throw error;
        }

        // Some volumes have no hard links. Reserve the name exclusively,
        // then replace only the still-empty file we just created.
        const fd = reserveName(target);
        if (fd === undefined) {
            return false;
        }

        try {
            const reserved = fs.fstatSync(fd, { bigint: true });
            if (
                reserved.size !== 0n ||
                !sameVersion(reserved, entryAtSync(target))
            ) {
                return false;
            }

            try {
                fs.renameSync(staged, target);
            } catch (renameError) {
                if (sameVersion(reserved, entryAtSync(target))) {
                    fs.unlinkSync(target);
                }

                throw renameError;
            }

            return true;
        } finally {
            fs.closeSync(fd);
        }
    }

    fs.unlinkSync(staged);
    return true;
}

function reserveName(target: string): number | undefined {
    try {
        return fs.openSync(target, "wx", 0o600);
    } catch (error) {
        if (hasCode(error, "EEXIST")) {
            return undefined;
        }

        throw error;
    }
}

async function stageCopy(saved: string, parent: string): Promise<string> {
    const staged = temporary(parent, "write", randomUUID());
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

async function copyIfVacant(
    saved: string,
    target: string,
    beforePublish?: (candidate: fs.BigIntStats) => void
): Promise<fs.BigIntStats | undefined> {
    const staged = await stageCopy(saved, path.dirname(target));

    try {
        const candidate = fs.lstatSync(staged, { bigint: true });
        beforePublish?.(candidate);

        if (!publishIfVacant(staged, target)) {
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
        throw new LocalChangesDuringReconciliation(target);
    }

    fs.unlinkSync(receipt);
    flush(parent, true);
}

function publishedName(parent: string, ticket: string): string | undefined {
    // A write temporary named with the ticket records the published file's identity and basename.
    const marker = temporary(parent, "write", ticket);
    const stat = entryAtSync(marker);

    if (!stat || !isIndependentFile(stat) || stat.size > 4096n) {
        return undefined;
    }

    const [id, name] = fs.readFileSync(marker, "utf8").split("\0");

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
        throw new LocalChangesDuringReconciliation(source.relative);
    }

    const partial = temporary(parent, "write", randomUUID());

    await fs.promises.copyFile(
        source.absolute,
        partial,
        fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE
    );

    try {
        flush(partial);
        checkpoint("move-staged");
        verifyRoot();
        fs.renameSync(partial, receipt);
        flush(parent, true);

        if (!sameVersion(before, entryAtSync(source.absolute))) {
            throw new LocalChangesDuringReconciliation(source.relative);
        }

        fs.unlinkSync(source.absolute);
        flush(path.dirname(source.absolute), true);
    } finally {
        fs.rmSync(partial, { force: true });
    }
}
