import { Notice, Plugin, MarkdownView, FileSystemAdapter } from "obsidian";
import "../../../manifest.json";
import { DiagnosticsModal } from "./views/diagnostics";
import { HistoryView } from "./views/history/history-view";
import { StatusBar } from "./views/status-bar/status-bar";
import { LogsView } from "./views/logs/logs-view";
import {
    SyncClient,
    CLIENT_DATA_FILENAME,
    incrementalPersistence,
    type MetadataPersistenceProvider,
    type StoredClient
} from "sync-client";
import { logToConsole } from "./utils/debugging";
import {
    ObsidianFileSystemOperations,
    type ObsidianDisk,
    type OpenNote
} from "./obsidian-file-system";
import { MobileFileSystemOperations } from "./mobile-file-system";
import { mobileCheckpointFiles } from "./checkpoint";
import { SyncSettingsTab } from "./views/settings/settings-tab";
import { registerEditorSync } from "./views/editor-sync";

const IS_DEBUG_BUILD = process.env.NODE_ENV === "development";

export function pluginPersistence(
    persistence: MetadataPersistenceProvider,
    metadataPath: string,
    configDir: string
): MetadataPersistenceProvider {
    return {
        vaultRelativePath: metadataPath,
        supportsSharedTables: persistence.supportsSharedTables === true,
        load: async (): Promise<StoredClient> => {
            const stored = (await persistence.load()) ?? {};
            const saved = stored.settings?.ignorePatterns;
            const config = `${configDir}/**`;
            const patterns = saved ?? [
                config,
                ".git/**",
                ".trash/**",
                "**/.DS_Store"
            ];

            // Respect explicit removals, including an empty list. If the
            // configuration directory moved, protect the new name by default.
            const moved =
                "configDir" in stored && stored.configDir !== configDir;
            const ignorePatterns =
                moved && !patterns.includes(config)
                    ? [...patterns, config]
                    : patterns;

            return {
                ...stored,
                settings: { ...stored.settings, ignorePatterns }
            };
        },
        save: async (stored, changedIds): Promise<void> => {
            const data = { ...stored, configDir };
            await persistence.save(data, changedIds);
        }
    };
}

export default class VaultLinkPlugin extends Plugin {
    private syncClient: SyncClient | undefined;
    private settingsTab: SyncSettingsTab | undefined;

    public override async onload(): Promise<void> {
        const lifetime = new AbortController();

        this.register(() => {
            lifetime.abort();
        });

        this.app.workspace.onLayoutReady(async () =>
            this.startSyncClient(lifetime.signal).catch((error: unknown) => {
                if (!lifetime.signal.aborted) {
                    new Notice(`VaultLink could not start: ${String(error)}`);
                }
            })
        );
    }

    public override onUserEnable(): void {
        new Notice(
            "VaultLink has been enabled, check out the docs for tips on getting started!"
        );

        void this.activateView(HistoryView.TYPE).catch((e: unknown) => {
            this.syncClient?.logger.error(
                `Failed to open history view on enable: ${e}`
            );
        });

        void this.activateView(LogsView.TYPE).catch((e: unknown) => {
            this.syncClient?.logger.error(
                `Failed to open logs view on enable: ${e}`
            );
        });

        this.openSettings();
    }

    public openSettings(): void {
        // eslint-disable-next-line
        (this.app as any).setting.open(); // this is undocumented

        // eslint-disable-next-line
        (this.app as any).setting.openTab(this.settingsTab); // this is undocumented
    }

    public closeSettings(): void {
        // eslint-disable-next-line
        (this.app as any).setting.close(); // this is undocumented
    }

    public async activateView(type: string): Promise<void> {
        const { workspace } = this.app;

        const [existing] = workspace.getLeavesOfType(type);
        const leaf = existing ?? workspace.getRightLeaf(false);

        if (!existing) {
            await leaf?.setViewState({ type, active: true });
        }

        if (leaf) {
            await workspace.revealLeaf(leaf);
        }
    }

    private async startSyncClient(signal: AbortSignal): Promise<void> {
        if (signal.aborted) {
            return;
        }

        // eslint-disable-next-line
        if ((globalThis as any).VAULT_LINK_RUNNING_INSTANCE) {
            throw new Error(
                "Another instance of VaultLink is already running. Please disable the duplicate instance."
            );
        }

        // eslint-disable-next-line
        (globalThis as any).VAULT_LINK_RUNNING_INSTANCE = this;

        this.register(() => {
            // eslint-disable-next-line
            (globalThis as any).VAULT_LINK_RUNNING_INSTANCE = null;
        });

        const client = await this.createSyncClient();

        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Unload can abort while creation is pending.
        if (signal.aborted) {
            await client.destroy();
            return;
        }

        this.syncClient = client;

        this.register(async () => {
            this.syncClient = undefined;

            await client.destroy();
        });

        this.registerObsidianExtensions(client);

        await client.start();
    }

