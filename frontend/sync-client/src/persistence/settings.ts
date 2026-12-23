import { Minimatch } from "minimatch";
import type { Logger } from "../tracing/logger";
import {
    getPathKey,
    isInternalPath,
    isWriteTemporaryPath
} from "../utils/portable-path";
import type { RelativePath } from "./state";

export interface SyncSettings {
    remoteUri: string;
    token: string;
    vaultName: string;
    isSyncEnabled: boolean;
    maxFileSizeMB: number;
    ignorePatterns: string[];
    webSocketRetryIntervalMs: number;
    requestTimeoutMs: number;
    networkRetryIntervalMs: number;
    syncIntervalMs?: number | undefined;
}

export const DEFAULT_SETTINGS: SyncSettings = {
    remoteUri: "",
    token: "",
    vaultName: "default",
    isSyncEnabled: false,
    maxFileSizeMB: Infinity,
    ignorePatterns: [],
    webSocketRetryIntervalMs: 3500,
    requestTimeoutMs: 30_000,
    networkRetryIntervalMs: 1000,
    syncIntervalMs: undefined
};

export function resolveSettings(
    partial: Partial<SyncSettings> | undefined
): SyncSettings {
    return {
        ...DEFAULT_SETTINGS,
        ...structuredClone(partial ?? {}),
        // JSON stores Infinity as null. Preserve explicit limits, including zero.
        maxFileSizeMB: partial?.maxFileSizeMB ?? DEFAULT_SETTINGS.maxFileSizeMB
    };
}

export function getVaultKey(
    settings: Partial<SyncSettings> | undefined
): string {
    const resolved = { ...DEFAULT_SETTINGS, ...settings };

    return JSON.stringify([
        resolved.remoteUri.replace(/\/$/u, ""),
        resolved.vaultName.trim().toLowerCase()
    ]);
}

export function redactSettings(value: Partial<SyncSettings>): object {
    return {
        ...value,
        ...(value.token === undefined ? {} : { token: "[REDACTED]" })
    };
}

// Obsidian configuration directories can be renamed. Protect both clients' state
// and its temporary/backup siblings independently of user-supplied ignore globs.
const clientMetadata =
    /^(?:\.vaultlink(?:\/|$)|(?:.*\/)?plugins\/vault-link\/data\.json(?:[./]|$))/iu;

export function createIgnoreMatcher(
    globs: readonly string[],
    logger?: Logger
): (path: RelativePath) => boolean {
    const patterns = globs
        .map((glob) => new Minimatch(glob, { dot: true }))
        .filter((pattern) => {
            if (pattern.makeRe() !== false) {
                return true;
            }

            logger?.warn(
                `Failed to parse '${pattern.pattern}' as a glob pattern, skipping it`
            );

            return false;
        });

    return (path) => {
        if (
            isInternalPath(path) ||
            isWriteTemporaryPath(path) ||
            clientMetadata.test(path)
        ) {
            return true;
        }

        // An excluded directory excludes its descendants on scans and downloads.
        let prefix = path;

        while (prefix) {
            const entry = prefix;

            if (
                patterns.some(
                    (pattern) =>
                        pattern.match(entry) || pattern.match(entry + "/")
                )
            ) {
                return true;
            }

            const slash = prefix.lastIndexOf("/");
            if (slash < 0) {
                break;
            }

            prefix = prefix.slice(0, slash);
        }

        return false;
    };
}

export function settingsEffects(
    before: SyncSettings,
    after: SyncSettings
): {
    reconnect: boolean;
    rescan: boolean;
    rescheduleSync: boolean;
    rescheduleSocket: boolean;
} {
    const reconnect =
        before.isSyncEnabled !== after.isSyncEnabled ||
        before.remoteUri !== after.remoteUri ||
        before.vaultName !== after.vaultName ||
        before.token !== after.token;

    return {
        reconnect,
        rescan:
            reconnect ||
            before.maxFileSizeMB !== after.maxFileSizeMB ||
            before.ignorePatterns.length !== after.ignorePatterns.length ||
            before.ignorePatterns.some(
                (pattern, i) => pattern !== after.ignorePatterns[i]
            ),
        rescheduleSync:
            before.syncIntervalMs !== after.syncIntervalMs ||
            before.networkRetryIntervalMs !== after.networkRetryIntervalMs,
        rescheduleSocket:
            before.webSocketRetryIntervalMs !== after.webSocketRetryIntervalMs
    };
}

export class FilePolicy {
    private readonly matches: (path: RelativePath) => boolean;
    private readonly metadataKey: string | undefined;

    public constructor(
        private readonly settings: SyncSettings,
        metadataPath?: RelativePath,
        logger?: Logger
    ) {
        this.matches = createIgnoreMatcher(settings.ignorePatterns, logger);
        this.metadataKey =
            metadataPath === undefined ? undefined : getPathKey(metadataPath);
    }

    public isIgnored(path: RelativePath): boolean {
        const file = this.metadataKey;

        if (file !== undefined) {
            const candidate = getPathKey(path);

            if (
                candidate === file ||
                candidate.startsWith(file + ".") ||
                candidate.startsWith(file + "/")
            ) {
                return true;
            }
        }

        return this.matches(path);
    }

    public isOversized(size: number): boolean {
        return size > this.settings.maxFileSizeMB * 1024 * 1024;
    }

    public isProtected(path: RelativePath, size: number): boolean {
        return this.isIgnored(path) || this.isOversized(size);
    }
}
