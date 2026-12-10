import type { Entry, Vault, VaultSnapshot } from "./storage";

/** Owns the unsaved editor state until a write commits or the user discards it. */
export class DocumentSession {
    public readonly id: string;
    public snapshot: VaultSnapshot;
    public savedText = $state("");
    public problem = $state("");
    private revision: string;
    private draft = $state.raw<(() => string) | undefined>();
    private pending?: Promise<void>;
    private timer?: ReturnType<typeof setTimeout>;

    public constructor(
        private readonly vault: Vault,
        snapshot: VaultSnapshot
    ) {
        this.snapshot = $state.raw(snapshot);
        this.id = snapshot.entry.id;
        this.revision = snapshot.entry.revision;
        this.load(snapshot);
    }

    public get dirty(): boolean {
        return this.draft !== undefined;
    }
    public get text(): string {
        return this.draft ? this.draft() : this.savedText;
    }

    public edit(read: () => string): void {
        this.draft = read;
        if (!this.timer && !this.pending) {
            this.timer = setTimeout(
                () => void this.flush().catch(() => undefined),
                120
            );
        }
    }

    public async flush(): Promise<void> {
        clearTimeout(this.timer);
        this.timer = undefined;
        if (this.pending) {
            return this.pending;
        }
        if (!this.draft) {
            return Promise.resolve();
        }
        this.pending = this.save().finally(() => {
            this.pending = undefined;
            if (this.draft && !this.problem) {
                this.edit(this.draft);
            }
        });
        return this.pending;
    }

    public async rename(from: string, to: string): Promise<void> {
        await this.flush();
        await this.vault.rename(from, to, "local", this.id);
        await this.refresh();
    }

    public async refresh(): Promise<void> {
        await this.pending?.catch(() => undefined);
        const entry = this.vault.entry(this.id);
        if (
            !entry ||
            this.dirty ||
            (entry.revision === this.revision &&
                entry.path === this.snapshot.entry.path)
        ) {
            return;
        }
        const snapshot = await this.vault.snapshot(this.id);
        if (
            snapshot &&
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- The document can be edited while the snapshot is loading.
            !this.dirty &&
            this.vault.entry(this.id)?.revision === snapshot.entry.revision
        ) {
            this.load(snapshot);
        }
    }

    public async discard(): Promise<boolean> {
        const { draft } = this;
        await this.pending?.catch(() => undefined);
        const snapshot = await this.vault.snapshot(this.id);
        if (this.draft !== draft) {
            return true;
        }
        clearTimeout(this.timer);
        this.timer = undefined;
        this.draft = undefined;
        if (snapshot) {
            this.load(snapshot);
        }
        return !!snapshot;
    }

    public async saveCopy(): Promise<Entry | undefined> {
        await this.pending?.catch(() => undefined);
        const { draft } = this;
        const copy = await this.vault.saveDraft(
            this.vault.entry(this.id)?.path ?? this.snapshot.entry.path,
            this.text
        );
        if (draft !== this.draft) {
            return;
        }
        this.draft = undefined;
        this.problem = "";
        return copy;
    }

    private load(snapshot: VaultSnapshot): void {
        this.snapshot = snapshot;
        this.revision = snapshot.entry.revision;
        this.savedText = snapshot.text ?? "";
        this.problem = "";
    }

    private async save(): Promise<void> {
        try {
            while (this.draft) {
                const read = this.draft;
                const text = read();
                if (text !== this.savedText) {
                    const stored = await this.vault.edit(
                        this.id,
                        this.revision,
                        text
                    );
                    this.revision = stored.revision;
                    this.savedText = text;
                }
                if (this.draft === read) {
                    this.draft = undefined;
                }
            }
            this.problem = "";
        } catch (error) {
            this.problem =
                error instanceof Error ? error.message : String(error);
            throw error;
        }
    }
}
