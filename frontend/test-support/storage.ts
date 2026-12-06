import { FileKind } from "../sync-client/src/file-operations/filesystem-operations";
import assert from "node:assert/strict";
import type {
    FileSnapshot,
    FileSystemOperations,
    StoredClient,
    TextWithCursors
} from "sync-client";

export type { StoredClient } from "sync-client";
export type Boundary = (label: string) => void | Promise<void>;
type Entry = FileSnapshot | null; // null is a directory; absence is not a directory.
export interface DiskImage {
    visible: [string, Entry][];
    durable: [string, Entry][];
}
const parent = (path: string) => path.split("/").slice(0, -1).join("/");
export const isInternal = (path: string) =>
    path.normalize("NFC").toUpperCase().split("/")[0] === ".VAULT-LINK-SYNC";

/** The adapter and the editor are deliberately separate APIs. Engine writes do
 * not generate editor notifications. All returned snapshots are owned copies.
 *
 * This models atomic namespace operations, not a particular filesystem's
 * journal. At a visible boundary a power loss may roll back the operation;
 * a process death alone does not roll back the kernel's dirty state.
 */
export class MemoryDisk implements FileSystemOperations {
    private visible = new Map<string, Entry>([["", null]]);
    private durable = new Map<string, Entry>([["", null]]);
    private visibleRevs = new Map<string, number>();
    private durableRevs = new Map<string, number>();
    private nextRev = 1;
    private crashRevision = 0;
    public boundary: Boundary = () => {};

    private bumpRev(path: string): void {
        this.visibleRevs.set(path, this.nextRev++);
    }

    public image(): DiskImage {
        return structuredClone({
            visible: [...this.visible],
            durable: [...this.durable]
        });
    }

    public restore(image: DiskImage): void {
        this.visible = new Map(structuredClone(image.visible));
        this.durable = new Map(structuredClone(image.durable));
        this.visibleRevs.clear();
        this.durableRevs.clear();
        for (const [path, entry] of this.visible) {
            if (entry !== null) this.visibleRevs.set(path, this.nextRev++);
        }
        for (const [path, entry] of this.durable) {
            if (entry !== null) this.durableRevs.set(path, this.nextRev++);
        }
    }

    public crash(powerLoss = false): void {
        this.crashRevision++;
        if (powerLoss) {
            this.visible = structuredClone(this.durable);
            this.visibleRevs = new Map(this.durableRevs);
        }
    }

    // Fence an abandoned runtime, including calls it makes after a restart.
    public session(): FileSystemOperations {
        const crashRevision = this.crashRevision;
        return new Proxy(this, {
            get: (target, key) => {
                const value = Reflect.get(target, key);
                if (typeof value !== "function") return value;
                return (...args: unknown[]) => {
                    assert.equal(
                        this.crashRevision,
                        crashRevision,
                        "Access from crashed filesystem session"
                    );
                    return value.apply(target, args);
                };
            }
        });
    }

    private check(path: string): void {
        assert(
            !path.startsWith("/") &&
                !path.includes("\\") &&
                !path.includes("\0"),
            `Unsafe path: ${path}`
        );
        assert(
            path === "" ||
                path
                    .split("/")
                    .every(
                        (part) => part !== "" && part !== "." && part !== ".."
                    ),
            `Unsafe path: ${path}`
        );
        for (let ancestor = parent(path); ancestor; ancestor = parent(ancestor))
            assert(
                !this.visible.has(ancestor) ||
                    this.visible.get(ancestor) === null,
                `File ancestor: ${ancestor}`
            );
    }

    private async change(
        label: string,
        paths: string[],
        mutate: () => void
    ): Promise<void> {
        const crashRevision = this.crashRevision;
        await this.boundary(`before:${label}`);
        assert.equal(
            this.crashRevision,
            crashRevision,
            "Mutation resumed after crash"
        );
        mutate();
        await this.boundary(`visible:${label}`);
        assert.equal(
            this.crashRevision,
            crashRevision,
            "Flush resumed after crash"
        );
        for (const path of paths) {
            if (this.visible.has(path)) {
                this.durable.set(
                    path,
                    structuredClone(this.visible.get(path)!)
                );
                const rev = this.visibleRevs.get(path);
                if (rev !== undefined) this.durableRevs.set(path, rev);
                else this.durableRevs.delete(path);
            } else {
                this.durable.delete(path);
                this.durableRevs.delete(path);
            }
        }
        await this.boundary(`durable:${label}`);
        assert.equal(
            this.crashRevision,
            crashRevision,
            "Operation returned after crash"
        );
    }

    public async stat(path: string) {
        this.check(path);
        await this.boundary(`read:stat:${path}`);
        const entry = this.visible.get(path);
        return entry === undefined
            ? undefined
            : entry === null
              ? { kind: FileKind.Directory, size: 0 }
              : {
                    kind: FileKind.File,
                    size: entry.content.length,
                    fingerprint: `${entry.content.length}:${this.visibleRevs.get(path) ?? 0}`
                };
    }

    public async read(path: string): Promise<FileSnapshot | undefined> {
        this.check(path);
        await this.boundary(`read:snapshot:${path}`);
        const entry = this.visible.get(path);
        assert(entry !== null, `Cannot read directory: ${path}`);
        return structuredClone(entry);
    }

    public async listFilesRecursively(
        root = "",
        onDirectory?: (path: string) => void
    ): Promise<string[]> {
        this.check(root);
        await this.boundary(`read:list:${root}`);
        assert.equal(
            this.visible.get(root),
            null,
            `Cannot list non-directory: ${root}`
        );
        const files: string[] = [];
        for (const [path, entry] of this.visible) {
            if (!path || (root && !path.startsWith(`${root}/`))) continue;
            if (entry === null) onDirectory?.(path);
            else files.push(path);
        }
        return files.sort();
    }

