import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { LocalChangesDuringReconciliation } from "sync-client";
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

    // A move can depend on a write marker to prove publication.
    for (const { staged, id } of moves) {
        if (publishedName(directory, id) === undefined) {
            await restoreMove(staged, id);
        } else {
            discardStagedFile(staged);
        }
    }

    for (const staged of writes) {
        discardStagedFile(staged);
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

        await publish(file, staged, before, expected);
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
    expected: string | undefined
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
    await publish(file, staged, before, expected);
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
        const created = await copyIfVacant(receipt, target.absolute);

        if (created) {
            flush(parent, true);
            fs.writeFileSync(
                marker,
                identity(created) + "\0" + path.basename(target.absolute),
                {
                    flag: "wx",
                    mode: 0o600,
                    flush: true
                }
            );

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
    expected: string | undefined
): Promise<void> {
    const { absolute, relative } = file;

    if (before) {
        if (
            (expected !== undefined && hashFile(absolute) !== expected) ||
            !sameVersion(before, entryAtSync(absolute))
        ) {
            throw new LocalChangesDuringReconciliation(relative);
        }

        fs.renameSync(staged, absolute);
    } else if (!(await copyIfVacant(staged, absolute))) {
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

// The descriptor identifies the file we created even if an editor replaces its path.
async function copyIfVacant(
    saved: string,
    target: string
): Promise<fs.BigIntStats | undefined> {
    await using input = await fs.promises.open(
        saved,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
    );

    const source = await input.stat({ bigint: true });
    assert(isIndependentFile(source), `Unsupported staging entry: ${saved}`);

    await using output = await fs.promises
        .open(target, "wx", 0o600)
        .catch((error: unknown) => {
            if (!hasCode(error, "EEXIST")) {
                throw error;
            }

            return undefined;
        });

    if (!output) {
        return undefined;
    }

    try {
        const buffer = Buffer.allocUnsafe(64 * 1024);

        for (;;) {
            const { bytesRead } = await input.read(buffer);

            if (!bytesRead) {
                break;
            }

            await output.writeFile(buffer.subarray(0, bytesRead));
        }

        await output.chmod(Number(source.mode & 0o777n));
        await output.sync();

        return await output.stat({ bigint: true });
    } catch (error) {
        if (
            sameFile(await output.stat({ bigint: true }), entryAtSync(target))
        ) {
            fs.unlinkSync(target);
        }

        throw error;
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

function identity(entry: fs.BigIntStats): string {
    return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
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
