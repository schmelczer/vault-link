import type { PathInput } from "../domain";
import { Minimatch } from "minimatch";
import { SyncError } from "../errors/errors";
import type { Logger } from "../tracing/logger";
import {
    getPathKey,
    isInternalPath,
    isWriteTemporaryPath,
    matchesPathOrAncestor
} from "../utils/portable-path";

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
    syncIntervalMs: number | undefined;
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

export function validateServerUrl(value: string): void {
    const url = typeof value === "string" ? URL.parse(value) : null;

    if (
        url === null ||
        !/^https?:\/\/[^/\s]/iu.test(value) ||
        /[?#\\\p{Cc}]/u.test(value) ||
        url.hostname === "" ||
        url.username ||
        url.password
    ) {
        throw SyncError.settings(
            "Enter an HTTP or HTTPS server URL without credentials, a query or a fragment."
        );
    }
}

export function validateSettings(settings: Partial<SyncSettings>): void {
    if (settings.vaultName?.includes("\uFEFF") === true) {
        throw SyncError.settings(
            "Remove the invisible byte order mark from the vault name."
        );
    }

    if ("remoteUri" in settings || settings.isSyncEnabled === true) {
        validateServerUrl(settings.remoteUri ?? "");
    }
}

export function resolveSettings(
    partial: Partial<SyncSettings> = {}
): SyncSettings {
    validateSettings(partial);

    return {
        ...DEFAULT_SETTINGS,
        ...structuredClone(partial),
        // JSON stores Infinity as null. Preserve explicit limits, including zero.
        maxFileSizeMB: partial.maxFileSizeMB ?? DEFAULT_SETTINGS.maxFileSizeMB
    };
}

export function getVaultKey(
    settings: Partial<SyncSettings> | undefined
): string {
    const resolved = { ...DEFAULT_SETTINGS, ...settings };

    return JSON.stringify([
        resolved.remoteUri.replace(/\/$/u, ""),
        resolved.vaultName
            .replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "")
            .toLowerCase()
    ]);
}

export function getVaultUrl({ remoteUri, vaultName }: SyncSettings): string {
    if (remoteUri === "") {
        throw SyncError.settings("Enter a server URL before connecting.");
    }

    return `${remoteUri.replace(/\/$/u, "")}/vaults/${encodeURIComponent(vaultName)}`;
}

export function redactSettings(value: Partial<SyncSettings>): object {
    return {
        ...value,
        ...(value.token === undefined ? {} : { token: "[REDACTED]" })
    };
}

const clientMetadata = /^\.vaultlink(?:\/|$)/iu;

// Keep path-specific exclusions in force when sync displaces a directory.
const folderSuffix = / \(conflict [^/]+?\)(?: \(\d+\))?(?=\/)/gu;

export function createIgnoreMatcher(
    globs: readonly string[],
    logger?: Logger
): (path: PathInput) => boolean {
    const patterns = globs.map((glob) => {
        const pattern = new Minimatch(glob, { dot: true, nocomment: true });

        if (pattern.makeRe() === false) {
            const message = `Invalid ignore pattern '${glob}'`;
            logger?.error(message);
            throw SyncError.settings(message);
        }

        return pattern;
    });

    const matches = (entry: string): boolean =>
        patterns.some(
            (pattern) => pattern.match(entry) || pattern.match(entry + "/")
        );

    const ignored = (path: string): boolean =>
        isInternalPath(path) ||
        isWriteTemporaryPath(path) ||
        clientMetadata.test(path) ||
        (patterns.length > 0 && matchesPathOrAncestor(path, matches));

    return (path) =>
        ignored(path) ||
        (path.includes(" (conflict ") &&
            ignored(path.replace(folderSuffix, "")));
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
    private readonly matches: (path: PathInput) => boolean;
    private readonly metadataKey: string | undefined;

    public constructor(
        private readonly settings: SyncSettings,
        metadataPath?: PathInput,
        logger?: Logger
    ) {
        this.matches = createIgnoreMatcher(settings.ignorePatterns, logger);
        this.metadataKey =
            metadataPath === undefined ? undefined : getPathKey(metadataPath);
    }

    public get maxFileBytes(): number {
        return this.settings.maxFileSizeMB * 1024 * 1024;
    }

    public isIgnored(path: PathInput): boolean {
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
        return size > this.maxFileBytes;
    }

    public containsMetadata(path: PathInput): boolean {
        return this.metadataKey?.startsWith(getPathKey(path) + "/") === true;
    }

    public isProtected(path: PathInput, size: number): boolean {
        return this.isIgnored(path) || this.isOversized(size);
    }
}
