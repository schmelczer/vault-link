import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { MAX_PORT, MAX_TIMER_DELAY_MS } from "./consts";

// Commander uses these names for the corresponding long options.
export interface ClientOptions {
    localPath?: string;
    remoteUri?: string;
    token?: string;
    vaultName?: string;
    websocketRetryIntervalMs?: number;
    logLevel?: string;
    healthPort?: number;
    quiet?: boolean;
}

export function parseRetryInterval(value: string): number {
    return positiveInteger(
        value,
        MAX_TIMER_DELAY_MS,
        `--websocket-retry-interval-ms requires an integer between 1 and ${MAX_TIMER_DELAY_MS}`
    );
}

export function healthPort(configPort?: number): number | undefined {
    const value = process.env.VAULTLINK_HEALTH_PORT;
    return value === undefined ? configPort : parseHealthPort(value);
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
                options.healthPort = parseHealthPort(numericOption(value, key));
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

            case "websocket_retry_interval_ms":
                options.websocketRetryIntervalMs = parseRetryInterval(
                    numericOption(value, key)
                );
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

function positiveInteger(value: string, max: number, message: string): number {
    const number = Number(value);

    if (!/^\d+$/u.test(value) || number < 1 || number > max) {
        throw new Error(message);
    }

    return number;
}

function parseHealthPort(value: string): number {
    return positiveInteger(
        value,
        MAX_PORT,
        `health_port must be between 1 and ${MAX_PORT}`
    );
}

function numericOption(value: unknown, key: string): string {
    if (typeof value !== "number") {
        throw new Error(`${key} must be a number`);
    }

    return String(value);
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
