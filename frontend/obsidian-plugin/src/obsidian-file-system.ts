import { FileKind } from "sync-client";
import type { Editor } from "obsidian";
import {
    utils,
    type FileSystemOperations,
    type FileSnapshot,
    type TextWithCursors
} from "sync-client";
import { getSelectionsFromEditor } from "./views/cursors/get-selections-from-editor";

/** Editor contents and selections are one synchronous snapshot. Disk namespace
 * operations remain the responsibility of the platform adapter. */
export class ObsidianFileSystemOperations implements FileSystemOperations {
    public constructor(
        private readonly disk: FileSystemOperations,
        private readonly activeEditor: () =>
            | { path: string; editor: Editor }
            | undefined
    ) {}

    public async listFilesRecursively(
        root?: string,
        onDirectory?: (path: string) => void
    ): Promise<string[]> {
        return this.disk.listFilesRecursively(root, onDirectory);
    }
    public async createDirectory(path: string): Promise<void> {
        return this.disk.createDirectory(path);
    }
    public async removeEmptyDirectory(path: string): Promise<boolean> {
        return this.disk.removeEmptyDirectory(path);
    }
    public async deleteFile(path: string): Promise<void> {
        return this.disk.deleteFile(path);
    }
    public async rename(from: string, to: string): Promise<void> {
        const view = this.activeEditor();
        if (view?.path !== from) {
            await this.disk.rename(from, to);
            return;
        }
        const snapshot = await this.read(from);
        if (!snapshot) throw new Error(`Missing source: ${from}`);
        await this.disk.rename(from, to);
        await this.write(to, snapshot);
    }

    public async stat(path: string): ReturnType<FileSystemOperations["stat"]> {
        const entry = await this.disk.stat(path);
        const view = this.activeEditor();
        if (entry?.kind === FileKind.File && view?.path === path)
            return {
                kind: FileKind.File,
                size: new TextEncoder().encode(view.editor.getValue())
                    .byteLength
            };
        return entry;
    }

    public async read(path: string): Promise<FileSnapshot | undefined> {
        // Validate the disk path even when an editor is open.
        const entry = await this.disk.stat(path);
        if (!entry) return undefined;
        const view = this.activeEditor();
        if (entry.kind === FileKind.File && view?.path === path) {
            return {
                content: new TextEncoder().encode(view.editor.getValue()),
                cursors: getSelectionsFromEditor(view.editor).flatMap(
                    ({ id, start, end }) => [
                        { id: 2 * id, position: start },
                        { id: 2 * id + 1, position: end }
                    ]
                )
            };
        }
        return this.disk.read(path);
    }

    public async write(path: string, snapshot: FileSnapshot): Promise<void> {
        await this.disk.write(path, snapshot);
        const view = this.activeEditor();
        if (view?.path !== path) return;
        this.updateEditor(view.editor, {
            text: new TextDecoder().decode(snapshot.content),
            cursors: snapshot.cursors ?? []
        });
    }

    public async atomicUpdateText(
        path: string,
        updater: (current: TextWithCursors) => TextWithCursors
    ): Promise<string> {
        if ((await this.disk.stat(path))?.kind !== FileKind.File)
            throw new Error(`Missing text file: ${path}`);
        const view = this.activeEditor();
        if (view?.path !== path) {
            if (this.disk.atomicUpdateText) {
                return this.disk.atomicUpdateText(path, updater);
            }
            const snapshot = await this.disk.read(path);
            if (!snapshot) throw new Error(`Missing text file: ${path}`);
            const text = new TextDecoder().decode(snapshot.content);
            const result = updater({ text, cursors: [] });
            if (result.text !== text) {
                await this.disk.write(path, {
                    content: new TextEncoder().encode(result.text)
                });
            }
            return result.text;
        }
        const current = {
            text: view.editor.getValue(),
            cursors: getSelectionsFromEditor(view.editor).flatMap(
                ({ id, start, end }) => [
                    { id: 2 * id, position: start },
                    { id: 2 * id + 1, position: end }
                ]
            )
        };
        const result = updater(current);
        if (result.text !== current.text)
            this.updateEditor(view.editor, result);
        return result.text;
    }

    private updateEditor(
        editor: Editor,
        { text, cursors: positions }: TextWithCursors
    ): void {
        editor.setValue(text);
        const cursors = [...positions].sort((a, b) => a.id - b.id);
        const selections = [];
        for (let i = 0; i + 1 < cursors.length; i += 2) {
            const anchor = utils.positionToLineAndColumn(
                text,
                cursors[i].position
            );
            const head = utils.positionToLineAndColumn(
                text,
                cursors[i + 1].position
            );
            selections.push({
                anchor: { line: anchor.line, ch: anchor.column },
                head: { line: head.line, ch: head.column }
            });
        }
        if (selections.length) editor.setSelections(selections);
    }
}
