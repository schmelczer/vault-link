import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
    /^\.vaultlink-(write|move|edit)-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.tmp$/iu;

export interface NativeFileProbes {
    checkpoint?: (label: string) => void;
    write?: typeof fs.writeFileSync;
    unsupported?: (relative: string) => void;
}

export interface WriteCondition {
    expected: Uint8Array | undefined;
}

export async function readDirectoryAfterRecovery(
    directory: string
): Promise<string[]> {
    const names = await fs.promises.readdir(directory);
    const pending = names.flatMap((name) => {
        const match = stagingName.exec(name);
        if (!match) {
            return [];
        }

        const [, kind, id] = match;
        assert(id !== undefined);
        const staged = path.join(directory, name);
        // Reclaim older shared write temporaries before checking whether a move
        // holds the last copy. Keep single-link publication proofs until last.
        const linkedWrite =
            kind === "write" && entryAtSync(staged)?.nlink === 2n;
        const order = linkedWrite ? 0 : kind === "move" ? 1 : 2;
        return [{ staged, kind, id, order }];
    });
    if (!pending.length) {
        return names;
    }

    pending.sort((a, b) => a.order - b.order);
    for (const { staged, kind, id } of pending) {
        const entry = entryAtSync(staged);
        if (kind === "edit" && (entry?.isDirectory() ?? false)) {
            for (const child of fs.readdirSync(staged)) {
                await restoreFile(
                    path.join(staged, child),
                    path.join(directory, child),
                    id
                );
            }

            fs.rmdirSync(staged);
            continue;
        }

        assert(
            entry &&
                entry.isFile() &&
                (entry.nlink === 1n || entry.nlink === 2n),
            `Unexpected staging entry: ${staged}`
        );
        if (
            kind === "move" &&
            isIndependentFile(entry) &&
            publishedName(directory, id) === undefined
        ) {
            await restoreFile(
                staged,
                path.join(directory, "recovered-" + id),
                id
            );
            continue;
        }

        fs.unlinkSync(staged);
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
    const { absolute, relative } = file;
    const before = entryAtSync(absolute);
    if (condition && Boolean(before) !== (condition.expected !== undefined)) {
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

    const parent = path.dirname(absolute);
    const staged = temporary(parent, "write", randomUUID());
    const fd = fs.openSync(staged, "wx", 0o600);
    try {
        try {
            probes.checkpoint?.(`native:staging:${relative}`);
            (probes.write ?? fs.writeFileSync)(fd, content);
            if (before) {
                fs.fchmodSync(fd, Number(before.mode & 0o777n));
            }

            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }

        if (before) {
            if (
                !sameVersion(before, entryAtSync(absolute)) ||
                (condition?.expected !== undefined &&
                    !fs.readFileSync(absolute).equals(condition.expected))
            ) {
                throw new LocalChangesDuringReconciliation(relative);
            }

            fs.renameSync(staged, absolute);
        } else if (!(await copyIfVacant(staged, absolute))) {
            throw new LocalChangesDuringReconciliation(relative);
        }

        flush(parent, true);
        probes.checkpoint?.(`native:published:${relative}`);
    } finally {
        fs.rmSync(staged, { force: true });
        flush(parent, true);
    }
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

    assert(
        saved.isFile() && (saved.nlink === 1n || saved.nlink === 2n),
        `Invalid move receipt: ${receipt}`
    );
    if (sameFile(saved, entryAtSync(target.absolute))) {
        return true; // A move published by an older client.
    }

    if (sameFile(saved, entryAtSync(source.absolute))) {
        return false;
    }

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

    await restoreFile(receipt, recoveredName(target.absolute, ticket), ticket);
    return false;
}

export function finishMove(parent: string, ticket: string): void {
    assert.match(ticket, uuid);
    for (const kind of ["move", "write"]) {
        fs.rmSync(temporary(parent, kind, ticket), { force: true });
    }

    flush(parent, true);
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
    assert(source.isFile(), `Unsupported staging entry: ${saved}`);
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
        await fs.promises.writeFile(output, input.createReadStream());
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

async function restoreFile(
    saved: string,
    target: string,
    id: string
): Promise<void> {
    const entry = entryAtSync(saved);
    if (entry?.isFile() !== true) {
        throw Error(`Inspect unsupported entry retained at ${saved}`);
    }

    const parent = path.dirname(target);
    const sibling = recoveredName(target, id);
    for (const name of new Set([target, sibling])) {
        const existing = entryAtSync(name);
        const copy = existing ?? (await copyIfVacant(saved, name));
        if (!copy) {
            continue;
        }

        if (
            existing &&
            !sameFile(entry, existing) &&
            !sameContents(saved, name, existing)
        ) {
            continue;
        }

        flush(parent, true);
        if (!sameVersion(copy, entryAtSync(name))) {
            continue;
        }

        fs.unlinkSync(saved);
        flush(path.dirname(saved), true);
        return;
    }

    throw Error(
        `Recovery conflict: ${sibling} is occupied. Move it aside to recover ${saved}.`
    );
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

function recoveredName(target: string, ticket: string): string {
    return path.join(
        path.dirname(target),
        `recovered-${ticket}${path.extname(target).slice(0, 32)}`
    );
}

function sameContents(
    saved: string,
    name: string,
    existing: fs.BigIntStats
): boolean {
    return (
        isIndependentFile(existing) &&
        fs.readFileSync(saved).equals(fs.readFileSync(name))
    );
}
