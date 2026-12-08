import { systemClock, type SyncClock } from "../services/clock";
import type {
    ClientStore,
    DocumentId,
    RelativePath,
    VaultUpdateId
} from "../persistence/store";
import type { ClientCursors } from "../services/types/ClientCursors";
import type { CursorSpan } from "../services/types/CursorSpan";
import type { DocumentWithCursors } from "../services/types/DocumentWithCursors";
import type { WebSocketManager } from "../services/websocket-manager";
import { EventListeners } from "../utils/data-structures/event-listeners";
import { CURSOR_HEARTBEAT_INTERVAL_MS } from "../consts";

export interface MaybeOutdatedClientCursors extends ClientCursors {
    isOutdated: boolean;
}

/**
 * Synchronous, in-memory collaborative cursor tracker.
 * Stays idle (no timers or work) when no local cursors or remote listeners exist.
 */
export class CursorTracker {
    public readonly onRemoteCursorsUpdated = new EventListeners<
        [cursors: MaybeOutdatedClientCursors[]]
    >();

    private latestRemoteCursors: ClientCursors[] = [];
    private lastCursorMessage = "[]";
    private localCursors: Record<RelativePath, CursorSpan[]> = {};
    private cancelHeartbeat: (() => void) | undefined;

    public constructor(
        private readonly store: Pick<ClientStore, "state" | "findDocumentId">,
        private readonly webSocketManager: Pick<
            WebSocketManager,
            | "isWebSocketConnected"
            | "onWebSocketStatusChanged"
            | "onRemoteCursorsUpdateReceived"
            | "updateLocalCursors"
        >,
        private readonly isPathDirty: (path: RelativePath) => boolean = () =>
            false,
        private readonly clock: SyncClock = systemClock
    ) {
        this.webSocketManager.onWebSocketStatusChanged.add((connected) => {
            if (!connected) {
                this.reset();
                return;
            }

            this.resetSession();
            if (this.hasLocalCursors()) {
                this.startHeartbeat(true);
            }
        });

        this.webSocketManager.onRemoteCursorsUpdateReceived.add(
            (clientCursors) => {
                if (this.onRemoteCursorsUpdated.count === 0) {
                    return;
                }

                this.latestRemoteCursors = clientCursors;
                this.emitVisibleRemoteCursors();
            }
        );
    }

    public sendLocalCursorsToServer(
        documentToCursors: Record<RelativePath, CursorSpan[]>
    ): void {
        this.localCursors = structuredClone(documentToCursors);
        if (this.hasLocalCursors()) {
            if (
                this.webSocketManager.isWebSocketConnected &&
                this.cancelHeartbeat === undefined
            ) {
                this.startHeartbeat(false);
            }
        } else {
            this.cancelHeartbeat?.();
            this.cancelHeartbeat = undefined;
        }

        this.publishLocalCursors(false);
    }

    public refresh(): void {
        if (
            this.hasLocalCursors() &&
            this.webSocketManager.isWebSocketConnected
        ) {
            this.publishLocalCursors(true);
        }

        if (
            this.onRemoteCursorsUpdated.count > 0 &&
            this.latestRemoteCursors.length > 0
        ) {
            this.emitVisibleRemoteCursors();
        }
    }

    public reset(): void {
        this.resetSession();
        this.latestRemoteCursors = [];
        this.onRemoteCursorsUpdated.trigger([]);
    }

    private hasLocalCursors(): boolean {
        return Object.keys(this.localCursors).length > 0;
    }

    private resetSession(): void {
        this.cancelHeartbeat?.();
        this.cancelHeartbeat = undefined;
        this.lastCursorMessage = "[]";
    }

    private startHeartbeat(publishImmediately: boolean): void {
        this.cancelHeartbeat?.();
        const tick = (): void => {
            if (!this.hasLocalCursors()) {
                this.cancelHeartbeat?.();
                this.cancelHeartbeat = undefined;
                return;
            }

            this.publishLocalCursors(true);
        };

        if (publishImmediately) {
            tick();
        }

        this.cancelHeartbeat = this.clock.every(
            CURSOR_HEARTBEAT_INTERVAL_MS,
            tick,
            true
        );
    }

    private publishLocalCursors(force: boolean): void {
        const documentsWithCursors: DocumentWithCursors[] = [];
        for (const [path, cursors] of Object.entries(this.localCursors)) {
            const id = this.store.findDocumentId(path);
            if (id === undefined) {
                continue;
            }

            const doc = this.store.state.docs[id];
            const relativePath = doc?.path;
            const base = doc?.baseContent;
            if (relativePath === undefined || base === undefined) {
                continue;
            }

            documentsWithCursors.push({
                relativePath,
                documentId: id,
                vaultUpdateId: this.isCleanAtVersion(id, base.version)
                    ? base.version
                    : null,
                cursors: cursors.map(({ start, end }) => ({
                    start: Math.min(start, end),
                    end: Math.max(start, end)
                }))
            });
        }

        const message = JSON.stringify(documentsWithCursors);
        if (!force && this.lastCursorMessage === message) {
            return;
        }

        this.lastCursorMessage = message;
        this.webSocketManager.updateLocalCursors({ documentsWithCursors });
    }

    private emitVisibleRemoteCursors(): void {
        const visible: MaybeOutdatedClientCursors[] = [];
        for (const client of this.latestRemoteCursors) {
            let isAhead = false;
            let isOutdated = false;
            for (const document of client.documentsWithCursors) {
                if (document.vaultUpdateId === null) {
                    isOutdated = true;
                    continue;
                }

                const doc = this.store.state.docs[document.documentId];
                const version = doc?.baseContent?.version ?? 0;
                if (
                    doc?.path === undefined ||
                    version < document.vaultUpdateId
                ) {
                    isAhead = true;
                    break;
                }

                if (
                    version > document.vaultUpdateId ||
                    !this.isCleanAtVersion(
                        document.documentId,
                        document.vaultUpdateId
                    )
                ) {
                    isOutdated = true;
                }
            }

            if (isAhead) {
                continue;
            }

            visible.push({
                ...client,
                documentsWithCursors: client.documentsWithCursors.map(
                    (document) => ({
                        ...document,
                        relativePath:
                            this.store.state.docs[document.documentId]?.path ??
                            document.relativePath
                    })
                ),
                isOutdated
            });
        }

        this.onRemoteCursorsUpdated.trigger(visible);
    }

    private isCleanAtVersion(
        documentId: DocumentId,
        version: VaultUpdateId
    ): boolean {
        const doc = this.store.state.docs[documentId];
        return (
            doc?.path !== undefined &&
            doc.baseContent?.version === version &&
            doc.observedHash === doc.baseContent.hash &&
            !this.isPathDirty(doc.path)
        );
    }
}
