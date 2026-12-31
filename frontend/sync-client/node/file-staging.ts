import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseRecoveryId } from "../src/domain";
import { SyncError } from "sync-client";
import type { PublicationId, RecordPublication } from "sync-client/host";
import {
    entryAtSync,
    flush,
    isIndependentFile,
    sameVersion,
    type VaultPath
} from "./fs-utils";
import {
    type NativeFileProbes,
    identity,
    hashFile,
    temporary,
    publishIfVacant,
    stageCopy,
    capture
} from "./staged-files";

export async function replaceFile(
    file: VaultPath,
    content: Uint8Array,
    original: Uint8Array | undefined,
    probes: NativeFileProbes,
    recordPublication?: RecordPublication
): Promise<void> {
    const before = checkDestination(file, original);
    const hash = createHash("sha256").update(content).digest("hex");
    const parent = path.dirname(file.absolute);
    const staged = temporary(parent, "write", parseRecoveryId(randomUUID()));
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
            original === undefined
                ? undefined
                : createHash("sha256").update(original).digest("hex");

        // Reject a concurrent save before recording the replacement receipt.
        // Publication checks the bytes again after the asynchronous commit.
        if (expected !== undefined && before) {
            probes.checkpoint?.(`native:before-replace:${file.relative}`);

            if (
                !sameVersion(before, entryAtSync(file.absolute)) ||
                hashFile(file.absolute) !== expected
            ) {
                throw SyncError.localChange(file.relative);
            }
        }

        await publish(
            file,
            staged,
            before,
            expected,
            hash,
            probes,
            recordPublication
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
    probes: NativeFileProbes,
    recordPublication?: RecordPublication
): Promise<void> {
    const before = checkDestination(file, expected);
    const original = fs.fstatSync(fd, { bigint: true });

    if (
        !isIndependentFile(original) ||
        !sameVersion(original, entryAtSync(staged))
    ) {
        throw SyncError.localChange(file.relative);
    }

    syncStagedFile(fd, before);
    const parent = path.dirname(file.absolute);
    if (original.dev !== fs.statSync(parent, { bigint: true }).dev) {
        // The CLI stages first downloads at the vault root. A nested
        // destination may be on a different volume.
        const sibling = await stageCopy(staged, parent);
        try {
            await publish(
                file,
                sibling,
                before,
                expected,
                hash,
                probes,
                recordPublication
            );
        } finally {
            fs.rmSync(sibling, { force: true });
        }

        return;
    }

    await publish(
        file,
        staged,
        before,
        expected,
        hash,
        probes,
        recordPublication
    );
}

function checkDestination(
    file: VaultPath,
    expected: Uint8Array | string | undefined
): fs.BigIntStats | undefined {
    const { absolute, relative } = file;
    const before = entryAtSync(absolute);

    if ((before === undefined) !== (expected === undefined)) {
        throw SyncError.localChange(relative);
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
    hash: string,
    probes: NativeFileProbes,
    recordPublication?: RecordPublication
): Promise<void> {
    const { absolute, relative } = file;

    const candidate = fs.lstatSync(staged, { bigint: true });
    assert(isIndependentFile(candidate));
    const stagedId = identity(candidate);

    if (recordPublication) {
        await recordPublication(stagedId);
    }

    if (
        hashFile(staged) !== hash ||
        !sameVersion(candidate, entryAtSync(staged))
    ) {
        throw SyncError.localChange(relative);
    }

    const publication: { copied?: PublicationId; restored?: PublicationId } =
        {};

    const install = (): void => {
        if (
            !publishIfVacant(staged, absolute, (entry) => {
                publication.copied = identity(entry);
            })
        ) {
            throw SyncError.localChange(relative);
        }
    };

    if (before) {
        if (
            expected === undefined ||
            hashFile(absolute) !== expected ||
            !sameVersion(before, entryAtSync(absolute))
        ) {
            throw SyncError.localChange(relative);
        }

        probes.checkpoint?.(`native:validated-replace:${relative}`);

        try {
            capture(
                file,
                before,
                expected,
                {
                    identity: stagedId,
                    hash,
                    restored: (id) => {
                        publication.restored = id;
                    },
                    install: () => {
                        probes.checkpoint?.(`native:captured:${relative}`);
                        install();
                        probes.checkpoint?.(`native:installed:${relative}`);
                    }
                },
                probes
            );
        } catch (error) {
            if (publication.restored !== undefined) {
                await recordPublication?.(publication.restored, "restored");
            }

            throw error;
        }
    } else {
        install();
    }

    flush(path.dirname(absolute), true);

    if (publication.copied !== undefined) {
        await recordPublication?.(publication.copied, "copied");

        const current = entryAtSync(absolute);
        if (
            !current ||
            identity(current) !== publication.copied ||
            hashFile(absolute) !== hash ||
            !sameVersion(current, entryAtSync(absolute))
        ) {
            throw SyncError.localChange(relative);
        }
    }
}
