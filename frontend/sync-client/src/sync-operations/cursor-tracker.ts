import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import type {
    ClientStore,
    DocumentId,
    RelativePath
} from "../persistence/store";
import type { ClientCursors } from "../services/types/ClientCursors";
import type { CursorSpan } from "../services/types/CursorSpan";
import type { DocumentWithCursors } from "../services/types/DocumentWithCursors";
import type { WebSocketManager } from "../services/websocket-manager";
import type { MaybeOutdatedClientCursors } from "../types/maybe-outdated-client-cursors";
import { DocumentUpToDateness } from "../types/document-up-to-dateness";
import { hash } from "../utils/hash";
import { Lock } from "../utils/data-structures/locks";
import { EventListeners } from "../utils/data-structures/event-listeners";
import { CURSOR_HEARTBEAT_INTERVAL_MS } from "../consts";

// Lazy collaborative cursor tracker: stays completely idle (zero disk hashes,
// zero heartbeats) when no local cursors are active and no remote listeners exist.
export class CursorTracker {
    public readonly onRemoteCursorsUpdated = new EventListeners<
        (cursors: MaybeOutdatedClientCursors[]) => unknown
    >();

    private readonly updateLock = new Lock();
    private sessionRevision = 0;

    private knownRemoteCursors: (ClientCursors & {
        upToDateness: DocumentUpToDateness;
    })[] = [];

    private lastCursorInput = "[]";
    private lastCursorMessage = "[]";
    private localCursors: Record<RelativePath, CursorSpan[]> = {};
    private localCursorDocuments: Record<RelativePath, DocumentId> = {};
    private cursorTimer?: ReturnType<typeof setInterval>;
    private readonly sendLock = new Lock();

    public constructor(
        private readonly store: Pick<ClientStore, "state" | "findDocumentId">,
        private readonly webSocketManager: WebSocketManager,
        private readonly fs: Pick<FileSystemOperations, "read">,
        fileChanges: EventListeners<(path: RelativePath) => unknown>
    ) {
        this.webSocketManager.onWebSocketStatusChanged.add((connected) => {
            if (!connected) {
                this.reset();
                return;
            }

            this.resetSession();
            if (this.hasLocalCursors()) {
                this.startHeartbeat();
            }
        });

        this.webSocketManager.onRemoteCursorsUpdateReceived.add(
            async (clientCursors) => {
                if (this.onRemoteCursorsUpdated.count === 0) {
                    return;
                }

                const { sessionRevision } = this;
                await this.updateLock.withLock(async () => {
                    if (sessionRevision !== this.sessionRevision) {
                        return;
                    }

                    const allIds = new Set(
                        clientCursors.map((c) => c.deviceId)
                    );
                    const updatedKnownRemoteCursors =
                        this.knownRemoteCursors.filter((c) =>
                            allIds.has(c.deviceId)
                        );

                    for (const cursor of clientCursors) {
                        updatedKnownRemoteCursors.push({
                            ...cursor,
                            upToDateness:
                                await this.getDocumentsUpToDateness(cursor)
                        });
                    }

                    if (sessionRevision !== this.sessionRevision) {
                        return;
                    }

                    this.knownRemoteCursors = updatedKnownRemoteCursors;
                    this.onRemoteCursorsUpdated.trigger(
                        this.getRelevantAndPruneKnownClientCursors()
                    );
                });
            }
        );

        fileChanges.add(async (relativePath) => {
            if (
                !this.hasLocalCursors() &&
                this.onRemoteCursorsUpdated.count === 0
            ) {
                return;
            }

            const { sessionRevision } = this;
            if (this.hasLocalCursors()) {
                await this.publishLocalCursors(true);
            }

            if (this.onRemoteCursorsUpdated.count === 0) {
                return;
            }

            const cursors = await this.updateLock.withLock(async () => {
                if (sessionRevision !== this.sessionRevision) {
                    return [];
                }

                for (const clientCursor of this.knownRemoteCursors) {
                    if (
                        clientCursor.documentsWithCursors.some(
                            (document) =>
                                document.relativePath === relativePath ||
                                this.store.state.docs[document.documentId]
                                    ?.path === relativePath
                        )
                    ) {
                        clientCursor.upToDateness =
                            await this.getDocumentsUpToDateness(clientCursor);
                    }
                }

                return sessionRevision === this.sessionRevision
                    ? this.getRelevantAndPruneKnownClientCursors()
                    : [];
            });

            if (sessionRevision === this.sessionRevision) {
                this.onRemoteCursorsUpdated.trigger(cursors);
            }
        });
    }

    // Publish changed editor selections; heartbeats refresh active selections only.
    public async sendLocalCursorsToServer(
        documentToCursors: Record<RelativePath, CursorSpan[]>
    ): Promise<void> {
        this.localCursors = structuredClone(documentToCursors);
        this.localCursorDocuments = {};
        if (this.hasLocalCursors()) {
            if (
                this.webSocketManager.isWebSocketConnected &&
                this.cursorTimer === undefined
            ) {
                this.startHeartbeat(false);
            }
        } else {
            clearInterval(this.cursorTimer);
            this.cursorTimer = undefined;
        }

        await this.publishLocalCursors(false);
    }

    public reset(): void {
        this.resetSession();
        this.knownRemoteCursors = [];
        this.onRemoteCursorsUpdated.trigger([]);
    }

    private hasLocalCursors(): boolean {
        return Object.keys(this.localCursors).length > 0;
    }

