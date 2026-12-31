import type { DataAdapter } from "obsidian";
import type { CheckpointFiles } from "sync-client";

export function mobileCheckpointFiles(
    adapter: Pick<DataAdapter, "read" | "write" | "append" | "stat">,
    metadataPath: string
): CheckpointFiles {
    const path = (slot: number): string => metadataPath + ".log." + slot;

    return {
        backup: async (snapshot): Promise<void> => {
            const file =
                metadataPath + ".before-v2-" + crypto.randomUUID() + ".json";
            await adapter.write(file, snapshot);

            if ((await adapter.read(file)) !== snapshot) {
                throw new Error(
                    "Could not verify the pre-migration checkpoint"
                );
            }
        },
        read: async (slot) => adapter.read(path(slot)),
        start: async (slot, line) => adapter.write(path(slot), line),
        append: async (slot, size, line): Promise<void> => {
            const file = path(slot);
            if ((await adapter.stat(file))?.size !== size) {
                throw new Error("Checkpoint log changed during sync");
            }

            await adapter.append(file, line);
        }
    };
}
