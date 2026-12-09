import { FileKind, LocalChangesDuringReconciliation } from "sync-client";
import type { Editor, EditorPosition } from "obsidian";
import type {
    FileSystemOperations,
    FileSnapshot,
    TextWithCursors
} from "sync-client";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function fileText(content: Uint8Array): string | undefined {
    if (content.includes(0)) return undefined;
    try {
        return decoder.decode(content);
    } catch {
        return undefined;
    }
}

export interface OpenNote {
    editor: Editor;
    save: () => Promise<void>;
    rename: (to: string) => Promise<void>;
}

/** Obsidian owns the identity and saves of open notes, including background tabs. */
export class ObsidianFileSystemOperations implements FileSystemOperations {
    public readonly recoverableRename?: NonNullable<
        FileSystemOperations["recoverableRename"]
    >;

    public constructor(
        private readonly disk: FileSystemOperations,
        private readonly findOpenNote: (path: string) => OpenNote | undefined
    ) {
        const recover = disk.recoverableRename?.bind(disk);
        if (recover) {
            this.recoverableRename = async (from, to, ticket, recovering) => {
                const note = this.findOpenNote(from);
                if (!recovering && note) {
                    await this.rename(from, to);
                    return true;
                }
                if (note) await note.save();
                return recover(from, to, ticket, recovering);
            };
        }
    }

    public async listFilesRecursively(
        root?: string,
        skip?: (path: string) => boolean
    ): Promise<string[]> {
        return this.disk.listFilesRecursively(root, skip);
    }
    public async createDirectory(path: string): Promise<void> {
        return this.disk.createDirectory(path);
    }
    public async removeEmptyDirectory(path: string): Promise<boolean> {
        return this.disk.removeEmptyDirectory(path);
    }
    public async deleteIfUnchanged(
        path: string,
        expected: Uint8Array
    ): Promise<void> {
        await this.findOpenNote(path)?.save();
        if (this.disk.deleteIfUnchanged)
            return this.disk.deleteIfUnchanged(path, expected);
        await this.checkExpected(path, expected);
        return this.deleteFile(path);
    }

    public async writeIfUnchanged(
        path: string,
        expected: Uint8Array | undefined,
        snapshot: FileSnapshot
    ): Promise<void> {
        const note = this.findOpenNote(path);
        if (note) {
            const original = expected && fileText(expected);
            const updated = fileText(snapshot.content);
            if (original !== undefined && updated !== undefined) {
                await this.atomicUpdateText(path, (live) => {
                    if (live.text !== original)
                        throw new LocalChangesDuringReconciliation(path);
                    return {
                        text: updated,
                        cursors: snapshot.cursors ?? live.cursors
                    };
                });
                return;
            }
            await note.save();
        }
        if (this.disk.writeIfUnchanged)
            return this.disk.writeIfUnchanged(path, expected, snapshot);
        await this.checkExpected(path, expected);
        return this.disk.write(path, snapshot);
    }

    private async checkExpected(
        path: string,
        expected: Uint8Array | undefined
    ): Promise<void> {
        const live = await this.read(path);
        if (
            live?.content.length !== expected?.length ||
            (live &&
                expected &&
                live.content.some((byte, i) => byte !== expected[i]))
        ) {
            throw new LocalChangesDuringReconciliation(path);
        }
    }

    public async deleteFile(path: string): Promise<void> {
        return this.disk.deleteFile(path);
    }
    public async rename(from: string, to: string): Promise<void> {
        if ((await this.disk.stat(from))?.kind !== FileKind.File)
            throw new Error(`Missing source: ${from}`);
        const note = this.findOpenNote(from);
        if (!note) return this.disk.rename(from, to);

        // Persist a recoverable source first. Vault.rename keeps the TFile
        // attached to the editor, so typing during the move follows the file.
        await note.save();
        if (await this.disk.stat(to))
            throw new Error(`Destination already exists: ${to}`);
        await note.rename(to);
        await this.findOpenNote(to)?.save();
    }

    public async stat(path: string): ReturnType<FileSystemOperations["stat"]> {
        const entry = await this.disk.stat(path);
        const note = this.findOpenNote(path);
        if (entry?.kind === FileKind.File && note)
            return {
                kind: FileKind.File,
                size: new TextEncoder().encode(note.editor.getValue())
                    .byteLength
            };
        return entry;
    }

