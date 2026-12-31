#!/usr/bin/env node

import { lstatSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import * as path from "node:path";
import { Command, CommanderError, Option } from "commander";
import {
    classifySyncError,
    SyncError,
    previewFirstSync,
    DEFAULT_SETTINGS,
    Logger,
    SyncAttemptStatus,
    SyncClient
} from "sync-client";
import {
    previewGroups,
    syncFailureMessage,
    previewNote,
    transferDetails
} from "sync-client/presentation";
import { StreamingFiles } from "sync-client/node";
import { nodeTransport } from "./http";
import { loadClientConfig } from "./config";
import {
    CHECKPOINT_FILENAME,
    METADATA_DIRECTORY,
    SYNC_INTERVAL_MS
} from "./consts";
import { parseArgs } from "./args";
import { checkHealth, serveHealth } from "./health";
import { watchVault } from "./file-watcher";
import { printLog } from "./logger-formatter";
import packageJson from "../package.json";

const checkpointPath = `${METADATA_DIRECTORY}/${CHECKPOINT_FILENAME}`;

// V8 reads heap limits at process startup. Replace the current process so
// direct Node invocations, the npm bin and containers use the same defaults.
const heapDefaults = [
    "--max-old-space-size=16",
    "--max-semi-space-size=1"
].filter(
    (flag) =>
        !process.execArgv.some(
            (arg) => arg.split("=")[0] === flag.split("=")[0]
        )
);

if (heapDefaults.length && process.execve) {
    process.execve(
        process.execPath,
        [
            process.execPath,
            ...heapDefaults,
            ...process.execArgv,
            ...process.argv.slice(1)
        ],
        process.env
    );
}

async function metadataPath(
    root: string,
    file: string | undefined
): Promise<string | undefined> {
    if (file === undefined || file.length === 0) {
        return undefined;
    }

    const config = path.relative(await realpath(root), await realpath(file));

    return config &&
        !path.isAbsolute(config) &&
        config !== ".." &&
        !config.startsWith(".." + path.sep)
        ? config.split(path.sep).join("/")
        : undefined;
}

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
    const port = args.healthPort;
    const root = path.resolve(args.localPath);
    const logger = new Logger(0, args.logLevel);

    logger.onLogEmitted.add(printLog);

    if (!args.quiet) {
        logger.info(
            `VaultLink ${packageJson.version}: ${root} ↔ ${args.remoteUri} (${args.vaultName})`
        );
    }

    if (args.mode === "sync") {
        await mkdir(root, { recursive: true });
    }

    const disk =
        args.mode === "sync" || lstatSync(root, { throwIfNoEntry: false })
            ? new StreamingFiles(root, {
                  unsupported: (name): void => {
                      logger.warn(`Skipping unsupported file: ${name}`);
                  }
              })
            : undefined;

    const settings = {
        ...DEFAULT_SETTINGS,
        vaultName: args.vaultName,
        remoteUri: args.remoteUri,
        token: args.token,
        isSyncEnabled: true,
        maxFileSizeMB: args.maxFileSizeMb,
        webSocketRetryIntervalMs: args.websocketRetryIntervalMs,
        syncIntervalMs: SYNC_INTERVAL_MS,
        ignorePatterns: [
            ...args.ignorePattern,
            "**/.[gG][iI][tT]/**",
            "**/.[vV][aA][uU][lL][tT][lL][iI][nN][kK]/**"
        ]
    };

    const vaultConfig = disk
        ? await metadataPath(root, args.configPath)
        : undefined;

    if (args.mode === "preview") {
        if (await disk?.stat(checkpointPath)) {
            throw new Error(
                "First-sync preview requires a folder without an existing VaultLink checkpoint."
            );
        }

        const preview = await previewFirstSync({
            settings,
            transport: nodeTransport,
            ...(disk && { fs: disk }),
            ...(vaultConfig !== undefined && { metadataPath: vaultConfig })
        });

        console.log("First-sync preview");
        console.log(previewNote);

        for (const [label, paths] of previewGroups(preview)) {
            console.log(`${label} (${paths.length})`);

            for (const file of paths) {
                console.log("  " + file);
            }
        }

        return;
    }

    if (!disk) {
        throw new Error("The local folder is missing.");
    }

    const { VaultState } = await import("./vault-state");

    await disk.createDirectory(METADATA_DIRECTORY);

    const state = VaultState.open(
        path.join(root, METADATA_DIRECTORY),
        settings,
        disk.verifyRoot,
        vaultConfig
    );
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

        if (lastSuccess === undefined) {
            return "awaiting successful reconciliation";
        }

        if (
            performance.now() - lastSuccess >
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

        // A transient config failure can defer the first handshake to a retry.
        retryingStartup = !client.isWebSocketConnected;
    };

    client.onSyncAttemptStatusChanged.add((current) => {
        if (current === SyncAttemptStatus.IDLE) {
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

    client.onWebSocketStatusChanged.add((connected) => {
        lastSuccess = undefined;

        if (connected) {
            retryingStartup = false;
        }
    });

    if (port !== undefined) {
        cleanup.defer(await serveHealth(port, status));
    }

    cleanup.defer(
        watchVault(root, client, settings.ignorePatterns, (ready) => {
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
