import { isValidVaultName } from "../utils/is-valid-vault-name";
import { SyncError } from "../errors/sync-error";

export interface SyncSettings {
    remoteUri: string;
    token: string;
    vaultName: string;
    isSyncEnabled: boolean;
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
    webSocketRetryIntervalMs: 3500,
    requestTimeoutMs: 30_000,
    networkRetryIntervalMs: 1000,
    syncIntervalMs: undefined
};

export function validateServerUrl(value: string): URL {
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

    return url;
}

export function validateSettings(settings: Partial<SyncSettings>): void {
    if (settings.vaultName?.includes("\uFEFF") === true) {
        throw SyncError.settings(
            "Remove the invisible byte order mark from the vault name."
        );
    }

    if (
        settings.vaultName !== undefined &&
        !isValidVaultName(settings.vaultName)
    ) {
        throw SyncError.settings("Enter a valid vault name.");
    }

    for (const name of [
        "requestTimeoutMs",
        "networkRetryIntervalMs",
        "webSocketRetryIntervalMs",
        "syncIntervalMs"
    ] as const) {
        const delay = settings[name];
        if (
            delay !== undefined &&
            (!Number.isSafeInteger(delay) || delay < 0 || delay > 2_147_483_647)
        ) {
            throw SyncError.settings(
                `Invalid interval for ${name}. Use whole milliseconds between 0 and 2147483647.`
            );
        }
    }

    if ("remoteUri" in settings || settings.isSyncEnabled === true) {
        validateServerUrl(settings.remoteUri ?? "");
    }
}

export function resolveSettings(
    partial: Partial<SyncSettings> = {}
): SyncSettings {
    validateSettings(partial);

    return { ...DEFAULT_SETTINGS, ...supportedSettings(partial) };
}

// Persist only supported settings, even when loading an older checkpoint.
export function supportedSettings(
    settings: Partial<SyncSettings>
): Partial<SyncSettings> {
    return Object.fromEntries(
        Object.entries(settings).filter(([key]) =>
            Object.hasOwn(DEFAULT_SETTINGS, key)
        )
    );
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

export function settingsEffects(
    before: SyncSettings,
    after: SyncSettings
): {
    reconnect: boolean;
    rescheduleSync: boolean;
    rescheduleSocket: boolean;
} {
    return {
        reconnect:
            before.isSyncEnabled !== after.isSyncEnabled ||
            before.remoteUri !== after.remoteUri ||
            before.vaultName !== after.vaultName ||
            before.token !== after.token,
        rescheduleSync:
            before.syncIntervalMs !== after.syncIntervalMs ||
            before.networkRetryIntervalMs !== after.networkRetryIntervalMs,
        rescheduleSocket:
            before.webSocketRetryIntervalMs !== after.webSocketRetryIntervalMs
    };
}
