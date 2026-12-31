#!/usr/bin/env node

import { mkdir } from "node:fs/promises";
import * as path from "node:path";
import { Command, CommanderError, Option } from "commander";
import {
    classifySyncError,
    SyncError,
    Logger,
    SyncAttemptStatus,
    SyncClient
} from "sync-client";
import { syncFailureMessage, transferDetails } from "sync-client/presentation";
import {
    nodeTransport,
    SqlitePersistence,
    StreamingFiles
} from "sync-client/node";
import { loadClientConfig } from "./config";
import { CHECKPOINT_FILENAME, METADATA_DIRECTORY } from "./consts";
import { parseArgs } from "./args";
import { checkHealth, serveHealth } from "./health";
import { watchVault } from "./file-watcher";
import { printLog } from "./logger-formatter";
import packageJson from "../package.json";

const checkpointPath = `${METADATA_DIRECTORY}/${CHECKPOINT_FILENAME}`;

async function run(): Promise<void> {
    if (process.argv[2] === "healthcheck") {
        const { config } = new Command()
            .name("vaultlink healthcheck")
            .exitOverride()
            .addOption(
                new Option("--config <file>", "YAML configuration file").env(
                    "VAULTLINK_CONFIG"
                )
            )
            .parse(process.argv.slice(3), { from: "user" })
            .opts<{ config?: string }>();

        return checkHealth(
            config === undefined
                ? undefined
                : loadClientConfig(config).healthPort
        );
    }

    const args = parseArgs(process.argv);
    const { settings, healthPort: port } = args;
    const root = path.resolve(args.localPath);
    const logger = new Logger(0, args.logLevel);

    logger.onLogEmitted.add(printLog);

    if (!args.quiet) {
        logger.info(
            `VaultLink ${packageJson.version}: ${root} ↔ ${settings.remoteUri} (${settings.vaultName})`
        );
    }

    await mkdir(root, { recursive: true });

    const nestedVaults = new Set<string>();
    const disk = new StreamingFiles(root, {
        unsupported: (name): void => {
            logger.warn(`Skipping unsupported file: ${name}`);
        },
        skipped: (name): void => {
            if (!/\/\.vault(?:link|-link-sync)$/iu.test(name)) {
                return;
            }

            const parent = path.posix.dirname(name);
            if (!nestedVaults.has(parent)) {
                nestedVaults.add(parent);
                logger.warn(
                    `Nested vault metadata in ${parent}. Its ordinary files can sync to both vaults.`
                );
            }
        }
    });

    const vaultConfig =
        args.configPath !== undefined
            ? disk.pathInVault(args.configPath)
            : undefined;

    await disk.createDirectory(METADATA_DIRECTORY);

    const state = SqlitePersistence.open(path.join(root, checkpointPath), {
        settings,
        verifyRoot: disk.verifyRoot,
        ...(vaultConfig !== undefined && { vaultRelativePath: vaultConfig })
    });
    await using cleanup = new AsyncDisposableStack();

    cleanup.defer(() => {
        state.close();
    });

    const stopped = Promise.withResolvers<undefined>();

    const stop = (): void => {
        stopped.resolve(undefined);
    };

    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);

    cleanup.defer(() => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
    });

    const client = await SyncClient.create({
        fs: disk,
        transport: nodeTransport,
        persistence: state,
        logger,
        historyLimit: 0
    });

    cleanup.defer(async () => client.destroy());

    if (process.stderr.isTTY && !args.quiet) {
        const clear = (): void => {
            process.stderr.clearLine(0);
            process.stderr.cursorTo(0);
        };

        cleanup.defer(clear);
        cleanup.defer(
            client.onTransferProgress.add((progress) => {
                clear();

                if (progress) {
                    const arrow = progress.direction === "upload" ? "↑" : "↓";
                    const text = `${arrow} ${transferDetails(progress)} · ${JSON.stringify(progress.path)}`;
                    process.stderr.write(
                        text.slice(0, Math.max(0, process.stderr.columns - 1))
                    );
                }
            })
        );
    }

    let watching = false;
    let lastSuccess: number | undefined = undefined;
    let lastProgress: number | undefined = undefined;

    cleanup.defer(
        client.onTransferProgress.add((progress) => {
            if (progress && progress.transferredBytes > 0) {
                lastProgress = performance.now();
            }
        })
    );

    const status = (): string => {
        if (!watching) {
            return "watcher unavailable";
        }

        if (!client.isWebSocketConnected) {
            return "server disconnected";
        }

        try {
            state.verifyLocation();
        } catch {
            return "vault unavailable";
        }

        if (client.lastFailure?.action === "reviewConflict") {
            return "sync blocked by a path conflict";
        }

        if (lastSuccess === undefined) {
            return "awaiting successful reconciliation";
        }

        if (
            performance.now() - Math.max(lastSuccess, lastProgress ?? 0) >
            2 * settings.syncIntervalMs + settings.requestTimeoutMs
        ) {
            return "last successful reconciliation is overdue";
        }

        return "healthy";
    };

    let retryingStartup = false;

    const onStartupFailure = (error: unknown): void => {
        if (classifySyncError(error).retry === "manual") {
            stopped.reject(error);
            return;
        }

        // The first successful reconciliation can span several attempts.
        retryingStartup = true;
    };

    client.onSyncAttemptStatusChanged.add((current) => {
        lastProgress = undefined;

        if (current === SyncAttemptStatus.IDLE) {
            retryingStartup = false;
            lastSuccess = performance.now();
        }

        if (current === SyncAttemptStatus.FAILED) {
            lastSuccess = undefined;

            if (retryingStartup) {
                void client.waitUntilFinished().catch(onStartupFailure);
            }

            const failure = client.lastFailure;
            if (
                failure &&
                (failure.retry !== "manual" || client.isWebSocketConnected)
            ) {
                logger.error(syncFailureMessage(failure));
            }
        }

        logger.debug(`Sync status: ${current}`);
    });

    client.onWebSocketStatusChanged.add(() => {
        lastSuccess = undefined;
    });

    if (port !== undefined) {
        cleanup.defer(await serveHealth(port, status));
    }

    cleanup.defer(
        watchVault(root, client, (ready) => {
            watching = ready;
            lastSuccess = undefined;
        })
    );

    void client.start().catch(onStartupFailure);

    await stopped.promise;
}

void run().catch((error: unknown) => {
    if (error instanceof CommanderError) {
        process.exitCode = error.exitCode;
        return;
    }

    console.error(
        error instanceof SyncError
            ? syncFailureMessage(error.failure)
            : error instanceof Error
              ? error.message
              : String(error)
    );
    process.exitCode = 1;
});
