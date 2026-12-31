import Watcher from "watcher";
import * as path from "node:path";
import { isReservedPath } from "sync-client/host";
import type { SyncClient } from "sync-client";
import { WATCHER_RETRY_INTERVAL_MS } from "./consts";

export function watchVault(
    root: string,
    client: Pick<
        SyncClient,
        "logger" | "requestSync" | "syncLocallyUpdatedFiles"
    >,
    status: (ready: boolean) => void
): () => void {
    const relative = (name: string): string =>
        path.relative(root, name).split(path.sep).join("/");

    let watcher: Watcher | undefined = undefined;
    let retry: NodeJS.Timeout | undefined = undefined;

    function start(): void {
        const active = new Watcher(root, {
            recursive: true,
            depth: Infinity,
            renameDetection: false,
            ignoreInitial: true,
            ignore: (name): boolean => isReservedPath(relative(name))
        });

        watcher = active;

        active.on("ready", () => {
            if (watcher !== active) {
                return;
            }

            status(true);
            client.requestSync();
        });

        active.on("all", (_event: string, name: string) => {
            if (watcher === active) {
                client.syncLocallyUpdatedFiles([relative(name)]);
            }
        });

        active.on("error", (error: Error) => {
            if (watcher !== active) {
                return;
            }

            watcher = undefined;
            active.close();
            status(false);
            client.logger.warn(
                `File watcher failed, retrying: ${error.message}`
            );
            retry = setTimeout(start, WATCHER_RETRY_INTERVAL_MS);
        });
    }

    start();

    return () => {
        clearTimeout(retry);
        const active = watcher;
        watcher = undefined;
        active?.close();
    };
}