    public async read(path: string): Promise<FileSnapshot | undefined> {
        const saved = await this.disk.read(path);
        const note = saved && this.findOpenNote(path);
        if (!note) return saved;

        const text = fileText(saved.content);
        if (text === undefined) return saved;
        const live = note.editor.getValue();
        if (text === live || text.replaceAll("\r\n", "\n") === live)
            return {
                ...saved,
                cursors: this.editorSnapshot(note.editor, text).cursors
            };

        const current = this.editorSnapshot(note.editor, live);
        await note.save();
        const persisted = await this.disk.read(path);
        if (persisted && fileText(persisted.content) === live)
            return { ...persisted, cursors: current.cursors };
        return persisted;
    }

    public async write(path: string, snapshot: FileSnapshot): Promise<void> {
        const entry = await this.disk.stat(path);
        const note =
            entry?.kind === FileKind.File ? this.findOpenNote(path) : undefined;
        const text = note && fileText(snapshot.content);
        if (!note || text === undefined) return this.disk.write(path, snapshot);
        this.updateEditor(note.editor, {
            text,
            cursors: snapshot.cursors ?? []
        });
        await this.saveEditor(path, note, text);
    }

    public async atomicUpdateText(
        path: string,
        updater: (current: TextWithCursors) => TextWithCursors
    ): Promise<string> {
        if ((await this.disk.stat(path))?.kind !== FileKind.File)
            throw new Error(`Missing text file: ${path}`);
        if (this.findOpenNote(path)) {
            const persisted = await this.disk.read(path);
            const note = this.findOpenNote(path);
            if (note && persisted) {
                const live = note.editor.getValue();
                const saved = fileText(persisted.content);
                // CodeMirror can expose LF for a file serialized with CRLF.
                const text =
                    saved?.replaceAll("\r\n", "\n") === live ? saved : live;
                const current = this.editorSnapshot(note.editor, text);
                const result = updater(current);
                if (result.text !== current.text)
                    this.updateEditor(note.editor, result);
                return this.saveEditor(path, note, result.text);
            }
        }
        if (this.disk.atomicUpdateText)
            return this.disk.atomicUpdateText(path, updater);
        const snapshot = await this.disk.read(path);
        if (!snapshot) throw new Error(`Missing text file: ${path}`);
        const text = decoder.decode(snapshot.content);
        const result = updater({ text, cursors: [] });
        if (result.text !== text)
            await this.disk.write(path, {
                content: new TextEncoder().encode(result.text)
            });
        return result.text;
    }

    private async saveEditor(
        path: string,
        note: OpenNote,
        expected: string
    ): Promise<string> {
        await note.save();
        const snapshot = await this.disk.read(path);
        if (snapshot) {
            const saved = fileText(snapshot.content);
            if (saved === expected) return saved;
            if (
                saved !== undefined &&
                saved.replaceAll("\r\n", "\n") ===
                    expected.replaceAll("\r\n", "\n") &&
                this.disk.atomicUpdateText
            ) {
                // Preserve the exact peer bytes if the host normalized line endings on save.
                return this.disk.atomicUpdateText(path, (current) => {
                    if (current.text !== saved)
                        throw new Error(`File changed while saving: ${path}`);
                    return { text: expected, cursors: [] };
                });
            }
            // A newer edit may have reached disk in the same save.
            if (
                saved !== undefined &&
                saved === this.findOpenNote(path)?.editor.getValue()
            )
                return saved;
        }
        throw new Error(`Obsidian has not saved the editor update to ${path}`);
    }

    private editorSnapshot(editor: Editor, text: string): TextWithCursors {
        const starts = [0];
        for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1))
            starts.push(i + 1);
        const offset = (pos: EditorPosition): number =>
            starts[pos.line] + pos.ch;
        return {
            text,
            cursors: editor.listSelections().flatMap(({ anchor, head }, i) => [
                { id: 2 * i, position: offset(anchor) },
                { id: 2 * i + 1, position: offset(head) }
            ])
        };
    }

    private updateEditor(
        editor: Editor,
        { text, cursors: positions }: TextWithCursors
    ): void {
        editor.setValue(text);
        const cursors = [...positions].sort((a, b) => a.id - b.id);
        const position = (offset: number): EditorPosition => {
            const lines = text.slice(0, offset).split("\n");
            return {
                line: lines.length - 1,
                ch: (lines.at(-1) ?? "").replace(/\r$/u, "").length
            };
        };
        const selections = [];
        for (let i = 0; i + 1 < cursors.length; i += 2) {
            selections.push({
                anchor: position(cursors[i].position),
                head: position(cursors[i + 1].position)
            });
        }
        if (selections.length) editor.setSelections(selections);
    }
}
