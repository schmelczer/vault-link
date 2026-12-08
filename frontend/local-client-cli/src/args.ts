import { Command, Option } from "commander";
import packageJson from "../package.json";
import { LogLevel } from "sync-client";

interface CliArgs {
    remoteUri: string;
    token: string;
    vaultName: string;
    localPath: string;
    maxFileSizeMB?: number;
    ignorePatterns?: string[];
    webSocketRetryIntervalMs?: number;
    logLevel: LogLevel;
    health?: string;
    quiet: boolean;
}

const VALID_PROTOCOLS = ["http://", "https://"];

const REQUIRED_OPTIONS = {
    localPath: {
        flags: "-l, --local-path <path>",
        env: "VAULTLINK_LOCAL_PATH"
    },
    remoteUri: {
        flags: "-r, --remote-uri <uri>",
        env: "VAULTLINK_REMOTE_URI"
    },
    token: { flags: "-t, --token <token>", env: "VAULTLINK_TOKEN" },
    vaultName: {
        flags: "-v, --vault-name <name>",
        env: "VAULTLINK_VAULT_NAME"
    }
} as const;

function requireOption(
    value: string | undefined,
    name: keyof typeof REQUIRED_OPTIONS
): string {
    if (value === undefined || value.trim() === "") {
        const { flags, env } = REQUIRED_OPTIONS[name];
        throw new Error(
            `required option '${flags}' not specified (or set ${env})`
        );
    }
    return value;
}

function parseFileSize(value: string): number {
    const mb = Number(value);
    if (
        !/^\d+(?:\.\d+)?$/u.test(value) ||
        !Number.isFinite(mb) ||
        mb * 1024 * 1024 > Number.MAX_SAFE_INTEGER
    ) {
        throw new Error(
            "--max-file-size-mb requires a nonnegative decimal size in MB"
        );
    }
    return mb;
}

function parseRetryInterval(value: string): number {
    const ms = Number(value);
    if (
        !/^\d+$/u.test(value) ||
        !Number.isSafeInteger(ms) ||
        ms < 1 ||
        ms > 2_147_483_647
    ) {
        throw new Error(
            "--websocket-retry-interval-ms requires an integer between 1 and 2147483647"
        );
    }
    return ms;
}

export function parseArgs(argv: string[]): CliArgs {
    const program = new Command();

    program
        .name("vaultlink")
        .description(
            "VaultLink Local CLI - Sync your vault to the local filesystem"
        )
        .version(packageJson.version)
        .addOption(
            new Option(
                REQUIRED_OPTIONS.localPath.flags,
                "Local directory path to sync"
            ).env(REQUIRED_OPTIONS.localPath.env)
        )
        .addOption(
            new Option(
                REQUIRED_OPTIONS.remoteUri.flags,
                "HTTP or HTTPS base URL of the sync server"
            ).env(REQUIRED_OPTIONS.remoteUri.env)
        )
        .addOption(
            new Option(
                REQUIRED_OPTIONS.token.flags,
                "Authentication token"
            ).env(REQUIRED_OPTIONS.token.env)
        )
        .addOption(
            new Option(REQUIRED_OPTIONS.vaultName.flags, "Vault name").env(
                REQUIRED_OPTIONS.vaultName.env
            )
        )
        .addOption(
            new Option(
                "--max-file-size-mb <number>",
                "[OPTIONAL] Maximum file size in MB"
            )
                .argParser(parseFileSize)
                .env("VAULTLINK_MAX_FILE_SIZE_MB")
        )
        .addOption(
            new Option(
                "--ignore-pattern <pattern...>",
                "[OPTIONAL] Patterns to ignore (can be specified multiple times)"
            ).env("VAULTLINK_IGNORE_PATTERNS")
        )
        .addOption(
            new Option(
                "--websocket-retry-interval-ms <number>",
                "[OPTIONAL] WebSocket retry interval in milliseconds"
            )
                .argParser(parseRetryInterval)
                .env("VAULTLINK_WEBSOCKET_RETRY_INTERVAL_MS")
        )
        .addOption(
            new Option(
                "--log-level <level>",
                "[OPTIONAL] Log level (DEBUG, INFO, WARNING, ERROR)"
            )
                .default("INFO")
                .env("VAULTLINK_LOG_LEVEL")
        )
        .addOption(
            new Option(
                "--health <path>",
                "[OPTIONAL] Path to health status file for Docker healthcheck"
            ).env("VAULTLINK_HEALTH")
        )
        .addOption(
            new Option(
                "-q, --quiet",
                "[OPTIONAL] Suppress startup banner for non-interactive use"
            ).env("VAULTLINK_QUIET")
        )
        .addHelpText(
            "after",
            `
Examples:
  $ vaultlink -l ./my-vault -r https://sync.example.com -t mytoken -v default
  $ vaultlink -l ./my-vault -r https://sync.example.com -t mytoken -v default \\
    --ignore-pattern ".git/**" --ignore-pattern "**/*.tmp"
  $ vaultlink -l ./my-vault -r https://sync.example.com -t mytoken -v default \\
    --log-level DEBUG --quiet

Environment variables:
  All options can be configured via VAULTLINK_ prefixed environment variables.
  CLI arguments take precedence over environment variables.
`
        );

    program.parse(argv);

    /* eslint-disable @typescript-eslint/no-unsafe-type-assertion */
    const opts = program.opts();
    const localPath = opts.localPath as string | undefined;
    const remoteUri = opts.remoteUri as string | undefined;
    const token = opts.token as string | undefined;
    const vaultName = opts.vaultName as string | undefined;
    const maxFileSizeMb = opts.maxFileSizeMb as number | undefined;
    const ignorePattern = opts.ignorePattern as string[] | undefined;
    const websocketRetryIntervalMs = opts.websocketRetryIntervalMs as
        | number
        | undefined;
    const logLevelStr = (opts.logLevel as string | undefined) ?? "INFO";
    const health = opts.health as string | undefined;
    const quiet = (opts.quiet as boolean | undefined) ?? false;
    /* eslint-enable @typescript-eslint/no-unsafe-type-assertion */

    const requiredLocalPath = requireOption(localPath, "localPath");
    const requiredRemoteUri = requireOption(remoteUri, "remoteUri");
    const requiredToken = requireOption(token, "token");
    const requiredVaultName = requireOption(vaultName, "vaultName");

    // Validate remote URI protocol
    if (
        !VALID_PROTOCOLS.some((prefix) => requiredRemoteUri.startsWith(prefix))
    ) {
        throw new Error(
            `Invalid remote URI '${requiredRemoteUri}'. Must start with ${VALID_PROTOCOLS.join(", ")}`
        );
    }

    // Validate and parse log level
    const logLevelUpper = logLevelStr.toUpperCase();
    const validLogLevels = Object.values(LogLevel);
    const isLogLevel = (value: string): value is LogLevel => {
        return (validLogLevels as readonly string[]).includes(value);
    };
    if (!isLogLevel(logLevelUpper)) {
        throw new Error(
            `Invalid log level '${logLevelStr}'. Valid values are: ${validLogLevels.join(", ")}`
        );
    }
    const logLevel = logLevelUpper;

    return {
        localPath: requiredLocalPath,
        remoteUri: requiredRemoteUri,
        token: requiredToken,
        vaultName: requiredVaultName,
        maxFileSizeMB: maxFileSizeMb,
        ignorePatterns: ignorePattern,
        webSocketRetryIntervalMs: websocketRetryIntervalMs,
        logLevel,
        health,
        quiet
    };
}
