import { Command, Option } from "commander";
import { DEFAULT_SETTINGS, LogLevel } from "sync-client";
import {
    loadClientConfig,
    parseFileSize,
    healthPort,
    parseRetryInterval,
    type ClientOptions
} from "./config";
import packageJson from "../package.json";

interface Options {
    localPath: string;
    remoteUri: string;
    vaultName: string;
    token: string;
    maxFileSizeMb: number;
    websocketRetryIntervalMs: number;
    ignorePattern: string[];
    quiet: boolean;
    logLevel: LogLevel;
    healthPort: number | undefined;
    configPath?: string;
}

function baseUrl(value: string): string {
    if (!URL.canParse(value)) {
        throw Error("Invalid --remote-uri");
    }

    const url = new URL(value);

    if (
        !/^https?:\/\/[^/\s]/iu.test(value) ||
        !["http:", "https:"].includes(url.protocol) ||
        !url.hostname ||
        url.username ||
        url.password ||
        /[?#\\\p{Cc}]/u.test(value)
    ) {
        throw Error(
            "--remote-uri requires an HTTP(S) base URL without credentials, query or fragment"
        );
    }

    return url.href.replace(/\/+$/u, "");
}

function vaultName(value: string): string {
    const name = value.trim().toLowerCase();
    if (!name || name === "." || name === ".." || /[/\\\p{Cc}]/u.test(value)) {
        throw Error("Invalid --vault-name");
    }

    return name;
}

function required(value: string | undefined, flag: string): string {
    if (value === undefined || value.trim().length === 0) {
        throw new Error(`required option '${flag}' not specified`);
    }

    return value;
}

export function parseArgs(argv: string[]): Options {
    const program = new Command()
        .name("vaultlink")
        .version(packageJson.version)
        .description("Sync a local folder with a VaultLink server")
        .addHelpText(
            "after",
            "\nUse vaultlink healthcheck to probe a running client."
        )
        .exitOverride();

    function option(
        flags: string,
        description: string,
        variable: string,
        parse?: (value: string) => number
    ): void {
        const setting = new Option(flags, description).env(
            "VAULTLINK_" + variable
        );

        if (parse) {
            setting.argParser(parse);
        }

        program.addOption(setting);
    }

    option(
        "--config <path>",
        "YAML settings file (flags override environment, then YAML)",
        "CONFIG"
    );
    option("-l, --local-path <path>", "Local vault directory", "LOCAL_PATH");
    option("-r, --remote-uri <url>", "HTTP or HTTPS server URL", "REMOTE_URI");
    option("-v, --vault-name <name>", "Server vault name", "VAULT_NAME");
    option("-t, --token <token>", "Authentication token", "TOKEN");

    option(
        "--max-file-size-mb <size>",
        "Maximum file size in MiB (default: unlimited)",
        "MAX_FILE_SIZE_MB",
        parseFileSize
    );

    option(
        "--websocket-retry-interval-ms <ms>",
        "WebSocket retry interval",
        "WEBSOCKET_RETRY_INTERVAL_MS",
        parseRetryInterval
    );
    option("--log-level <level>", "Minimum log severity", "LOG_LEVEL");

    program
        .option(
            "--ignore-pattern <glob...>",
            "Exclude matching paths (VAULTLINK_IGNORE_PATTERNS accepts a JSON array)"
        )
        .option(
            "-q, --quiet",
            "Suppress startup banner (VAULTLINK_QUIET=true or false)"
        );
    program.parse(argv);

    const overrides = program.opts<ClientOptions & { config?: string }>();

    if (
        overrides.ignorePattern === undefined &&
        process.env.VAULTLINK_IGNORE_PATTERNS !== undefined
    ) {
        let globs: unknown = undefined;

        try {
            globs = JSON.parse(process.env.VAULTLINK_IGNORE_PATTERNS);
        } catch {
            /* validated below */
        }

        if (
            !Array.isArray(globs) ||
            !globs.every(
                (p: unknown): p is string =>
                    typeof p === "string" && p.length > 0
            )
        ) {
            throw Error(
                "VAULTLINK_IGNORE_PATTERNS requires a JSON array of glob strings"
            );
        }

        overrides.ignorePattern = globs;
    }

    if (
        overrides.quiet === undefined &&
        process.env.VAULTLINK_QUIET !== undefined
    ) {
        const value = process.env.VAULTLINK_QUIET.toLowerCase();
        if (value !== "true" && value !== "false") {
            throw Error("VAULTLINK_QUIET must be true or false");
        }

        overrides.quiet = value === "true";
    }

    const options = {
        ...(overrides.config === undefined
            ? {}
            : loadClientConfig(overrides.config)),
        ...overrides
    };

    const logLevel = Object.values(LogLevel).find(
        (level) =>
            level.toUpperCase() ===
            (options.logLevel ?? LogLevel.INFO).toUpperCase()
    );

    if (logLevel === undefined) {
        throw Error("Invalid --log-level");
    }

    return {
        ...((overrides.config ?? "") && { configPath: overrides.config }),
        localPath: required(options.localPath, "--local-path"),
        remoteUri: baseUrl(required(options.remoteUri, "--remote-uri")),
        vaultName: vaultName(required(options.vaultName, "--vault-name")),
        token: required(options.token, "--token"),
        maxFileSizeMb: options.maxFileSizeMb ?? DEFAULT_SETTINGS.maxFileSizeMB,
        websocketRetryIntervalMs:
            options.websocketRetryIntervalMs ??
            DEFAULT_SETTINGS.webSocketRetryIntervalMs,
        logLevel,
        quiet: options.quiet ?? false,
        ignorePattern: options.ignorePattern ?? [],
        healthPort: healthPort(options.healthPort)
    };
}
