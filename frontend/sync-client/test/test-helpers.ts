import {
    parseDeviceId,
    parseRelativePath,
    parseStateTag,
    parseVaultUpdateId,
    parseDocumentId
} from "../src/domain";
import { testId, testHash } from "./values";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { SyncError } from "../src/errors/errors";
import type { TextWithCursors } from "reconcile-text";
import {
    FileKind,
    type FileListing,
    type FileListOptions,
    type FileStat,
    type FileSystemOperations
} from "../src/file-operations/filesystem-operations";
import { hash, type FileSnapshot } from "../src/utils/content-utils";
import type {
    ClientStore,
    MetadataPersistenceProvider,
    StoredClient
} from "../src/persistence/store";
import { createEmptySyncState, type SyncState } from "../src/persistence/state";
import { getVaultKey } from "../src/persistence/settings";
import { SyncJournal } from "../src/persistence/journal";
import type { DownloadContext } from "../src/sync-operations/content";
import type { Manifest } from "../src/sync-operations/manifest";
import { SyncClient } from "../src/sync-client";
import { memoryServer, type FakeServerHandlers } from "./memory-server";
import { isInternalPath } from "../src/utils/portable-path";
import type { VaultDocument } from "../src/services/http-response";
import type { WebSocketServerMessage } from "../src/services/types/WebSocketServerMessage";

export type Boundary = (label: string) => void | Promise<void>;

interface MemoryFile extends FileSnapshot {
    cursors?: TextWithCursors["cursors"];
}

export const bytes = (text: string): Uint8Array =>
    new TextEncoder().encode(text);

export class MemoryDisk {
    private readonly entries = new Map<string, MemoryFile | null>([["", null]]);
    private readonly revs = new Map<string, number>();
    private nextRev = 1;

    public boundary: Boundary = (): void => undefined;

    public async stat(path: string): Promise<FileStat | undefined> {
        await this.boundary(`read:stat:${path}`);

        const entry = this.entries.get(path);
        if (entry === undefined) {
            return undefined;
        }

        if (entry === null) {
            return { kind: FileKind.Directory, size: 0 };
        }

        return {
            kind: FileKind.File,
            size: entry.content.length,
            fingerprint: `${entry.content.length}:${this.revs.get(path) ?? 0}`
        };
    }

    public async read(path: string): Promise<MemoryFile | undefined> {
        await this.boundary(`read:snapshot:${path}`);

        const entry = this.entries.get(path);
        assert(entry !== null, `Cannot read directory: ${path}`);

        return entry ? structuredClone(entry) : undefined;
    }

    public async listFilesRecursively({
        root = "",
        skip
    }: FileListOptions = {}): Promise<FileListing> {
        await this.boundary(`read:list:${root}`);

        const files: string[] = [];

        for (const [path, entry] of this.entries) {
            if (path === "" || (root !== "" && !path.startsWith(`${root}/`))) {
                continue;
            }

            if (entry !== null && !(skip?.(path) ?? false)) {
                files.push(path);
            }
        }

        return { files: files.sort().map((path) => ({ path })), blocked: [] };
    }

    public async createDirectory(path: string): Promise<void> {
        await this.boundary(`before:mkdir:${path}`);

        const parts = path.split("/");

        for (let i = 1; i <= parts.length; i++) {
            const prefix = parts.slice(0, i).join("/");

            assert(
                !this.entries.has(prefix) || this.entries.get(prefix) === null,
                `File blocks directory: ${prefix}`
            );

            this.entries.set(prefix, null);
        }

        await this.boundary(`durable:mkdir:${path}`);
    }

    public async write(path: string, snapshot: MemoryFile): Promise<void> {
        await this.boundary(`before:write:${path}`);

        assert(
            this.entries.get(path) !== null,
            `Cannot overwrite directory: ${path}`
        );

        this.entries.set(path, structuredClone(snapshot));
        this.revs.set(path, this.nextRev++);

        await this.boundary(`visible:write:${path}`);
        await this.boundary(`durable:write:${path}`);
    }

