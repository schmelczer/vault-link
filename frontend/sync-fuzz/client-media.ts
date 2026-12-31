import {
    cp,
    lstat,
    mkdir,
    open,
    readdir,
    readFile,
    rm
} from "node:fs/promises";
import { join } from "node:path";
import type { PowerProfile } from "./types.ts";

interface Device {
    root: string;
    metadata: string;
    mediaIds?: Map<string, string>;
}

export async function flushDevice(
    device: Device,
    image: string,
    profile: PowerProfile
) {
    // The scenario only calls this while the device is stopped.
    await rm(image, { recursive: true, force: true });
    await mkdir(image, { recursive: true });
    await copyIfPresent(device.root, join(image, "files"));
    await copyIfPresent(device.metadata, join(image, "metadata"));

    if (profile === "sector-prefix") {
        await rememberFiles(device);
    }
}

export async function recoverDevice(
    device: Device,
    image: string,
    profile: PowerProfile
) {
    const files = join(image, "files");

    if (profile === "sector-prefix" && device.mediaIds) {
        for (const [path, id] of device.mediaIds) {
            await persistSector(join(files, path), join(device.root, path), id);
        }
    }

    await rm(device.root, { recursive: true, force: true });
    await rm(device.metadata, { recursive: true, force: true });
    await mkdir(device.root, { recursive: true });
    await copyIfPresent(files, device.root);
    await copyIfPresent(join(image, "metadata"), device.metadata);

    if (profile === "sector-prefix") {
        await rememberFiles(device);
    }
}

async function statIfPresent(path: string) {
    try {
        return await lstat(path, { bigint: true });
    } catch (error) {
        if (
            error instanceof Error &&
            "code" in error &&
            (error.code === "ENOENT" || error.code === "ENOTDIR")
        ) {
            return;
        }

        throw error;
    }
}

async function copyIfPresent(source: string, target: string) {
    if (await statIfPresent(source)) {
        await cp(source, target, { recursive: true });
    }
}

const fileId = (stat: { dev: bigint; ino: bigint; birthtimeNs: bigint }) =>
    [stat.dev, stat.ino, stat.birthtimeNs].join("/");

async function rememberFiles(device: Device) {
    const ids = new Map<string, string>();

    async function visit(relative: string) {
        const stat = await statIfPresent(join(device.root, relative));
        if (stat?.isFile()) {
            ids.set(relative, fileId(stat));
        }

        if (stat?.isDirectory()) {
            for (const name of await readdir(join(device.root, relative))) {
                await visit(join(relative, name));
            }
        }
    }

    await visit("");
    device.mediaIds = ids;
}

async function persistSector(stable: string, live: string, id: string) {
    const current = await statIfPresent(live);

    // Atomic replacement installs another inode. Its bytes must never be
    // combined with the original inode's bytes in a recovered directory entry.
    if (
        !current?.isFile() ||
        fileId(current) !== id ||
        (await lstat(stable, { bigint: true })).size !== current.size
    ) {
        return;
    }

    const [oldBytes, newBytes] = await Promise.all([
        readFile(stable),
        readFile(live)
    ]);
    const changed = newBytes.findIndex(
        (byte, index) => byte !== oldBytes[index]
    );

    if (changed < 0) {
        return;
    }

    const offset = changed - (changed % 512);
    const file = await open(stable, "r+");

    try {
        const sector = newBytes.subarray(offset, offset + 512);
        let written = 0;

        while (written < sector.length) {
            const result = await file.write(
                sector,
                written,
                sector.length - written,
                offset + written
            );

            if (!result.bytesWritten) {
                throw Error("short write to client device image");
            }

            written += result.bytesWritten;
        }
    } finally {
        await file.close();
    }
}
