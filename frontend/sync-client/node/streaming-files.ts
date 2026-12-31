import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { SyncError } from "sync-client";
import {
    type FileSnapshot,
    type FileStreams,
    type StagedFile,
    type UploadSource,
    type Download,
    parseContentHash
} from "sync-client/host";
import { MERGE_LIMIT } from "../src/consts";
import { NodeFileSystemOperations } from "./node-filesystem";
import { publishDownload } from "./file-staging";
import {
    entryAtSync,
    isIndependentFile,
    sameFile,
    sameVersion,
    type VaultPath
} from "./fs-utils";

const CHUNK = 64 * 1024;
const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;

export class StreamingFiles extends NodeFileSystemOperations {
    public readonly streams: FileStreams = {
        inspect: async (path, signal) => {
            const source = this.source(await this.resolve(path));
            if (!source) {
                return undefined;
            }

            const digest = createHash("sha256");

            await source.pump(async (chunk) => {
                signal?.throwIfAborted();
                digest.update(chunk);
            });

            return { ...source, hash: parseContentHash(digest.digest("hex")) };
        },
        stage: async (download, size, currentPath) =>
            this.stage(download, size, currentPath),
        delete: async (path, hash) => this.deleteIfUnchanged(path, hash)
    };

    // The only in-memory reads are bounded text merges. Use the same
    // version checks as uploads if the file changes after the scan.
    public override async read(
        relative: string
    ): Promise<FileSnapshot | undefined> {
        const source = this.source(await this.resolve(relative));
        if (!source) {
            return undefined;
        }

        if (source.size > MERGE_LIMIT) {
            throw SyncError.localChange(relative);
        }

        const content = Buffer.alloc(source.size);
        let offset = 0;

        await source.pump(async (chunk) => {
            content.set(chunk, offset);
            offset += chunk.length;
        });

        return { content };
    }

    private source(
        file: VaultPath
    ): Pick<UploadSource, "size" | "pump"> | undefined {
        const before = entryAtSync(file.absolute);
        if (!before) {
            return undefined;
        }

        if (!isIndependentFile(before)) {
            throw SyncError.localChange(file.relative);
        }

        const size = Number(before.size);

        const pump: UploadSource["pump"] = async (write) => {
            this.verifyRoot();
            await this.resolve(file.relative);

            const fd = fs.openSync(file.absolute, flags);

            try {
                const check = (): void => {
                    if (
                        !sameVersion(
                            before,
                            fs.fstatSync(fd, { bigint: true })
                        ) ||
                        !sameVersion(before, entryAtSync(file.absolute))
                    ) {
                        throw SyncError.localChange(file.relative);
                    }
                };

                check();
                const buffer = Buffer.allocUnsafe(Math.min(CHUNK, size));

                for (let offset = 0; offset < size; ) {
                    const n = fs.readSync(
                        fd,
                        buffer,
                        0,
                        Math.min(buffer.length, size - offset),
                        null
                    );

                    if (!n) {
                        throw SyncError.localChange(file.relative);
                    }

                    offset += n;
                    await write(buffer.subarray(0, n));
                    this.probes.checkpoint?.(
                        `native:stream-read:${file.relative}`
                    );

                    if (offset % (8 * 1024 * 1024) === 0) {
                        await setImmediate();
                    }
                }

                check();
            } finally {
                fs.closeSync(fd);
            }
        };

        return { size, pump };
    }

    private async stage(
        download: Download,
        size: number,
        currentPath?: string
    ): Promise<StagedFile> {
        this.verifyRoot();

        const directory =
            currentPath === undefined
                ? this.root
                : dirname((await this.resolve(currentPath)).absolute);
        const name = join(directory, `.vaultlink-write-${randomUUID()}.tmp`);
        const fd = fs.openSync(name, "wx+", 0o600);

        const dispose = (): void => {
            try {
                if (
                    sameFile(
                        fs.fstatSync(fd, { bigint: true }),
                        entryAtSync(name)
                    )
                ) {
                    fs.unlinkSync(name);
                }
            } finally {
                fs.closeSync(fd);
            }
        };

        try {
            const digest = createHash("sha256");
            let length = 0;

            await download((chunk) => {
                length += chunk.length;

                if (length > size) {
                    throw Error("Download exceeded advertised length");
                }

                digest.update(chunk);
                fs.writeFileSync(fd, chunk);
                this.probes.checkpoint?.("native:download-chunk");
            });

            if (length !== size) {
                throw Error("Incomplete download");
            }

            const hash = parseContentHash(digest.digest("hex"));

            return {
                hash,
                size,
                dispose,
                publish: async (
                    path,
                    expected,
                    recordPublication
                ): Promise<void> => {
                    const file = await this.resolve(path);
                    await publishDownload(
                        file,
                        name,
                        fd,
                        hash,
                        expected,
                        this.probes,
                        recordPublication
                    );
                }
            };
        } catch (error) {
            dispose();
            throw error;
        }
    }
}