    public async writeIfUnchanged(
        path: string,
        expected: Uint8Array | undefined,
        snapshot: FileSnapshot
    ): Promise<void> {
        if (!isDeepStrictEqual((await this.read(path))?.content, expected)) {
            throw SyncError.localChange(path);
        }

        await this.write(path, snapshot);
    }

    public async deleteIfUnchanged(
        path: string,
        expected: Uint8Array
    ): Promise<void> {
        if (!isDeepStrictEqual((await this.read(path))?.content, expected)) {
            throw SyncError.localChange(path);
        }

        await this.deleteFile(path);
    }

    public async atomicUpdateText(
        path: string,
        updater: (current: TextWithCursors) => TextWithCursors
    ): Promise<string> {
        await this.boundary(`before:write:${path}`);

        const existing = this.entries.get(path);

        assert(
            existing !== undefined && existing !== null,
            `Missing file: ${path}`
        );

        const updated = updater({
            text: new TextDecoder("utf-8", {
                fatal: true,
                ignoreBOM: true
            }).decode(existing.content),
            cursors: existing.cursors ?? []
        });

        this.entries.set(path, {
            content: new TextEncoder().encode(updated.text),
            cursors: updated.cursors
        });
        this.revs.set(path, this.nextRev++);

        await this.boundary(`visible:write:${path}`);
        await this.boundary(`durable:write:${path}`);

        return updated.text;
    }

    public async renameDirectory(from: string, to: string): Promise<void> {
        await this.boundary(`before:renameDirectory:${from}->${to}`);

        if (this.entries.get(from) !== null || this.entries.has(to)) {
            throw SyncError.localChange(from);
        }

        for (const [path, entry] of [...this.entries]) {
            if (path === from || path.startsWith(from + "/")) {
                const target = to + path.slice(from.length);
                this.entries.delete(path);
                this.entries.set(target, entry);
                this.revs.delete(path);
                this.revs.set(target, this.nextRev++);
            }
        }

        await this.boundary(`durable:renameDirectory:${from}->${to}`);
    }

    public async renameIfUnchanged(
        from: string,
        to: string,
        expected: Pick<FileStat, "fingerprint">
    ): Promise<void> {
        await this.rename(from, to, expected);
    }

    public async rename(
        from: string,
        to: string,
        expected?: Pick<FileStat, "fingerprint">
    ): Promise<void> {
        await this.boundary(`before:rename:${from}->${to}`);

        const source = this.entries.get(from);

        if (
            !source ||
            (expected?.fingerprint !== undefined &&
                expected.fingerprint !==
                    `${source.content.length}:${this.revs.get(from) ?? 0}`)
        ) {
            throw SyncError.localChange(from);
        }

        assert(!this.entries.has(to), `Destination exists: ${to}`);

        this.entries.set(to, source);
        this.entries.delete(from);
        this.revs.delete(from);
        this.revs.set(to, this.nextRev++);

        await this.boundary(`visible:rename:${from}->${to}`);
        await this.boundary(`durable:rename:${from}->${to}`);
    }

    public async deleteFile(path: string): Promise<void> {
        await this.boundary(`before:unlink:${path}`);

        assert(
            this.entries.get(path) !== null,
            `Cannot delete directory: ${path}`
        );

        this.entries.delete(path);
        this.revs.delete(path);

        await this.boundary(`visible:unlink:${path}`);
        await this.boundary(`durable:unlink:${path}`);
    }

    public async removeEmptyDirectory(path: string): Promise<boolean> {
        if (!this.entries.has(path)) {
            return true;
        }

        if (this.entries.get(path) !== null) {
            return false;
        }

        const prefix = `${path}/`;

        for (const key of this.entries.keys()) {
            if (key.startsWith(prefix)) {
                return false;
            }
        }

        await this.boundary(`before:rmdir:${path}`);
        this.entries.delete(path);

        await this.boundary(`durable:rmdir:${path}`);
        return true;
    }

