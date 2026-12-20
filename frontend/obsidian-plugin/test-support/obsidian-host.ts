/* eslint-disable @typescript-eslint/no-extraneous-class -- Obsidian uses these constructors as runtime type identifiers. */
import type { App } from "obsidian";

// Host classes needed to load the plugin in Node. Each test supplies its workspace.
export class Plugin {
    private readonly cleanups: (() => void)[] = [];

    public constructor(public readonly app: App) {}

    public register(cleanup: () => void): void {
        this.cleanups.push(cleanup);
    }

    public unload(): void {
        for (const cleanup of this.cleanups.splice(0).reverse()) {
            cleanup();
        }
    }
}

export class MarkdownView {}

export class ItemView {}

export class PluginSettingTab {}
