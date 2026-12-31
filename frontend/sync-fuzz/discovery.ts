import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { SyncClient } from "sync-client";
import type { watchVault } from "../local-client-cli/src/file-watcher.ts";

// Keep the actual watcher, including its startup rescan and ignore matcher.
// Each assertion consumes the event so a later edit must be discovered anew.
export class Discovery {
    private readonly paths = new Set<string>();
    private stop: (() => void) | undefined;

    async start(root: string, client: SyncClient, watch: typeof watchVault) {
        this.close();

        const ready = Promise.withResolvers<void>();
        this.stop = watch(
            root,
            {
                logger: client.logger,
                requestSync: () => client.requestSync(),
                syncLocallyUpdatedFiles: (paths) => {
                    for (const path of paths) {
                        this.paths.add(path);
                    }

                    return client.syncLocallyUpdatedFiles(paths);
                }
            },
            client.settings.ignorePatterns,
            (active) => {
                if (active) {
                    ready.resolve();
                }
            }
        );

        await ready.promise;
    }

    async observed(path: string) {
        const deadline = performance.now() + 10000;

        while (!this.paths.delete(path)) {
            assert(
                this.stop && performance.now() < deadline,
                "watcher missed " + path
            );
            await sleep(15);
        }
    }

    close() {
        this.stop?.();
        this.stop = undefined;
        this.paths.clear();
    }
}
