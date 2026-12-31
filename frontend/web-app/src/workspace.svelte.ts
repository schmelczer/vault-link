import { DocumentSession } from "./document-session.svelte";
import { folderOf, isBase } from "./files";
import { Vault, type Entry, type UndoAction } from "./storage";
import { VaultSync } from "./sync.svelte";
import { WikiIndex } from "./wiki-index";

interface RowOrigin {
    folder: string;
    base?: string;
}

type NavigationTarget =
    | { kind: "file"; id: string; focus?: boolean; rowOrigin?: RowOrigin }
    | { kind: "folder" | "table"; path: string };

type ActiveView =
    | {
          kind: "file";
          session: DocumentSession;
          folder: string;
          focus: boolean;
          rowOrigin?: RowOrigin;
      }
    | { kind: "folder" | "table"; folder: string };

export class Workspace {
    public current = $derived.by(() =>
        this.view.kind === "file" ? this.view.session : undefined
    );
    public focusBody = $derived.by(
        () => this.view.kind === "file" && this.view.focus
    );
    public folder = $derived.by(() => this.view.folder);
    public rowOrigin = $derived.by(() =>
        this.view.kind === "file" ? this.view.rowOrigin : undefined
    );

    public generation = 0;
    public sync: VaultSync;

    // The vault owns the index. Content edits leave the sidebar tree intact.
    public treeFiles = $derived.by((): Pick<Entry, "path" | "id">[] => {
        void this.structure;
        return this.vault?.files ?? [];
    });

    public wiki = $derived(
        new WikiIndex(this.treeFiles.map((file) => file.path))
    );

    public folders = $derived.by(() => {
        void this.structure;
        return this.vault?.folders ?? [];
    });

    public files = $derived.by(() => {
        void this.content;
        return this.vault?.files ?? [];
    });

    public recent = $derived(
        this.files.toSorted(
            (a, b) => b.modified - a.modified || a.path.localeCompare(b.path)
        )
    );
    public starred = $derived(this.recent.filter((entry) => entry.starred));
    public recentFive = $derived(this.recent.slice(0, 5));
    public currentFile = $derived(this.current && this.file(this.current.id));

    public table = $derived.by(
        () =>
            this.rowOrigin ??
            (this.view.kind === "table" ||
            (this.currentFile && isBase(this.currentFile.path))
                ? { folder: this.folder, base: this.currentFile?.id }
                : undefined)
    );

    public selectedPath = $derived(this.currentFile?.path ?? this.folder);

    private view = $state.raw<ActiveView>({ kind: "folder", folder: "" });

    private vault = $state.raw<Vault>();
    private structure = $state(0);
    private content = $state(0);

    public constructor(
        private readonly report: (error: unknown) => void,
        private readonly dismiss: () => void,
        private readonly loadDocument: () => Promise<void>
    ) {
        this.sync = $state.raw(new VaultSync(this, report));
    }

    public get ready(): boolean {
        return !!this.vault;
    }

    public get db(): Vault {
        if (!this.vault) {
            throw new Error("The workspace has not opened yet.");
        }

        return this.vault;
    }

    public get used(): number {
        void this.content;
        return this.vault?.used ?? 0;
    }

    private get canGoBack(): boolean {
        const state: unknown = history.state;

        return (
            typeof state === "object" &&
            state !== null &&
            "vaultlink" in state &&
            typeof state.vaultlink === "object" &&
            state.vaultlink !== null &&
            "back" in state.vaultlink &&
            state.vaultlink.back === true
        );
    }

    public file(id: string): Entry | undefined {
        void this.content;
        return this.vault?.entry(id);
    }

    public async open(): Promise<void> {
        const db = await Vault.open();

        if (this.vault) {
            // Keep the mounted editor and its selection, but never reuse a
            // session or sync metadata from the previous lock lifetime.
            const snapshot =
                this.current && (await db.snapshot(this.current.id));
            if (this.view.kind === "file") {
                this.view = snapshot
                    ? {
                          ...this.view,
                          session: new DocumentSession(db, snapshot)
                      }
                    : { kind: "folder", folder: this.folder };
            }

            this.sync = new VaultSync(this, this.report);
        }

        this.vault = db;

        db.onChange = (changes, origin): void => {
            this.content++;

            if (!changes.length || changes.some((change) => !change.content)) {
                this.structure++;
            }

            if (origin === "local") {
                this.sync.queue(changes);
            }

            if (!this.current) {
                if (this.folder && !this.folders.includes(this.folder)) {
                    this.view = {
                        ...this.view,
                        folder: this.existingFolder(this.folder)
                    };
                    this.recordRoute(false);
                }

                return;
            }

            if (this.currentFile) {
                const folder = folderOf(this.currentFile.path);

                if (this.folder !== folder) {
                    this.view = { ...this.view, folder };
                }
            } else if (!this.current.dirty) {
                void this.openFolder(this.folder, false);
                return;
            }

            if (
                origin === "engine" ||
                changes.some((change) => change.oldPath !== undefined)
            ) {
                void this.current.refresh().catch(this.report);
            }
        };

        await this.restoreRoute();
        await this.sync.start(db);
    }

