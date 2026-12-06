import type { RelativePath } from "./store";
import type { Logger } from "../tracing/logger";
import { makeRe } from "minimatch";
import { isInternalPath } from "../utils/portable-path";
import { Lock } from "../utils/data-structures/locks";
import { EventListeners } from "../utils/data-structures/event-listeners";

export interface SyncSettings {
    remoteUri: string;
    token: string;
    vaultName: string;
    isSyncEnabled: boolean;
    maxFileSizeMB: number;
    ignorePatterns: string[];
    webSocketRetryIntervalMs: number;
    diffCacheSizeMB: number;
    requestTimeoutMs: number;
    networkRetryIntervalMs: number;
    syncIntervalMs?: number;
}

export const DEFAULT_SETTINGS: SyncSettings = {
    remoteUri: "",
    token: "",
    vaultName: "default",
    isSyncEnabled: false,
    maxFileSizeMB: 10,
    ignorePatterns: [],
    webSocketRetryIntervalMs: 3500,
    diffCacheSizeMB: 4,
    requestTimeoutMs: 30_000,
    networkRetryIntervalMs: 1000,
    syncIntervalMs: undefined
};

export function getVaultKey(
    settings: Partial<SyncSettings> | undefined
): string {
    const resolved = { ...DEFAULT_SETTINGS, ...settings };
    return JSON.stringify([
        resolved.remoteUri.replace(/\/$/u, ""),
        resolved.vaultName
    ]);
}

export class Settings {
    public readonly onSettingsChanged = new EventListeners<
        (newSettings: SyncSettings, oldSettings: SyncSettings) => unknown
    >();

    private settings: SyncSettings;
    private ignorePatterns: RegExp[];
    private readonly lock: Lock = new Lock();

    public constructor(
        private readonly logger: Logger,
        initialState: Partial<SyncSettings> | undefined,
        private readonly saveData: (data: SyncSettings) => Promise<void>
    ) {
        this.settings = {
            ...DEFAULT_SETTINGS,
            ...structuredClone(initialState ?? {})
        };

        this.ignorePatterns = this.compileIgnorePatterns(
            this.settings.ignorePatterns
        );

        this.logger.debug(
            `Loaded settings: ${JSON.stringify(Settings.redactSettings(this.settings), null, 2)}`
        );
    }

    private static redactSettings(value: Partial<SyncSettings>): object {
        return {
            ...value,
            ...(value.token === undefined ? {} : { token: "[REDACTED]" })
        };
    }

    public isIgnored(path: RelativePath): boolean {
        return (
            isInternalPath(path) ||
            this.ignorePatterns.some((pattern) => pattern.test(path))
        );
    }

    public isOversized(size: number): boolean {
        return size > this.settings.maxFileSizeMB * 1024 * 1024;
    }

    public getSettings(): SyncSettings {
        return {
            ...this.settings,
            ignorePatterns: [...this.settings.ignorePatterns]
        };
    }

    public async setSetting<T extends keyof SyncSettings>(
        key: T,
        value: SyncSettings[T]
    ): Promise<void> {
        await this.setSettings({
            [key]: value
        });
    }

    public async setSettings(
        value: Partial<SyncSettings>,
        notify = true
    ): Promise<void> {
        const update = structuredClone(value);

        const change = await this.lock.withLock(async () => {
            this.logger.debug(
                `Updating settings with: ${JSON.stringify(Settings.redactSettings(update))}`
            );

            const oldSettings = this.getSettings();
            const next = { ...this.settings, ...update };
            await this.saveData(next);
            this.settings = next;

            if (update.ignorePatterns !== undefined) {
                this.ignorePatterns = this.compileIgnorePatterns(
                    next.ignorePatterns
                );
            }

            return [this.getSettings(), oldSettings] as const;
        });

        // Listeners can themselves update settings. Never await them while
        // holding a lock needed by the operation they invoke.
        if (notify) {
            await this.onSettingsChanged.triggerAsync(...change);
        }
    }

    private compileIgnorePatterns(globs: readonly string[]): RegExp[] {
        return (
            globs
                .map((pattern) => {
                    const result = makeRe(pattern, { dot: true });
                    if (result === false) {
                        this.logger.warn(
                            `Failed to parse ${pattern}' as a glob pattern, skipping it`
                        );
                    }

                    return result;
                })
                // eslint-disable-next-line no-restricted-syntax -- Filtering out false values, not removing a specific item
                .filter((pattern) => pattern !== false)
        );
    }
}
