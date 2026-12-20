import type {
    Editor,
    MarkdownFileInfo,
    TAbstractFile,
    WorkspaceLeaf
} from "obsidian";
import {
    Notice,
    Plugin,
    TFile,
    MarkdownView,
    FileSystemAdapter
} from "obsidian";
import "../manifest.json";
import { HistoryView } from "./views/history/history-view";
import { StatusBar } from "./views/status-bar/status-bar";
import { LogsView } from "./views/logs/logs-view";
import { StatusDescription } from "./views/status-description/status-description";
import {
    SyncClient,
    CLIENT_DATA_FILENAME,
    Logger,
    type FileSystemOperations,
    type MetadataPersistenceProvider
} from "sync-client";
import { rateLimit } from "./utils/editor-utils";
import {
    logToConsole,
    slowFetchFactory,
    slowWebSocketFactory
} from "./utils/debugging";
import {
    ObsidianFileSystemOperations,
    type OpenNote
} from "./obsidian-file-system";
import { MobileFileSystemOperations } from "./mobile-file-system";
import { SyncSettingsTab } from "./views/settings/settings-tab";
import { EditorStatusDisplayManager } from "./views/editor-status-display-manager/editor-status-display-manager";
import { remoteCursorsTheme } from "./views/cursors/remote-cursor-theme";
import {
    remoteCursorsPlugin,
    RemoteCursorsPluginValue
} from "./views/cursors/remote-cursors-plugin";
import { LocalCursorUpdateListener } from "./views/cursors/local-cursor-update-listener";
import { renderCursorsInFileExplorer } from "./views/cursors/file-explorer";

const MIN_WAIT_BETWEEN_UPDATES_IN_MS = 250;
const IS_DEBUG_BUILD = process.env.NODE_ENV === "development";

export default class VaultLinkPlugin extends Plugin {
    private readonly rateLimitedUpdatesPerFile = new Map<
        string,
        () => Promise<unknown>
    >();

    private syncClient: SyncClient | undefined;
    private settingsTab: SyncSettingsTab | undefined;

    public async onload(): Promise<void> {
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

    public onUserEnable(): void {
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

        let leaf: WorkspaceLeaf | null = null;
        const leaves = workspace.getLeavesOfType(type);

        if (leaves.length > 0) {
            [leaf] = leaves;
        } else {
            leaf = workspace.getRightLeaf(false);
            await leaf?.setViewState({ type: type, active: true });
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
            this.rateLimitedUpdatesPerFile.clear();

            await client.destroy();
        });

        this.registerObsidianExtensions(client);
        this.registerEditorEvents(client);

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
            fs: new ObsidianFileSystemOperations(disk, (path) =>
                this.findOpenNote(path)
            ),
            persistence: {
                vaultRelativePath: metadataPath,
                load: async () => {
                    const stored = await persistence.load();

                    return {
                        ...stored,
                        settings: {
                            ...stored?.settings,
                            ignorePatterns: [
                                ...new Set([
                                    ...(stored?.settings?.ignorePatterns ?? []),
                                    `${vault.configDir}/**`,
                                    ".git/**",
                                    ".trash/**",
                                    "**/.DS_Store"
                                ])
                            ]
                        }
                    };
                },
                save: async (stored) => persistence.save(stored)
            },
            ...(IS_DEBUG_BUILD
                ? {
                      fetch: slowFetchFactory(1),
                      webSocket: slowWebSocketFactory(1, new Logger())
                  }
                : {})
        });

        if (IS_DEBUG_BUILD) {
            logToConsole(client);
        }

        return client;
    }

    private async storageAdapters(metadataPath: string): Promise<{
        disk: FileSystemOperations;
        persistence: MetadataPersistenceProvider;
    }> {
        const { vault } = this.app;

        if (vault.adapter instanceof FileSystemAdapter) {
            // Keep Node modules unevaluated on mobile.
            const { NodeFileSystemOperations } = await import(
                /* webpackMode: "eager" */ "../../sync-client/node/node-filesystem"
            );
            const { ClientPersistence } = await import(
                /* webpackMode: "eager" */ "../../sync-client/node/client-persistence"
            );
            const root = vault.adapter.getBasePath();

            return {
                disk: new NodeFileSystemOperations(root),
                persistence: new ClientPersistence(`${root}/${metadataPath}`)
            };
        }

        return {
            disk: new MobileFileSystemOperations(vault.adapter),
            persistence: {
                load: this.loadData.bind(this),
                save: this.saveData.bind(this)
            }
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
        const statusDescription = new StatusDescription(client);

        this.settingsTab = new SyncSettingsTab({
            app: this.app,
            plugin: this,
            syncClient: client,
            statusDescription
        });
        this.addSettingTab(this.settingsTab);

        new StatusBar(this, client);

        this.registerView(HistoryView.TYPE, (leaf) => {
            const view = new HistoryView(client, leaf);
            this.register(async () => view.onClose());

            return view;
        });

        this.registerView(LogsView.TYPE, (leaf) => new LogsView(client, leaf));

        this.registerEditorExtension([remoteCursorsTheme, remoteCursorsPlugin]);

        client.onRemoteCursorsUpdated.add((cursors) => {
            RemoteCursorsPluginValue.setCursors(cursors, this.app);
            renderCursorsInFileExplorer(cursors, this.app);
        });

        const cursorListener = new LocalCursorUpdateListener(
            client,
            this.app.workspace
        );

        this.register(() => {
            cursorListener.dispose();
        });

        this.app.workspace.updateOptions();

        this.addRibbonIcons();

        const editorStatusDisplayManager = new EditorStatusDisplayManager(
            this,
            this.app.workspace,
            client
        );

        this.register(() => {
            editorStatusDisplayManager.dispose();
        });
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

    private registerEditorEvents(client: SyncClient): void {
        [
            this.app.workspace.on(
                "editor-change",
                async (
                    _editor: Editor,
                    info: MarkdownView | MarkdownFileInfo
                ) => {
                    const { file } = info;

                    if (file) {
                        await this.rateLimitedUpdate(file.path, client);
                    }
                }
            ),
            this.app.vault.on("create", (file: TAbstractFile) => {
                void this.rateLimitedUpdate(file.path, client);
            }),
            this.app.vault.on("modify", async (file: TAbstractFile) => {
                if (file instanceof TFile) {
                    await this.rateLimitedUpdate(file.path, client);
                }
            }),
            this.app.vault.on("delete", (file: TAbstractFile) => {
                void this.rateLimitedUpdate(file.path, client);
            }),
            // Both user and sync moves can wake a fresh scan.
            this.app.vault.on(
                "rename",
                (file: TAbstractFile, oldPath: string) => {
                    void client.syncLocallyUpdatedFile({
                        oldPath,
                        relativePath: file.path
                    });
                }
            )
        ].forEach((event) => {
            this.registerEvent(event);
        });
    }

    private async rateLimitedUpdate(
        path: string,
        client: SyncClient
    ): Promise<void> {
        if (!this.rateLimitedUpdatesPerFile.has(path)) {
            this.rateLimitedUpdatesPerFile.set(
                path,
                rateLimit(async () => {
                    if (this.syncClient !== client) {
                        return;
                    }

                    await client.syncLocallyUpdatedFile({
                        relativePath: path
                    });
                }, MIN_WAIT_BETWEEN_UPDATES_IN_MS)
            );
        }

        await this.rateLimitedUpdatesPerFile.get(path)?.();
    }
}
