import type { Vault, VaultSnapshot } from "./storage";

/** Owns the unsaved editor state until a write commits or the user discards it. */
export class DocumentSession {
    readonly id: string;
    snapshot = $state.raw<VaultSnapshot>()!;
    savedText = $state("");
    problem = $state("");
    private revision: string;
    private draft = $state.raw<(() => string) | undefined>();
    private pending?: Promise<void>;
    private timer?: ReturnType<typeof setTimeout>;

    constructor(
        private vault: Vault,
        snapshot: VaultSnapshot
    ) {
        this.id = snapshot.entry.id;
        this.revision = snapshot.entry.revision;
        this.load(snapshot);
    }

    private load(snapshot: VaultSnapshot) {
        this.snapshot = snapshot;
        this.revision = snapshot.entry.revision;
        this.savedText = snapshot.text ?? "";
        this.problem = "";
    }

    get dirty() {
        return this.draft !== undefined;
    }
    get text() {
        return this.draft ? this.draft() : this.savedText;
    }

    edit(read: () => string) {
        this.draft = read;
        if (!this.timer && !this.pending) {
            this.timer = setTimeout(
                () => void this.flush().catch(() => {}),
                120
            );
        }
    }

    flush(): Promise<void> {
        clearTimeout(this.timer);
        this.timer = undefined;
        if (this.pending) return this.pending;
        if (!this.draft) return Promise.resolve();
        this.pending = this.save().finally(() => {
            this.pending = undefined;
            if (this.draft && !this.problem) this.edit(this.draft);
        });
        return this.pending;
    }

    private async save() {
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
                if (this.draft === read) this.draft = undefined;
            }
            this.problem = "";
        } catch (error) {
            this.problem =
                error instanceof Error ? error.message : String(error);
            throw error;
        }
    }

    async rename(from: string, to: string) {
        await this.flush();
        await this.vault.rename(from, to, "local", this.id);
        await this.refresh();
    }

    async refresh() {
        await this.pending?.catch(() => {});
        const entry = this.vault.entry(this.id);
        if (
            !entry ||
            this.dirty ||
            (entry.revision === this.revision &&
                entry.path === this.snapshot.entry.path)
        )
            return;
        const snapshot = await this.vault.snapshot(this.id);
        if (
            snapshot &&
            !this.dirty &&
            this.vault.entry(this.id)?.revision === snapshot.entry.revision
        )
            this.load(snapshot);
    }

    async discard() {
        const draft = this.draft;
        await this.pending?.catch(() => {});
        const snapshot = await this.vault.snapshot(this.id);
        if (this.draft !== draft) return true;
        clearTimeout(this.timer);
        this.timer = undefined;
        this.draft = undefined;
        if (snapshot) this.load(snapshot);
        return !!snapshot;
    }

    async saveCopy() {
        await this.pending?.catch(() => {});
        const draft = this.draft;
        const copy = await this.vault.saveDraft(
            this.vault.entry(this.id)?.path ?? this.snapshot.entry.path,
            this.text
        );
        if (draft !== this.draft) return;
        this.draft = undefined;
        this.problem = "";
        return copy;
    }
}