    public userFiles(): Map<string, Uint8Array> {
        return new Map(
            [...this.visible]
                .filter(([p, e]) => e !== null && !isInternal(p))
                .map(([p, e]) => [p, e!.content.slice()])
        );
    }

    public async createDirectory(path: string): Promise<void> {
        this.check(path);
        const paths: string[] = [];
        for (let p = path; p; p = parent(p)) paths.unshift(p);
        await this.change(`mkdir:${path}`, paths, () => {
            for (const p of paths)
                assert(
                    !this.visible.has(p) || this.visible.get(p) === null,
                    `File blocks directory: ${p}`
                );
            for (const p of paths) this.visible.set(p, null);
        });
    }

    public async write(path: string, snapshot: FileSnapshot): Promise<void> {
        this.check(path);
        await this.change(`write:${path}`, [path], () => {
            assert(
                this.visible.get(path) !== null,
                `Cannot overwrite directory: ${path}`
            );
            assert.equal(
                this.visible.get(parent(path)),
                null,
                `Parent missing: ${path}`
            );
            this.visible.set(path, structuredClone(snapshot));
            this.bumpRev(path);
        });
    }

    public async atomicUpdateText(
        path: string,
        updater: (current: TextWithCursors) => TextWithCursors
    ): Promise<string> {
        this.check(path);
        let text = "";
        await this.change(`write:${path}`, [path], () => {
            const snapshot = this.visible.get(path);
            assert(snapshot, `Missing text file: ${path}`);
            const result = updater({
                text: new TextDecoder("utf-8", {
                    fatal: true,
                    ignoreBOM: true
                }).decode(snapshot.content),
                cursors: snapshot.cursors ?? []
            });
            text = result.text;
            this.visible.set(path, {
                content: new TextEncoder().encode(text),
                cursors: result.cursors
            });
            this.bumpRev(path);
        });
        return text;
    }

    public async rename(from: string, to: string): Promise<void> {
        this.check(from);
        this.check(to);
        await this.change(`rename:${from}->${to}`, [from, to], () => {
            const source = this.visible.get(from);
            assert(source, `Source is not a regular file: ${from}`);
            assert(!this.visible.has(to), `Destination exists: ${to}`);
            assert.equal(
                this.visible.get(parent(to)),
                null,
                `Parent missing: ${to}`
            );
            this.visible.set(to, source);
            this.visible.delete(from);
            this.visibleRevs.delete(from);
            this.bumpRev(to);
        });
    }

    public async removeEmptyDirectory(path: string): Promise<boolean> {
        this.check(path);
        assert(path, "Cannot remove root");
        const occupied = () =>
            Boolean(this.visible.get(path)) ||
            [...this.visible.keys()].some((p) => p.startsWith(path + "/"));
        if (occupied()) return false;
        if (!this.visible.has(path)) return true;
        let removed = false;
        const affected = [
            path,
            ...[...this.durable.keys()].filter((p) => p.startsWith(path + "/"))
        ];
        await this.change(`rmdir:${path}`, affected, () => {
            if (occupied()) return;
            this.visible.delete(path);
            removed = true;
        });
        return removed;
    }

    public async deleteFile(path: string): Promise<void> {
        this.check(path);
        await this.change(`unlink:${path}`, [path], () => {
            const entry = this.visible.get(path);
            assert(entry !== null, `Cannot unlink directory: ${path}`);
            this.visible.delete(path);
            this.visibleRevs.delete(path);
        });
    }

    // External editor mutations are durable by default and may replace files.
    public async userWrite(path: string, content: Uint8Array): Promise<void> {
        this.check(path);
        await this.createDirectory(parent(path));
        assert(
            this.visible.get(path) !== null,
            `Cannot overwrite directory: ${path}`
        );
        this.visible.set(path, { content: content.slice() });
        this.durable.set(path, { content: content.slice() });
        const rev = this.nextRev++;
        this.visibleRevs.set(path, rev);
        this.durableRevs.set(path, rev);
    }

    public async userDelete(path: string): Promise<void> {
        this.check(path);
        assert(this.visible.get(path), `Cannot delete missing file: ${path}`);
        this.visible.delete(path);
        this.durable.delete(path);
        this.visibleRevs.delete(path);
        this.durableRevs.delete(path);
    }

    public async userRename(from: string, to: string): Promise<void> {
        this.check(from);
        this.check(to);
        await this.createDirectory(parent(to));
        const source = this.visible.get(from);
        assert(source, `Source is not a regular file: ${from}`);
        assert(
            this.visible.get(to) !== null,
            `Cannot overwrite directory: ${to}`
        );
        // Editors may explicitly replace a destination. This is NOT the
        // engine's rename API, which must never overwrite it.
        this.visible.delete(from);
        this.durable.delete(from);
        this.visibleRevs.delete(from);
        this.durableRevs.delete(from);
        this.visible.set(to, structuredClone(source));
        this.durable.set(to, structuredClone(source));
        const rev = this.nextRev++;
        this.visibleRevs.set(to, rev);
        this.durableRevs.set(to, rev);
    }
}

// Atomic replacement with both definite failure and uncertain success.
export class MemoryPersistence {
    private durable: StoredClient;
    public boundary: Boundary = () => {};
    public constructor(initial: StoredClient = {}) {
        this.durable = structuredClone(initial);
    }
    public async load(): Promise<StoredClient> {
        await this.boundary("before:load");
        return structuredClone(this.durable);
    }
    public snapshot(): StoredClient {
        return structuredClone(this.durable);
    }
    public async save(next: StoredClient): Promise<void> {
        const owned = structuredClone(next);
        await this.boundary("before:save");
        this.durable = owned;
        await this.boundary("durable:save");
    }
}
