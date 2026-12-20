import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";

// Commander uses these names for the corresponding long options.
export interface ClientOptions {
    localPath?: string;
    remoteUri?: string;
    token?: string;
    vaultName?: string;
    maxFileSizeMb?: number;
    ignorePattern?: string[];
    websocketRetryIntervalMs?: number;
    logLevel?: string;
    healthPort?: number;
    quiet?: boolean;
}

export function parseFileSize(value: string): number {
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

export function parseRetryInterval(value: string): number {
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

export function parseHealthPort(value: string): number {
    const port = Number(value);
    if (!/^\d+$/u.test(value) || port < 1 || port > 65535) {
        throw new Error("health_port must be between 1 and 65535");
    }

    return port;
}

export function healthPort(configPort?: number): number | undefined {
    const value = process.env.VAULTLINK_HEALTH_PORT;
    return value === undefined ? configPort : parseHealthPort(value);
}

function nonemptyString(value: unknown, key: string): string {
    if (typeof value !== "string" || value.trim() === "") {
        throw new Error(`${key} must be a nonempty string`);
    }

    return value;
}

function isMapping(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function loadClientConfig(file: string): ClientOptions {
    const source = readFileSync(file, "utf8");
    let document: unknown = undefined;

    try {
        document = parse(source, { prettyErrors: false, stringKeys: true });
    } catch {
        // YAML syntax errors may include the line containing the access token.
        throw new Error(`Invalid YAML in ${file}`);
    }

    if (!isMapping(document)) {
        throw new Error(`Expected a YAML mapping in ${file}`);
    }

    const options: ClientOptions = {};

    for (const [key, value] of Object.entries(document)) {
        switch (key) {
            case "local_path":
                options.localPath = resolve(
                    dirname(file),
                    nonemptyString(value, key)
                );
                break;

            case "health_port":
                if (typeof value !== "number") {
                    throw new Error(`${key} must be a number`);
                }
                options.healthPort = parseHealthPort(String(value));
                break;

            case "remote_uri":
                options.remoteUri = nonemptyString(value, key);
                break;

            case "vault_name":
                options.vaultName = nonemptyString(value, key);
                break;

            case "token":
                options.token = nonemptyString(value, key);
                break;

            case "log_level":
                options.logLevel = nonemptyString(value, key);
                break;

            case "max_file_size_mb":
                if (typeof value !== "number") {
                    throw new Error(`${key} must be a number`);
                }
                options.maxFileSizeMb = parseFileSize(String(value));
                break;

            case "websocket_retry_interval_ms":
                if (typeof value !== "number") {
                    throw new Error(`${key} must be a number`);
                }
                options.websocketRetryIntervalMs = parseRetryInterval(
                    String(value)
                );
                break;

            case "ignore_patterns":
                if (
                    !Array.isArray(value) ||
                    !value.every(
                        (item: unknown): item is string =>
                            typeof item === "string" && item.length > 0
                    )
                ) {
                    throw new Error(`${key} must be a list of strings`);
                }
                options.ignorePattern = value;
                break;

            case "quiet":
                if (typeof value !== "boolean") {
                    throw new Error(`${key} must be a boolean`);
                }
                options.quiet = value;
                break;

            default:
                throw new Error(`Unknown option '${key}' in ${file}`);
        }
    }

    return options;
}