    public async close(): Promise<void> {
        this.generation++;

        try {
            await this.sync.destroy();
        } finally {
            await this.db.close();
        }
    }

    public async moveFolder(from: string, to: string): Promise<void> {
        await this.followFolderMove(from, to, async () =>
            this.db.moveFolder(from, to)
        );
    }

    public async undo(action: UndoAction): Promise<void> {
        const { folderMove, run } = action;

        if (folderMove) {
            return this.followFolderMove(folderMove.to, folderMove.from, run);
        }

        await this.current?.flush();
        await run();
    }

    public expandRow(): void {
        if (this.view.kind === "file") {
            const { session, folder, focus } = this.view;
            this.view = { kind: "file", session, folder, focus };
        }
    }

    public openFolder = async (path: string, push = true): Promise<void> =>
        this.transition({ kind: "folder", path }, push);

    public openTable = async (path: string, push = true): Promise<void> =>
        this.transition({ kind: "table", path }, push);

    public openRow = async (id: string): Promise<void> =>
        this.transition({
            kind: "file",
            id,
            rowOrigin: {
                folder: this.folder,
                ...(this.current && { base: this.current.id })
            }
        });

    public openFile = async (
        id: string,
        focus = false,
        push = true
    ): Promise<void> => this.transition({ kind: "file", id, focus }, push);

    public restoreRoute = async (): Promise<void> => {
        if (!this.ready) {
            return;
        }

        const params = new URLSearchParams(location.hash.slice(1));
        const id = params.get("file");
        const request = this.generation + 1;

        this.dismiss();

        if (id !== null && this.db.entry(id)) {
            await this.openFile(id, false, false);
        } else if (params.has("table")) {
            await this.openTable(params.get("table") ?? "", false);
        } else {
            await this.openFolder(params.get("folder") ?? "", false);
        }

        // A failed save can veto navigation after the browser moved back.
        if (this.generation === request) {
            this.recordRoute(false);
        }
    };

    public goBack = (): void => {
        if (this.canGoBack) {
            history.back();
        } else {
            void this.openFolder(this.folder, false);
        }
    };

    private async followFolderMove(
        from: string,
        to: string,
        move: () => Promise<void>
    ): Promise<void> {
        await this.current?.flush();

        const { folder, generation } = this;
        await move();

        if (
            !this.current &&
            generation === this.generation &&
            (folder === from || folder.startsWith(from + "/"))
        ) {
            await this.openFolder(to + folder.slice(from.length), false);
        }
    }

    private recordRoute(push: boolean): void {
        const hash = this.current
            ? "#file=" + this.current.id
            : this.view.kind === "table"
              ? "#table=" + encodeURIComponent(this.folder)
              : this.folder
                ? "#folder=" + encodeURIComponent(this.folder)
                : "";

        if (location.hash === hash) {
            return;
        }

        const url = location.pathname + location.search + hash;
        const state = { vaultlink: { back: push || this.canGoBack } };

        if (push) {
            history.pushState(state, "", url);
        } else {
            history.replaceState(state, "", url);
        }
    }

    private existingFolder(path: string): string {
        while (path && !this.folders.includes(path)) {
            path = folderOf(path);
        }

        return path;
    }

    private async transition(
        target: NavigationTarget,
        push = true
    ): Promise<void> {
        const id = target.kind === "file" ? target.id : undefined;
        const request = ++this.generation;

        try {
            let destination = this.current;

            if (id !== undefined && id !== this.current?.id) {
                await this.loadDocument();

                const snapshot = await this.db.snapshot(id);

                if (request !== this.generation) {
                    return;
                }

                if (!snapshot) {
                    throw new Error("This file has moved or was deleted.");
                }

                destination = new DocumentSession(this.db, snapshot);
            }

            // The final clean check and editor handoff must be synchronous.
            while (this.current?.dirty === true) {
                await this.current.flush();

                if (request !== this.generation) {
                    return;
                }
            }

            if (request !== this.generation) {
                return;
            }

            if (target.kind === "file") {
                const file = this.db.entry(target.id);

                if (!file || !destination) {
                    throw new Error("This file was deleted.");
                }

                this.view = {
                    kind: "file",
                    session: destination,
                    folder: folderOf(file.path),
                    focus: target.focus === true,
                    ...(target.rowOrigin && { rowOrigin: target.rowOrigin })
                };
            } else {
                this.view = {
                    kind: target.kind,
                    folder: this.existingFolder(target.path)
                };
            }

            this.recordRoute(push);
            this.dismiss();
            void this.current?.refresh().catch(this.report);
        } catch (error) {
            if (request === this.generation) {
                this.dismiss();
                this.report(error);
            }
        }
    }
}
