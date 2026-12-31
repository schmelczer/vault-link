/* eslint-disable @typescript-eslint/no-extraneous-class -- Obsidian uses these constructors as runtime type identifiers. */
import { StateField } from "@codemirror/state";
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

export class Modal {}

export class ItemView {}

export class PluginSettingTab {}

export function setIcon(element: HTMLElement, icon: string): void {
    element.dataset.icon = icon;
}

export const editorInfoField = StateField.define<{ file: { path: string } }>({
    create: () => ({ file: { path: "" } }),
    update: (value) => value
});