    public async userWrite(path: string, content: Uint8Array): Promise<void> {
        const parent = parentOf(path);

        if (parent !== "") {
            const parts = parent.split("/");

            for (let i = 1; i <= parts.length; i++) {
                const prefix = parts.slice(0, i).join("/");
                this.entries.set(prefix, null);
            }
        }

        this.entries.set(path, { content: content.slice() });
        this.revs.set(path, this.nextRev++);

        await Promise.resolve();
    }

    public async userRename(from: string, to: string): Promise<void> {
        const source = this.entries.get(from);

        assert(
            source !== undefined && source !== null,
            `Missing source: ${from}`
        );

        const parent = parentOf(to);

        if (parent !== "") {
            const parts = parent.split("/");

            for (let i = 1; i <= parts.length; i++) {
                const prefix = parts.slice(0, i).join("/");
                this.entries.set(prefix, null);
            }
        }

        this.entries.set(to, source);
        this.entries.delete(from);
        this.revs.delete(from);
        this.revs.set(to, this.nextRev++);

        await Promise.resolve();
    }

    public async userDelete(path: string): Promise<void> {
        this.entries.delete(path);
        this.revs.delete(path);

        await Promise.resolve();
    }

    public userFiles(): Map<string, Uint8Array> {
        const result = new Map<string, Uint8Array>();

        for (const [path, entry] of this.entries) {
            if (entry !== null && !isInternalPath(path)) {
                result.set(path, entry.content.slice());
            }
        }

        return result;
    }
}

export class MemoryPersistence implements MetadataPersistenceProvider {
    private data: StoredClient | undefined;

    public constructor(initial?: StoredClient) {
        this.data = initial ? structuredClone(initial) : undefined;
    }

    public boundary: Boundary = (): void => undefined;

    public snapshot(): StoredClient {
        return structuredClone(this.data ?? {});
    }

    public async load(): Promise<StoredClient | undefined> {
        await this.boundary("before:load");
        return this.data ? structuredClone(this.data) : undefined;
    }

    public async save(data: StoredClient): Promise<void> {
        await this.boundary("before:save");
        const { sync } = data;
        this.data = structuredClone(
            sync
                ? {
                      ...data,
                      sync: {
                          ...sync,
                          docs: { ...sync.docs },
                          remoteDocs: { ...sync.remoteDocs }
                      }
                  }
                : data
        );

        await this.boundary("durable:save");
    }
}

export class MemoryWebSocket {
    public static OPEN = 1;
    public readyState: WebSocket["readyState"] = 1;
    public onopen: ((e: Event) => void) | null = null;
    public onclose: ((e: CloseEvent) => void) | null = null;
    public onmessage: ((e: MessageEvent<string>) => void) | null = null;
    public onerror: ((e: Event) => void) | null = null;

    public constructor() {
        queueMicrotask(() => {
            this.onopen?.(new Event("open"));
        });
    }

    public send(data: string): void {
        const message: unknown = JSON.parse(data);
        assert(
            message !== null && typeof message === "object" && "type" in message
        );

        if (message.type === "handshake") {
            queueMicrotask(() => {
                this.emit({ type: "vaultChanged", headEventId: 0 });
            });
        }
    }

    public emit(message: WebSocketServerMessage): void {
        this.onmessage?.(
            new MessageEvent("message", { data: JSON.stringify(message) })
        );
    }

    public close(): void {
        this.readyState = 3;
    }
}

export interface ClientFixture {
    disk: MemoryDisk;
    persistence: MemoryPersistence;
    client: SyncClient;
    emitServerMessage: (message: WebSocketServerMessage) => void;
    recreateClient: () => Promise<SyncClient>;
}

