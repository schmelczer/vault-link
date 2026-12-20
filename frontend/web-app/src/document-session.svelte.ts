import { message } from "./forms.svelte";
import type { Entry, Vault, VaultSnapshot } from "./storage";

type Draft = () => string;

type EditState =
    | { kind: "clean" }
    | { kind: "dirty" | "saving"; read: Draft }
    | { kind: "conflicted" | "failed"; read: Draft; problem: string };

/** The snapshot always pairs the committed contents with their own revision. */
export class DocumentSession {
    public readonly id: string;
    public snapshot: VaultSnapshot;
    public pendingRename: Promise<void> | undefined;

    private state = $state.raw<EditState>({ kind: "clean" });
    private pending: Promise<void> | undefined;
    private timer: ReturnType<typeof setTimeout> | undefined;

    public constructor(
        private readonly vault: Vault,
        snapshot: VaultSnapshot
    ) {
        this.snapshot = $state.raw(snapshot);
        this.id = snapshot.entry.id;
    }

    public get dirty(): boolean {
        return this.state.kind !== "clean";
    }

    public get problem(): string {
        return "problem" in this.state ? this.state.problem : "";
    }

    public get savedText(): string {
        return this.snapshot.text ?? "";
    }

    public get text(): string {
        return this.state.kind === "clean" ? this.savedText : this.state.read();
    }

    public edit(read: Draft): void {
        this.state = { kind: "dirty", read };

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

        if (!this.dirty) {
            return;
        }

        this.pending = this.save().finally(() => {
            this.pending = undefined;

            if (this.state.kind === "dirty") {
                this.edit(this.state.read);
            }
        });

        return this.pending;
    }

    public async rename(from: string, to: string): Promise<void> {
        this.pendingRename = this.flush().then(async () => {
            await this.vault.rename(from, to, "local", this.id);
            await this.refresh();
        });

        try {
            await this.pendingRename;
        } finally {
            this.pendingRename = undefined;
        }
    }

    public async refresh(): Promise<void> {
        await this.pending?.catch(() => undefined);

        if (this.dirty || this.isCurrent(this.snapshot)) {
            return;
        }

        const snapshot = await this.vault.snapshot(this.id);

        if (
            snapshot &&
            this.state.kind === "clean" &&
            this.isCurrent(snapshot)
        ) {
            this.snapshot = snapshot;
        }
    }

    public async discard(): Promise<boolean> {
        const { state } = this;
        await this.pending?.catch(() => undefined);

        const snapshot = await this.vault.snapshot(this.id);

        if (this.state !== state) {
            return true;
        }

        clearTimeout(this.timer);
        this.timer = undefined;
        this.state = { kind: "clean" };

        if (snapshot) {
            this.snapshot = snapshot;
        }

        return !!snapshot;
    }

    public async saveCopy(): Promise<Entry | undefined> {
        await this.pending?.catch(() => undefined);

        const { state } = this;

        const copy = await this.vault.saveDraft(
            this.vault.entry(this.id)?.path ?? this.snapshot.entry.path,
            this.text
        );

        if (state === this.state) {
            this.state = { kind: "clean" };
            return copy;
        }

        return undefined;
    }

    private isCurrent(snapshot: VaultSnapshot): boolean {
        const entry = this.vault.entry(this.id);

        return (
            entry?.revision === snapshot.entry.revision &&
            entry.path === snapshot.entry.path
        );
    }

    private async save(): Promise<void> {
        while (this.state.kind !== "clean") {
            const { read } = this.state;
            this.state = { kind: "saving", read };

            try {
                const text = read();

                if (text !== this.savedText) {
                    const blob = new Blob([text]);

                    const entry = await this.vault.edit(
                        this.id,
                        this.snapshot.entry.revision,
                        blob
                    );

                    this.snapshot = { entry, blob, text };
                } else if (!this.isCurrent(this.snapshot)) {
                    // Undo returned to the old base while a remote edit was waiting.
                    // Never rebase a newer draft on a snapshot the editor hasn't seen.
                    const latest = await this.vault.snapshot(this.id);

                    if (this.state.read !== read) {
                        continue;
                    }

                    if (!latest || !this.isCurrent(latest)) {
                        throw new Error(
                            "This note changed or was deleted. Review your draft."
                        );
                    }

                    this.snapshot = latest;
                }

                if (this.state.read === read) {
                    this.state = { kind: "clean" };
                }
            } catch (error) {
                this.state = {
                    kind: this.isCurrent(this.snapshot)
                        ? "failed"
                        : "conflicted",
                    read: "read" in this.state ? this.state.read : read,
                    problem: message(error)
                };

                throw error;
            }
        }
    }
}
