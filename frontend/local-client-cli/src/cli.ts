import { mkdir, realpath } from "node:fs/promises";
import * as path from "node:path";
import { Command, CommanderError, Option } from "commander";
import {
    AuthenticationError,
    DEFAULT_SETTINGS,
    Logger,
    PermanentSyncError,
    ServerVersionMismatchError,
    SyncAttemptStatus,
    SyncClient
} from "sync-client";
import { StreamingFiles } from "./streaming-files";
import { nodeTransport } from "./http";
import { loadClientConfig } from "./config";
import { parseArgs } from "./args";
import { checkHealth, serveHealth } from "./health";
import { watchVault } from "./file-watcher";
import { printLog } from "./logger-formatter";
import packageJson from "../package.json";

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

    await mkdir(root, { recursive: true });

    const disk = new StreamingFiles(root, {
        unsupported: (name): void => {
            logger.warn(`Skipping unsupported file: ${name}`);
        }
    });

    await disk.createDirectory(".vaultlink");

    const settings = {
        ...DEFAULT_SETTINGS,
        vaultName: args.vaultName,
        remoteUri: args.remoteUri,
        token: args.token,
        isSyncEnabled: true,
        maxFileSizeMB: args.maxFileSizeMb,
        webSocketRetryIntervalMs: args.websocketRetryIntervalMs,
        syncIntervalMs: 60_000,
        ignorePatterns: [
            ...args.ignorePattern,
            "**/.[gG][iI][tT]/**",
            "**/.[oO][bB][sS][iI][dD][iI][aA][nN]/**",
            "**/.[vV][aA][uU][lL][tT][lL][iI][nN][kK]/**"
        ]
    };

    const { VaultState } = await import(
        /* webpackMode: "eager" */ "./vault-state"
    );
    const config =
        args.configPath !== undefined && args.configPath.length > 0
            ? path.relative(
                  await realpath(root),
                  await realpath(args.configPath)
              )
            : "";

    const vaultConfig =
        config &&
        !path.isAbsolute(config) &&
        config !== ".." &&
        !config.startsWith(".." + path.sep)
            ? config.split(path.sep).join("/")
            : undefined;

    const state = VaultState.open(
        path.join(root, ".vaultlink"),
        settings,
        disk.verifyRoot,
        vaultConfig
    );
    const cleanup = new AsyncDisposableStack();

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

    try {
        const client = await SyncClient.create({
            fs: disk,
            transport: nodeTransport,
            persistence: state,
            logger,
            historyLimit: 0
        });

        cleanup.defer(async () => client.destroy());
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

        client.onSyncAttemptStatusChanged.add((current) => {
            if (current === SyncAttemptStatus.IDLE) {
                lastSuccess = performance.now();
            }

            if (current === SyncAttemptStatus.FAILED) {
                lastSuccess = undefined;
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
            watchVault(root, client, settings.ignorePatterns, (ready) => {
                watching = ready;
                lastSuccess = undefined;
            })
        );

        void client.start().catch((error: unknown) => {
            if (
                error instanceof AuthenticationError ||
                error instanceof ServerVersionMismatchError ||
                error instanceof PermanentSyncError
            ) {
                stopped.reject(error);
            }
            // The sync engine schedules retries for transient failures.
        });

        await stopped.promise;
    } finally {
        await cleanup.disposeAsync();
    }
}

void run().catch((error: unknown) => {
    if (error instanceof CommanderError) {
        process.exitCode = error.exitCode;
        return;
    }

    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