    private async createSyncClient(): Promise<SyncClient> {
        const { vault } = this.app;
        const pluginDir =
            this.manifest.dir ??
            `${vault.configDir}/plugins/${this.manifest.id}`;
        const metadataPath = `${pluginDir}/${CLIENT_DATA_FILENAME}`;

        const { disk, persistence } = await this.storageAdapters(metadataPath);

        const client = await SyncClient.create({
            fs: ObsidianFileSystemOperations.create(
                disk,
                (path) => this.findOpenNote(path),
                async (from, to) => {
                    // Keep open notes attached to their files as the folder moves.
                    const folder = vault.getFolderByPath(from);
                    if (folder) {
                        await vault.rename(folder, to);
                    } else {
                        await disk.renameDirectory(from, to);
                    }
                }
            ),
            persistence: pluginPersistence(
                persistence,
                metadataPath,
                vault.configDir
            )
        });

        if (IS_DEBUG_BUILD) {
            logToConsole(client);
        }

        return client;
    }

    private async storageAdapters(metadataPath: string): Promise<{
        disk: ObsidianDisk;
        persistence: MetadataPersistenceProvider;
    }> {
        const { vault } = this.app;

        if (vault.adapter instanceof FileSystemAdapter) {
            // Keep Node modules unevaluated on mobile.
            const {
                NodeFileSystemOperations,
                JsonSnapshot,
                nodeCheckpointFiles
            } = await import(/* webpackMode: "eager" */ "sync-client/node");

            const root = vault.adapter.getBasePath();
            const file = `${root}/${metadataPath}`;

            return {
                disk: new NodeFileSystemOperations(root),
                persistence: incrementalPersistence(
                    new JsonSnapshot(file),
                    nodeCheckpointFiles(file)
                )
            };
        }

        return {
            disk: new MobileFileSystemOperations(vault.adapter),
            persistence: incrementalPersistence(
                {
                    load: this.loadData.bind(this),
                    save: this.saveData.bind(this)
                },
                mobileCheckpointFiles(vault.adapter, metadataPath)
            )
        };
    }

    private findOpenNote(path: string): OpenNote | undefined {
        const { vault, workspace } = this.app;
        const active = workspace.getActiveViewOfType(MarkdownView);
        const view =
            active?.file?.path === path && active.getMode() === "source"
                ? active
                : workspace
                      .getLeavesOfType("markdown")
                      .map((leaf) => leaf.view)
                      .find(
                          (candidate): candidate is MarkdownView =>
                              candidate instanceof MarkdownView &&
                              candidate.file?.path === path &&
                              candidate.getMode() === "source"
                      );
        const file = view?.file;

        if (!view || !file) {
            return undefined;
        }

        return {
            editor: view.editor,

            get loadedText(): string {
                return view.data;
            },

            save: async (): Promise<void> => {
                if (view.file === file) {
                    await view.save();
                }
            },
            rename: async (to): Promise<void> => {
                if (file.path !== path || vault.getFileByPath(path) !== file) {
                    throw new Error(`File moved before rename: ${path}`);
                }

                await vault.rename(file, to);
            }
        };
    }

    private registerObsidianExtensions(client: SyncClient): void {
        this.settingsTab = new SyncSettingsTab(this, client);
        this.addSettingTab(this.settingsTab);

        this.addCommand({
            id: "check-integrity",
            name: "Check sync and recover local files",
            callback: () => {
                new DiagnosticsModal(this.app, client).open();
            }
        });

        new StatusBar(this, client);

        this.registerView(
            HistoryView.TYPE,
            (leaf) => new HistoryView(client, leaf)
        );
        this.registerView(LogsView.TYPE, (leaf) => new LogsView(client, leaf));

        registerEditorSync(this, client);
        this.app.workspace.updateOptions();
        this.addRibbonIcons();
    }

    private addRibbonIcons(): void {
        this.addRibbonIcon(
            HistoryView.ICON,
            "Open VaultLink events",
            async (_: MouseEvent) => this.activateView(HistoryView.TYPE)
        );

        this.addRibbonIcon(
            LogsView.ICON,
            "Open VaultLink logs",
            async (_: MouseEvent) => this.activateView(LogsView.TYPE)
        );
    }
}
