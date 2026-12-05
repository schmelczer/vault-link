import type { FileSystemOperations } from "../file-operations/filesystem-operations";
import type {
    Database,
    DocumentId,
    RelativePath
} from "../persistence/database";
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

// Retain each device's last usable cursors and latest update awaiting content.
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
        private readonly database: Database,
        private readonly webSocketManager: WebSocketManager,
        private readonly fs: FileSystemOperations,
        fileChanges: EventListeners<(path: RelativePath) => unknown>
    ) {
        this.webSocketManager.onWebSocketStatusChanged.add((connected) => {
            if (!connected) {
                this.reset();
                return;
            }

            this.resetSession();
            const refresh = (): void => {
                void this.publishLocalCursors(true).catch(() => {
                    // A concurrent move/deletion can invalidate an editor view;
                    // the next notification or heartbeat retries the snapshot.
                });
            };

            refresh();
            this.cursorTimer = setInterval(
                refresh,
                CURSOR_HEARTBEAT_INTERVAL_MS
            );
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Browser timers have no unref method.
            this.cursorTimer.unref?.();
        });
        this.webSocketManager.onRemoteCursorsUpdateReceived.add(
            async (clientCursors) => {
                const { sessionRevision } = this;
                await this.updateLock.withLock(async () => {
                    if (sessionRevision !== this.sessionRevision) {
                        return;
                    }

                    // The latest message will contain all active clients, so we can delete the ones
                    // from the local list which are no longer active.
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
            const { sessionRevision } = this;
            await this.publishLocalCursors(true);
            const cursors = await this.updateLock.withLock(async () => {
                if (sessionRevision !== this.sessionRevision) {
                    return [];
                }

                for (const clientCursor of this.knownRemoteCursors) {
                    if (
                        clientCursor.documentsWithCursors.some(
                            (document) =>
                                document.relative_path === relativePath ||
                                this.database.state.actualFileManifest[
                                    document.document_id
                                ] === relativePath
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

    // Publish changed editor selections; heartbeats also refresh unchanged ones.
    public async sendLocalCursorsToServer(
        documentToCursors: Record<RelativePath, CursorSpan[]>
    ): Promise<void> {
        this.localCursors = structuredClone(documentToCursors);
        this.localCursorDocuments = {};
        await this.publishLocalCursors(false);
    }

    public reset(): void {
        this.resetSession();
        this.knownRemoteCursors = [];
        this.onRemoteCursorsUpdated.trigger([]);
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
                    this.database.findDocumentId(editorPath);
                if (id === undefined) {
                    continue;
                }

                this.localCursorDocuments[editorPath] = id;
                const relativePath = this.database.state.actualFileManifest[id];
                const base = this.database.state.documents[id]?.base;
                // Wait until the document has a path and an acknowledged version.
                if (relativePath === undefined || base?.vaultUpdateId == null) {
                    continue;
                }

                documentsWithCursors.push({
                    relative_path: relativePath,
                    document_id: id,
                    vault_update_id: base.vaultUpdateId,
                    cursors: cursors.map(({ start, end }) => ({
                        start: Math.min(start, end),
                        end: Math.max(start, end)
                    })) // the client might send directional selections
                });
            }

            const input = JSON.stringify(documentsWithCursors);
            if (!force && this.lastCursorInput === input) {
                return;
            }

            this.lastCursorInput = input;

            for (const doc of documentsWithCursors) {
                if (!(await this.matchesLocalVersion(doc))) {
                    doc.vault_update_id = null;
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
        this.lastCursorInput = "[]";
        this.lastCursorMessage = "[]";
        // Keep serialization intact while old reads drain. A session revision check
        // discards both active and queued work from the retired connection.
    }

    private getRelevantAndPruneKnownClientCursors(): MaybeOutdatedClientCursors[] {
        const result: MaybeOutdatedClientCursors[] = [];
        const included = new Set<string>();

        const retainedCursors = [];
        const retainedFuture = new Set<string>();
        for (const clientCursors of [...this.knownRemoteCursors].reverse()) {
            if (clientCursors.upToDateness === DocumentUpToDateness.Later) {
                // Retain the latest future position so it can become relevant
                // after the corresponding content or manifest is applied.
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
                        relative_path:
                            this.database.state.actualFileManifest[
                                document.document_id
                            ] ?? document.relative_path
                    })
                ),
                isOutdated:
                    clientCursors.upToDateness === DocumentUpToDateness.Prior
            });

            included.add(clientCursors.deviceId);
            retainedCursors.unshift(clientCursors); // to reverse order back to normal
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
        if (document.vault_update_id === null) {
            return DocumentUpToDateness.Prior;
        }

        const path =
            this.database.state.actualFileManifest[document.document_id];
        if (path === undefined) {
            return DocumentUpToDateness.Later;
        }

        const version =
            this.database.state.documents[document.document_id]?.base
                ?.vaultUpdateId ?? 0;
        if (version < document.vault_update_id) {
            return DocumentUpToDateness.Later;
        }

        if (version > document.vault_update_id) {
            return DocumentUpToDateness.Prior;
        }

        return (await this.matchesLocalVersion({
            ...document,
            relative_path: path
        }))
            ? DocumentUpToDateness.UpToDate
            : DocumentUpToDateness.Prior;
    }

    // Hash a coherent read and verify that its identity, path and base still match.
    private async matchesLocalVersion({
        document_id,
        relative_path,
        vault_update_id
    }: DocumentWithCursors): Promise<boolean> {
        const snapshot = await this.fs
            .read(relative_path)
            .catch(() => undefined);
        if (!snapshot) {
            return false;
        }

        const digest = await hash(snapshot.content);
        const { actualFileManifest: local, documents } = this.database.state;
        const base = documents[document_id]?.base;
        return (
            base?.vaultUpdateId === vault_update_id &&
            local[document_id] === relative_path &&
            base.hash === digest
        );
    }
}
