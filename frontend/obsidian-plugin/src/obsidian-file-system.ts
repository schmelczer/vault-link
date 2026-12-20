import { FileKind, LocalChangesDuringReconciliation } from "sync-client";
import type { Editor, EditorPosition } from "obsidian";
import type {
    FileSystemOperations,
    FileSnapshot,
    TextWithCursors
} from "sync-client";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function fileText(content: Uint8Array): string | undefined {
    if (content.includes(0)) {
        return undefined;
    }

    try {
        return decoder.decode(content);
    } catch {
        return undefined;
    }
}

type NoteEditor = Pick<
    Editor,
    "getValue" | "listSelections" | "setValue" | "setSelections"
>;

export interface OpenNote {
    editor: NoteEditor;
    loadedText?: string;
    save: () => Promise<void>;
    rename: (to: string) => Promise<void>;
}

/** Obsidian owns the identity and saves of open notes, including background tabs. */
export class ObsidianFileSystemOperations implements FileSystemOperations {
    public readonly recoverableRename?: NonNullable<
        FileSystemOperations["recoverableRename"]
    >;

    private readonly serializedNotes = new WeakMap<
        NoteEditor,
        { path: string; text: string; hostText: string | undefined }
    >();

    public constructor(
        private readonly disk: FileSystemOperations,
        private readonly findOpenNote: (path: string) => OpenNote | undefined
    ) {
        const recover = disk.recoverableRename?.bind(disk);

        if (recover) {
            this.recoverableRename = async (
                from,
                to,
                ticket,
                recovering
            ): Promise<boolean> => {
                const note = this.findOpenNote(from);
                if (!recovering && note) {
                    await this.rename(from, to);
                    return true;
                }

                if (note) {
                    await note.save();
                }

                return recover(from, to, ticket, recovering);
            };
        }
    }

    public async finishRename(to: string, ticket: string): Promise<void> {
        await this.disk.finishRename?.(to, ticket);
    }

