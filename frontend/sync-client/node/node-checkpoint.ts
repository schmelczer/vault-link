import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname } from "node:path";
import { flush, pinPath } from "./fs-utils";
import type { CheckpointFiles } from "sync-client";

export function nodeCheckpointFiles(
    metadataPath: string,
    checkpoint?: (label: string) => void
): CheckpointFiles {
    const path = (slot: number): string => metadataPath + ".log." + slot;

    return {
        read: async (slot): Promise<string> => {
            const file = path(slot);
            const verify = pinPath(file, false);
            await using handle = await fs.open(
                file,
                constants.O_RDONLY | constants.O_NOFOLLOW
            );
            const opened = pinPath(
                file,
                false,
                await handle.stat({ bigint: true })
            );
            opened();

            const text = await handle.readFile("utf8");

            verify();
            return text;
        },
        start: async (slot, line): Promise<void> => {
            const file = path(slot);
            const temporary = file + "." + crypto.randomUUID() + ".tmp";
            await fs.mkdir(dirname(file), { recursive: true });

            try {
                {
                    await using handle = await fs.open(temporary, "wx", 0o600);
                    await handle.writeFile(line);
                    await handle.sync();
                }

                await fs.rename(temporary, file);
                checkpoint?.("native:log-renamed");
                flush(dirname(file), true);
                checkpoint?.("native:log-ready");
            } finally {
                await fs.rm(temporary, { force: true });
            }
        },
        append: async (slot, size, line): Promise<void> => {
            const file = path(slot);
            const verify = pinPath(file, false);
            await using handle = await fs.open(
                file,
                constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW
            );
            const entry = await handle.stat({ bigint: true });

            if (entry.size !== BigInt(size)) {
                throw new Error("Checkpoint log changed during sync");
            }

            const opened = pinPath(file, false, entry);
            opened();
            verify();

            await handle.writeFile(line);
            checkpoint?.("native:log-appended");
            await handle.sync();
            checkpoint?.("native:log-synced");

            verify();
        }
    };
}
