import { Command, Option } from "commander";
import {
    createIgnoreMatcher,
    DEFAULT_SETTINGS,
    LogLevel,
    validateServerUrl,
    isValidVaultName
} from "sync-client";
import {
    loadClientConfig,
    isIgnorePatternList,
    parseFileSize,
    healthPort,
    parseRetryInterval,
    type ClientOptions
} from "./config";
import packageJson from "../package.json";

interface Options
    extends Required<Omit<ClientOptions, "logLevel" | "healthPort">> {
    logLevel: LogLevel;
    healthPort: number | undefined;
    configPath?: string;
    mode: "sync" | "preview";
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
            "--preview",
            "Preview the first sync and exit without changing files or connecting a folder"
        )
        .option(
            "--ignore-pattern <glob...>",
            "Exclude matching paths (VAULTLINK_IGNORE_PATTERNS accepts a JSON array)"
        )
        .option(
            "-q, --quiet",
            "Suppress startup banner and transfer progress (VAULTLINK_QUIET=true or false)"
        );
    program.parse(argv);

    const overrides = program.opts<
        ClientOptions & {
            config?: string;
            preview?: boolean;
        }
    >();

    // Commander accepts an option name as the value of a preceding option.
    // A standalone preview flag must never fall through to a live sync.
    if (argv.slice(2).includes("--preview") && overrides.preview !== true) {
        throw Error("Missing option value before --preview");
    }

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

        if (!isIgnorePatternList(globs)) {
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
        mode: overrides.preview === true ? "preview" : "sync",
        ...((overrides.config ?? "") && { configPath: overrides.config }),
        localPath: required(options.localPath, "--local-path"),
        remoteUri: baseUrl(required(options.remoteUri, "--remote-uri")),
        vaultName: vaultName(required(options.vaultName, "--vault-name")),
        token: token(required(options.token, "--token")),
        maxFileSizeMb: options.maxFileSizeMb ?? DEFAULT_SETTINGS.maxFileSizeMB,
        websocketRetryIntervalMs:
            options.websocketRetryIntervalMs ??
            DEFAULT_SETTINGS.webSocketRetryIntervalMs,
        logLevel,
        quiet: options.quiet ?? false,
        ignorePattern: ignorePatterns(options.ignorePattern ?? []),
        healthPort: healthPort(options.healthPort)
    };
}

function baseUrl(value: string): string {
    try {
        validateServerUrl(value);
    } catch {
        throw Error(
            "--remote-uri requires an HTTP(S) base URL without credentials, query or fragment"
        );
    }

    return new URL(value).href.replace(/\/+$/u, "");
}

function vaultName(value: string): string {
    if (!isValidVaultName(value)) {
        throw Error("Invalid --vault-name");
    }

    return value.trim().toLowerCase();
}

function token(value: string): string {
    if (value.trim() !== value || /[^ -~]/u.test(value)) {
        throw Error(
            "--token requires printable ASCII without leading or trailing spaces"
        );
    }

    return value;
}

function ignorePatterns(patterns: string[]): string[] {
    if (!isIgnorePatternList(patterns)) {
        throw Error("--ignore-pattern requires nonempty glob strings");
    }

    // Exclusions are combined with OR. A negated rule could exclude almost
    // everything or silently change the scope of an existing configuration.
    if (patterns.some((pattern) => pattern.startsWith("!"))) {
        throw Error(
            "Ignore patterns cannot start with !. Use \\! for a literal !."
        );
    }

    try {
        createIgnoreMatcher(patterns);
    } catch {
        throw Error("Invalid --ignore-pattern");
    }

    return patterns;
}

function required(value: string | undefined, flag: string): string {
    if (value === undefined || value.trim().length === 0) {
        throw new Error(`required option '${flag}' not specified`);
    }

    return value;
}