    public async listFilesRecursively(
        root?: string,
        skip?: (path: string) => boolean,
        observe?: Parameters<FileSystemOperations["listFilesRecursively"]>[2]
    ): Promise<string[]> {
        // Open notes need a fresh editor stat. Never reuse their on-disk fingerprint.
        return this.disk.listFilesRecursively(
            root,
            skip,
            observe &&
                ((name, info): void => {
                    if (!info || !this.findOpenNote(name)) {
                        observe(name, info);
                    }
                })
        );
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
        const note = this.findOpenNote(path);
        if (note) {
            await this.saveGuardedEditor(path, note, expected);
        }

        if (this.disk.deleteIfUnchanged) {
            return this.disk.deleteIfUnchanged(path, expected);
        }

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
                    if (live.text !== original) {
                        throw new LocalChangesDuringReconciliation(path);
                    }

                    return {
                        text: updated,
                        cursors: snapshot.cursors ?? live.cursors
                    };
                });

                return;
            }

            await this.saveGuardedEditor(path, note, expected);
        }

        if (this.disk.writeIfUnchanged) {
            return this.disk.writeIfUnchanged(path, expected, snapshot);
        }

        await this.checkExpected(path, expected);
        return this.disk.write(path, snapshot);
    }

    public async deleteFile(path: string): Promise<void> {
        return this.disk.deleteFile(path);
    }

    public async rename(from: string, to: string): Promise<void> {
        if ((await this.disk.stat(from))?.kind !== FileKind.File) {
            throw new Error(`Missing source: ${from}`);
        }

        const note = this.findOpenNote(from);
        if (!note) {
            return this.disk.rename(from, to);
        }

        // Persist a recoverable source first. Vault.rename keeps the TFile
        // attached to the editor, so typing during the move follows the file.
        await note.save();

        if (await this.disk.stat(to)) {
            throw new Error(`Destination already exists: ${to}`);
        }

        await note.rename(to);
        await this.findOpenNote(to)?.save();
    }

    public async stat(path: string): ReturnType<FileSystemOperations["stat"]> {
        let note = this.findOpenNote(path);

        if (!note) {
            const entry = await this.disk.stat(path);
            note = this.findOpenNote(path);

            if (!note) {
                return entry;
            }
        }

        return {
            kind: FileKind.File,
            size: new TextEncoder().encode(this.editorText(path, note))
                .byteLength
        };
    }

    public async read(path: string): Promise<FileSnapshot | undefined> {
        let note = this.findOpenNote(path);

        if (!note) {
            const saved = await this.disk.read(path);
            note = this.findOpenNote(path);

            if (!note) {
                return saved;
            }
        }

        const { text, cursors } = this.editorSnapshot(
            note.editor,
            this.editorText(path, note)
        );

        return { content: new TextEncoder().encode(text), cursors };
    }

    public async write(path: string, snapshot: FileSnapshot): Promise<void> {
        const entry = await this.disk.stat(path);
        const note =
            entry?.kind === FileKind.File ? this.findOpenNote(path) : undefined;
        const text = note && fileText(snapshot.content);

        if (!note || text === undefined) {
            return this.disk.write(path, snapshot);
        }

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
        if ((await this.disk.stat(path))?.kind !== FileKind.File) {
            throw new Error(`Missing text file: ${path}`);
        }

        const note = this.findOpenNote(path);

        if (note) {
            const current = this.editorSnapshot(
                note.editor,
                this.editorText(path, note)
            );
            const result = updater(current);

            if (result.text !== current.text) {
                this.updateEditor(note.editor, result);
            }

            return this.saveEditor(path, note, result.text);
        }

        if (this.disk.atomicUpdateText) {
            return this.disk.atomicUpdateText(path, updater);
        }

        const snapshot = await this.disk.read(path);
        if (!snapshot) {
            throw new Error(`Missing text file: ${path}`);
        }

        const text = decoder.decode(snapshot.content);
        const result = updater({ text, cursors: [] });

        if (result.text !== text) {
            await this.disk.write(path, {
                content: new TextEncoder().encode(result.text)
            });
        }

        return result.text;
    }

    private async saveGuardedEditor(
        path: string,
        note: OpenNote,
        expected: Uint8Array | undefined
    ): Promise<void> {
        const original = expected && fileText(expected);
        if (original !== this.editorText(path, note)) {
            throw new LocalChangesDuringReconciliation(path);
        }

        await this.saveEditor(path, note, original);

        const current = this.findOpenNote(path);
        if (current && this.editorText(path, current) !== original) {
            throw new LocalChangesDuringReconciliation(path);
        }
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

    private editorText(path: string, note: OpenNote): string {
        const live = note.editor.getValue();
        const saved = this.serializedNotes.get(note.editor);

        // CodeMirror can expose LF even when Obsidian loaded or we restored CRLF.
        // Only reuse serialization when it represents precisely the live buffer.
        for (const candidate of [
            saved?.path === path && saved.hostText === note.loadedText
                ? saved.text
                : undefined,
            note.loadedText
        ]) {
            if (
                candidate === live ||
                candidate?.replaceAll("\r\n", "\n") === live
            ) {
                return candidate;
            }
        }

        return live;
    }

    private async saveEditor(
        path: string,
        note: OpenNote,
        expected: string
    ): Promise<string> {
        this.serializedNotes.delete(note.editor);
        await note.save();

        const snapshot = await this.disk.read(path);

        if (snapshot) {
            let saved = fileText(snapshot.content);

            if (
                saved !== undefined &&
                saved !== expected &&
                saved.replaceAll("\r\n", "\n") ===
                    expected.replaceAll("\r\n", "\n") &&
                this.disk.atomicUpdateText
            ) {
                // Preserve the exact peer bytes if the host normalized line endings on save.
                saved = await this.disk.atomicUpdateText(path, (current) => {
                    if (current.text !== saved) {
                        throw new Error(`File changed while saving: ${path}`);
                    }

                    return { text: expected, cursors: [] };
                });
            }

            if (saved === expected) {
                if (saved.includes("\n")) {
                    this.serializedNotes.set(note.editor, {
                        path,
                        text: saved,
                        hostText: note.loadedText
                    });
                }

                return saved;
            }

            // A newer edit may have reached disk in the same save.
            if (
                saved !== undefined &&
                saved === this.findOpenNote(path)?.editor.getValue()
            ) {
                return saved;
            }
        }

        throw new Error(`Obsidian has not saved the editor update to ${path}`);
    }

    private editorSnapshot(editor: NoteEditor, text: string): TextWithCursors {
        const starts = [0];

        for (
            let i = text.indexOf("\n");
            i >= 0;
            i = text.indexOf("\n", i + 1)
        ) {
            starts.push(i + 1);
        }

        const offset = (pos: EditorPosition): number => {
            const start = starts[pos.line];
            if (start === undefined) {
                throw new RangeError("Selection outside the editor snapshot");
            }

            return start + pos.ch;
        };

        return {
            text,
            cursors: editor.listSelections().flatMap(({ anchor, head }, i) => [
                { id: 2 * i, position: offset(anchor) },
                { id: 2 * i + 1, position: offset(head) }
            ])
        };
    }

    private updateEditor(
        editor: NoteEditor,
        { text, cursors: positions }: TextWithCursors
    ): void {
        editor.setValue(text);
        const cursors = positions.toSorted((a, b) => a.id - b.id);

        const position = (offset: number): EditorPosition => {
            const lines = text.slice(0, offset).split("\n");

            return {
                line: lines.length - 1,
                ch: (lines.at(-1) ?? "").replace(/\r$/u, "").length
            };
        };

        const selections = [];

        for (let i = 0; i < cursors.length; i += 2) {
            const anchor = cursors[i];
            const head = cursors[i + 1];
            if (!anchor || !head) {
                break;
            }

            selections.push({
                anchor: position(anchor.position),
                head: position(head.position)
            });
        }

        if (selections.length) {
            editor.setSelections(selections);
        }
    }
}
