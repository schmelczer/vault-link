import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FileSnapshot, TextWithCursors } from "sync-client";
import { NodeFileSystemOperations } from "../local-client-cli/src/node-filesystem";
import { MemoryDisk, isInternal, type DiskImage } from "./storage";

/** The production CLI adapter, with a separate external-editor API and portable
 * crash images. Native probes stay synchronous, just like copy/unlink and
 * truncate/write in production. This models process death, not power loss. */
export class NativeDisk extends MemoryDisk {
    public readonly root: string;
    public nativeBoundary: (label: string) => void = () => {};
    private readonly adapter: NodeFileSystemOperations;
    public constructor(
        root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-link-disk-"))
    ) {
        super();
        this.root = root;
        this.adapter = new NodeFileSystemOperations(this.root, {
            checkpoint: (label) => this.nativeBoundary(label),
            write: (fd, data) => {
                assert(typeof fd === "number" && data instanceof Uint8Array);
                const middle = Math.floor(data.length / 2);
                fs.writeFileSync(fd, data.subarray(0, middle));
                this.nativeBoundary("native:partial-write");
                fs.writeFileSync(fd, data.subarray(middle));
            }
        });
    }
    public override image(): DiskImage {
        const visible: DiskImage["visible"] = [["", null]];
        const walk = (relative: string): void => {
            for (const entry of fs.readdirSync(path.join(this.root, relative), {
                withFileTypes: true
            })) {
                const name = relative
                    ? `${relative}/${entry.name}`
                    : entry.name;
                if (entry.isDirectory()) {
                    visible.push([name, null]);
                    walk(name);
                } else {
                    assert(entry.isFile());
                    visible.push([
                        name,
                        {
                            content: new Uint8Array(
                                fs.readFileSync(path.join(this.root, name))
                            )
                        }
                    ]);
                }
            }
        };
        walk("");
        return { visible, durable: structuredClone(visible) };
    }
    public override restore(image: DiskImage): void {
        for (const name of fs.readdirSync(this.root))
            fs.rmSync(path.join(this.root, name), {
                recursive: true,
                force: true
            });
        for (const [name, entry] of image.visible) {
            if (!name) continue;
            const absolute = path.join(this.root, name);
            assert(
                absolute.startsWith(this.root + path.sep),
                "Unsafe crash image"
            );
            if (entry === null) fs.mkdirSync(absolute, { recursive: true });
            else {
                fs.mkdirSync(path.dirname(absolute), { recursive: true });
                fs.writeFileSync(absolute, entry.content);
            }
        }
    }
    public override crash(powerLoss = false): void {
        assert(!powerLoss, "Native disk probes model process termination only");
        super.crash();
    }
    public dispose(): void {
        fs.rmSync(this.root, { recursive: true, force: true });
    }
    private async mutation(
        label: string,
        operation: () => Promise<void>
    ): Promise<void> {
        await this.boundary(`before:${label}`);
        await operation();
        await this.boundary(`visible:${label}`);
        await this.boundary(`durable:${label}`);
    }
    public override async stat(relative: string) {
        await this.boundary(`read:stat:${relative}`);
        return this.adapter.stat(relative);
    }
    public override async read(relative: string) {
        await this.boundary(`read:snapshot:${relative}`);
        return this.adapter.read(relative);
    }
    public override async listFilesRecursively(
        relative = "",
        onDirectory?: (path: string) => void
    ) {
        await this.boundary(`read:list:${relative}`);
        return this.adapter.listFilesRecursively(relative, onDirectory);
    }
    public override async createDirectory(relative: string) {
        await this.mutation(`mkdir:${relative}`, () =>
            this.adapter.createDirectory(relative)
        );
    }
    public override async write(relative: string, snapshot: FileSnapshot) {
        await this.mutation(`write:${relative}`, () =>
            this.adapter.write(relative, snapshot)
        );
    }
    public override async atomicUpdateText(
        relative: string,
        update: (text: TextWithCursors) => TextWithCursors
    ) {
        let result = "";
        await this.mutation(`write:${relative}`, async () => {
            result = await this.adapter.atomicUpdateText(relative, update);
        });
        return result;
    }
    public override async rename(from: string, to: string) {
        await this.mutation(`rename:${from}->${to}`, () =>
            this.adapter.rename(from, to)
        );
    }
    public override async deleteFile(relative: string) {
        await this.mutation(`unlink:${relative}`, () =>
            this.adapter.deleteFile(relative)
        );
    }
    public override async removeEmptyDirectory(
        relative: string
    ): Promise<boolean> {
        let removed = false;
        await this.mutation(`rmdir:${relative}`, async () => {
            removed = await this.adapter.removeEmptyDirectory(relative);
        });
        return removed;
    }
    public override userFiles(): Map<string, Uint8Array> {
        return new Map(
            this.image().visible.flatMap(([name, entry]) =>
                entry && !isInternal(name)
                    ? [[name, entry.content.slice()] as const]
                    : []
            )
        );
    }
    public override async userWrite(relative: string, content: Uint8Array) {
        const absolute = path.join(this.root, relative);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, content);
    }
    public override async userRename(from: string, to: string) {
        fs.mkdirSync(path.dirname(path.join(this.root, to)), {
            recursive: true
        });
        fs.renameSync(path.join(this.root, from), path.join(this.root, to));
    }
    public override async userDelete(relative: string) {
        fs.unlinkSync(path.join(this.root, relative));
    }
}
