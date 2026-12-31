import { Command, Option } from "commander";
import {
    DEFAULT_SETTINGS,
    type SyncSettings,
    LogLevel,
    validateServerUrl,
    isValidVaultName
} from "sync-client";
import {
    loadClientConfig,
    healthPort,
    parseRetryInterval,
    type ClientOptions
} from "./config";
import { SYNC_INTERVAL_MS } from "./consts";
import packageJson from "../package.json";

interface Options {
    localPath: string;
    settings: SyncSettings & { syncIntervalMs: number };
    quiet: boolean;
    logLevel: LogLevel;
    healthPort: number | undefined;
    configPath?: string;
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
        "--websocket-retry-interval-ms <ms>",
        "WebSocket retry interval",
        "WEBSOCKET_RETRY_INTERVAL_MS",
        parseRetryInterval
    );
    option("--log-level <level>", "Minimum log severity", "LOG_LEVEL");

    program.option(
        "-q, --quiet",
        "Suppress startup banner and transfer progress (VAULTLINK_QUIET=true or false)"
    );

    // Commander can otherwise consume an unknown long option as a value.
    for (let index = 2; index < argv.length; index++) {
        const flag = argv[index];
        const setting = program.options.find(
            ({ long, short }) => flag === long || flag === short
        );
        if (setting?.required !== true) {
            continue;
        }

        index++;
        if (argv[index]?.startsWith("--") === true) {
            throw Error(
                `Missing value for ${flag}. Use ${setting.long}=<value> for values starting with --.`
            );
        }
    }

    program.parse(argv);

    const overrides = program.opts<ClientOptions & { config?: string }>();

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
        settings: {
            ...DEFAULT_SETTINGS,
            isSyncEnabled: true,
            remoteUri: baseUrl(required(options.remoteUri, "--remote-uri")),
            vaultName: vaultName(required(options.vaultName, "--vault-name")),
            token: token(required(options.token, "--token")),
            webSocketRetryIntervalMs:
                options.websocketRetryIntervalMs ??
                DEFAULT_SETTINGS.webSocketRetryIntervalMs,
            syncIntervalMs: SYNC_INTERVAL_MS
        },
        logLevel,
        quiet: options.quiet ?? false,
        healthPort: healthPort(options.healthPort)
    };
}

function baseUrl(value: string): string {
    try {
        return validateServerUrl(value).href.replace(/\/+$/u, "");
    } catch {
        throw Error(
            "--remote-uri requires an HTTP(S) base URL without credentials, query or fragment"
        );
    }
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

function required(value: string | undefined, flag: string): string {
    if (value === undefined || value.trim().length === 0) {
        throw new Error(`required option '${flag}' not specified`);
    }

    return value;
}