export function fileFixture(
    fs: FileSystemOperations,
    store: ClientStore,
    remoteDocs: Manifest["remoteDocs"] = {},
    versions: Record<number, Uint8Array> = {}
): { context: DownloadContext; journal: SyncJournal; manifest: Manifest } {
    const headEventId = parseVaultUpdateId(
        Math.max(0, ...Object.values(remoteDocs).map((doc) => doc.version))
    );

    const manifest: Manifest = {
        remoteDocs,
        headEventId,
        stateTag: parseStateTag(headEventId + ":remote"),
        ignoredFiles: new Set(),
        excluded: new Set()
    };

    const context: DownloadContext = {
        fs,
        mergeableFileExtensions: ["md"],
        service: {
            getDocumentVersionContent: async ({
                vaultUpdateId
            }): Promise<Uint8Array> => {
                const content = versions[vaultUpdateId];

                assert.ok(
                    content,
                    `Unexpected download of version ${vaultUpdateId}`
                );

                return content;
            },
            streamDocument: async () =>
                assert.fail("Unexpected streamed download")
        }
    };

    return { context, journal: new SyncJournal(store), manifest };
}

export function vaultDoc(
    documentId: string,
    path: string,
    version: number,
    text: string,
    contentVersion = version
): VaultDocument {
    return {
        documentId: testId(documentId),
        path: parseRelativePath(path),
        version: parseVaultUpdateId(version),
        contentVersion: parseVaultUpdateId(contentVersion),
        contentSize: bytes(text).length,
        contentHash: testHash(text),
        updatedDate: "2026-09-19T00:00:00Z",
        userId: "u",
        deviceId: parseDeviceId("peer")
    };
}

// The file's current bytes match this version, but it may have moved locally.
export function setSyncBase(state: SyncState, remote: VaultDocument): void {
    const { documentId, path, version, contentVersion } = remote;
    const doc = state.docs[documentId];
    assert.ok(doc?.observedHash !== undefined);

    doc.basePath = path;
    doc.baseVersion = version;
    doc.baseContent = { version: contentVersion, hash: doc.observedHash };
    state.remoteDocs[documentId] = remote;
}

export async function createClientFixture(
    initialFiles: Record<string, string | { id: string; text: string }>,
    handlers: FakeServerHandlers = {},
    customizeState?: (state: NonNullable<StoredClient["sync"]>) => void
): Promise<ClientFixture> {
    const disk = new MemoryDisk();
    const initialSettings = {
        remoteUri: "http://test",
        vaultName: "test",
        isSyncEnabled: true
    };
    const initial = createEmptySyncState(getVaultKey(initialSettings));

    initial.headEventId = parseVaultUpdateId(0);
    initial.stateTag = parseStateTag("0:empty");

    for (const [path, file] of Object.entries(initialFiles)) {
        const text = typeof file === "string" ? file : file.text;
        const id =
            typeof file === "string"
                ? parseDocumentId(crypto.randomUUID())
                : testId(file.id);

        assert(
            !Object.hasOwn(initial.docs, id),
            `Duplicate fixture document ID: ${id}`
        );

        const raw = bytes(text);
        await disk.userWrite(path, raw);

        initial.docs[id] = {
            path: parseRelativePath(path),
            observedHash: await hash(raw)
        };
    }

    customizeState?.(initial);

    const persistence = new MemoryPersistence({
        settings: initialSettings,
        sync: initial
    });

    const transport = memoryServer(initial, handlers);
    const sockets: { active?: MemoryWebSocket } = {};

    class CapturedSocket extends MemoryWebSocket {
        public constructor() {
            super();
            sockets.active = this;
        }
    }

    const create = async (): Promise<SyncClient> =>
        SyncClient.create({
            fs: disk,
            persistence,
            transport,
            webSocket: CapturedSocket
        });

    const fixture: ClientFixture = {
        disk,
        persistence,
        client: await create(),
        emitServerMessage: (message): void => {
            sockets.active?.emit(message);
        },
        recreateClient: async (): Promise<SyncClient> => {
            fixture.client = await create();
            return fixture.client;
        }
    };

    return fixture;
}

const parentOf = (path: string): string =>
    path.split("/").slice(0, -1).join("/");