    private startHeartbeat(publishImmediately = true): void {
        clearInterval(this.cursorTimer);
        const refresh = (): void => {
            if (!this.hasLocalCursors()) {
                clearInterval(this.cursorTimer);
                this.cursorTimer = undefined;
                return;
            }

            void this.publishLocalCursors(true).catch(() => {
                // A concurrent move/deletion can invalidate an editor view;
                // the next notification or heartbeat retries the snapshot.
            });
        };

        if (publishImmediately) {
            refresh();
        }

        this.cursorTimer = setInterval(refresh, CURSOR_HEARTBEAT_INTERVAL_MS);
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Browser timers have no unref method.
        this.cursorTimer.unref?.();
    }

    private async publishLocalCursors(force: boolean): Promise<void> {
        const { sessionRevision } = this;
        await this.sendLock.withLock(async () => {
            if (sessionRevision !== this.sessionRevision) {
                return;
            }

            const documentsWithCursors: DocumentWithCursors[] = [];

            for (const [editorPath, cursors] of Object.entries(
                this.localCursors
            )) {
                const id =
                    this.localCursorDocuments[editorPath] ??
                    this.store.findDocumentId(editorPath);
                if (id === undefined) {
                    continue;
                }

                this.localCursorDocuments[editorPath] = id;
                const doc = this.store.state.docs[id];
                const relativePath = doc?.path;
                const base = doc?.baseContent;
                if (relativePath === undefined || base === undefined) {
                    continue;
                }

                documentsWithCursors.push({
                    relativePath,
                    documentId: id,
                    vaultUpdateId: base.version,
                    cursors: cursors.map(({ start, end }) => ({
                        start: Math.min(start, end),
                        end: Math.max(start, end)
                    }))
                });
            }

            const input = JSON.stringify(documentsWithCursors);
            if (!force && this.lastCursorInput === input) {
                return;
            }

            this.lastCursorInput = input;

            for (const doc of documentsWithCursors) {
                if (!(await this.matchesLocalVersion(doc))) {
                    doc.vaultUpdateId = null;
                }
            }

            if (sessionRevision !== this.sessionRevision) {
                return;
            }

            const message = JSON.stringify(documentsWithCursors);
            if (!force && this.lastCursorMessage === message) {
                return;
            }

            this.lastCursorMessage = message;

            this.webSocketManager.updateLocalCursors({ documentsWithCursors });
        });
    }

    private resetSession(): void {
        this.sessionRevision++;
        clearInterval(this.cursorTimer);
        this.cursorTimer = undefined;
        this.lastCursorInput = "[]";
        this.lastCursorMessage = "[]";
    }

    private getRelevantAndPruneKnownClientCursors(): MaybeOutdatedClientCursors[] {
        const result: MaybeOutdatedClientCursors[] = [];
        const included = new Set<string>();

        const retainedCursors = [];
        const retainedFuture = new Set<string>();
        for (const clientCursors of [...this.knownRemoteCursors].reverse()) {
            if (clientCursors.upToDateness === DocumentUpToDateness.Later) {
                if (!retainedFuture.has(clientCursors.deviceId)) {
                    retainedCursors.unshift(clientCursors);
                    retainedFuture.add(clientCursors.deviceId);
                }

                continue;
            }

            if (included.has(clientCursors.deviceId)) {
                continue;
            }

            result.push({
                ...clientCursors,
                documentsWithCursors: clientCursors.documentsWithCursors.map(
                    (document) => ({
                        ...document,
                        relativePath:
                            this.store.state.docs[document.documentId]?.path ??
                            document.relativePath
                    })
                ),
                isOutdated:
                    clientCursors.upToDateness === DocumentUpToDateness.Prior
            });

            included.add(clientCursors.deviceId);
            retainedCursors.unshift(clientCursors);
        }

        this.knownRemoteCursors = retainedCursors;
        return result;
    }

    private async getDocumentsUpToDateness(
        clientCursor: ClientCursors
    ): Promise<DocumentUpToDateness> {
        let result = DocumentUpToDateness.UpToDate;
        for (const document of clientCursor.documentsWithCursors) {
            const status = await this.getDocumentUpToDateness(document);
            if (status === DocumentUpToDateness.Later) {
                return status;
            }

            if (status === DocumentUpToDateness.Prior) {
                result = status;
            }
        }

        return result;
    }

    private async getDocumentUpToDateness(
        document: DocumentWithCursors
    ): Promise<DocumentUpToDateness> {
        if (document.vaultUpdateId === null) {
            return DocumentUpToDateness.Prior;
        }

        const doc = this.store.state.docs[document.documentId];
        if (doc?.path === undefined) {
            return DocumentUpToDateness.Later;
        }

        const version = doc.baseContent?.version ?? 0;
        if (version < document.vaultUpdateId) {
            return DocumentUpToDateness.Later;
        }

        if (version > document.vaultUpdateId) {
            return DocumentUpToDateness.Prior;
        }

        return (await this.matchesLocalVersion({
            ...document,
            relativePath: doc.path
        }))
            ? DocumentUpToDateness.UpToDate
            : DocumentUpToDateness.Prior;
    }

    private async matchesLocalVersion({
        documentId,
        relativePath,
        vaultUpdateId
    }: DocumentWithCursors): Promise<boolean> {
        const snapshot = await this.fs
            .read(relativePath)
            .catch(() => undefined);
        if (!snapshot) {
            return false;
        }

        const digest = await hash(snapshot.content);
        const doc = this.store.state.docs[documentId];
        return (
            doc?.baseContent?.version === vaultUpdateId &&
            doc.path === relativePath &&
            doc.baseContent.hash === digest
        );
    }
}
