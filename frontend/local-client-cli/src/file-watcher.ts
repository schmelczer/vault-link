import Watcher from "watcher";
import * as path from "node:path";
import { createIgnoreMatcher, type SyncClient } from "sync-client";

export function watchVault(
    root: string,
    client: Pick<
        SyncClient,
        "logger" | "requestSync" | "syncLocallyUpdatedFile"
    >,
    patterns: string[],
    status: (ready: boolean) => void
): () => void {
    const ignore = createIgnoreMatcher(patterns);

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
            ignore: (name): boolean => ignore(relative(name))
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
                void client
                    .syncLocallyUpdatedFile({ relativePath: relative(name) })
                    .catch((error: unknown) => {
                        client.logger.error(String(error));
                    });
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
            retry = setTimeout(start, 3000);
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
