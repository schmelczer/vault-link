import { systemClock, type SyncClock } from "../services/clock";
import type { ClientStore } from "../persistence/store";
import type {
    DocumentId,
    RelativePath,
    VaultUpdateId
} from "../persistence/state";
import type { ClientCursors } from "../services/types/ClientCursors";
import type { CursorSpan } from "../services/types/CursorSpan";
import type { DocumentWithCursors } from "../services/types/DocumentWithCursors";
import type { WebSocketManager } from "../services/websocket-manager";
import { EventListeners } from "../utils/data-structures/event-listeners";
import { CURSOR_HEARTBEAT_INTERVAL_MS } from "../consts";

// Keep these budgets in sync with sync-server/src/consts.rs. The socket
// limit includes JSON escaping, the message type and document metadata.
const MAX_DOCUMENTS = 128;
const MAX_SPANS = 1024;
const MAX_PATH_BYTES = 4096;
const MAX_TOTAL_PATH_BYTES = 16 * 1024;
const MAX_MESSAGE_BYTES = 64 * 1024;
const encoder = new TextEncoder();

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
    private localCursors: [RelativePath, CursorSpan[]][] = [];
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
        private readonly isExcluded: (
            id: DocumentId,
            path: RelativePath
        ) => boolean = () => false,
        private readonly clock: SyncClock = systemClock
    ) {
        this.webSocketManager.onWebSocketStatusChanged.add((connected) => {
            this.stopHeartbeat();

            if (!connected) {
                this.resetHistory();
            } else if (this.localCursors.length) {
                this.publishLocalCursors(true);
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
        this.localCursors = Object.entries(documentToCursors).map(
            ([path, spans]) => [
                path,
                spans.filter(validSpan).slice(0, MAX_SPANS).map(orderedSpan)
            ]
        );

        if (this.webSocketManager.isWebSocketConnected) {
            this.publishLocalCursors(false);
        }
    }

    public refresh(): void {
        if (
            this.localCursors.length &&
            this.webSocketManager.isWebSocketConnected
        ) {
            this.publishLocalCursors(false);
        }

        if (
            this.onRemoteCursorsUpdated.count > 0 &&
            this.latestRemoteCursors.length > 0
        ) {
            this.emitVisibleRemoteCursors();
        }
    }

    public reset(): void {
        this.stopHeartbeat();
        this.resetHistory();
    }

    public resetHistory(): void {
        this.lastCursorMessage = "[]";
        this.latestRemoteCursors = [];
        this.onRemoteCursorsUpdated.trigger([]);
    }

    private stopHeartbeat(): void {
        this.cancelHeartbeat?.();
        this.cancelHeartbeat = undefined;
    }

    private startHeartbeat(): void {
        this.cancelHeartbeat ??= this.clock.every(
            CURSOR_HEARTBEAT_INTERVAL_MS,
            () => {
                this.publishLocalCursors(true);
            },
            true
        );
    }

    private publishLocalCursors(force: boolean): void {
        const documentsWithCursors: DocumentWithCursors[] = [];
        let spansLeft = MAX_SPANS;
        let pathBytesLeft = MAX_TOTAL_PATH_BYTES;
        let bytesLeft =
            MAX_MESSAGE_BYTES -
            encoder.encode(
                JSON.stringify({
                    type: "cursorPositions",
                    documentsWithCursors
                })
            ).length;

        for (const [path, cursors] of this.localCursors) {
            if (documentsWithCursors.length === MAX_DOCUMENTS || !spansLeft) {
                break;
            }

            const id = this.store.findDocumentId(path);
            if (id === undefined || this.isExcluded(id, path)) {
                continue;
            }

            const doc = this.store.state.docs[id];
            const relativePath = doc?.path;
            const base = doc?.baseContent;

            if (
                relativePath === undefined ||
                relativePath.length === 0 ||
                !base ||
                /\p{Cc}/u.test(relativePath) ||
                !cursors.length
            ) {
                continue;
            }

            const size = encoder.encode(relativePath).length;
            if (size > MAX_PATH_BYTES || size > pathBytesLeft) {
                continue;
            }

            const selection = {
                relativePath,
                documentId: id,
                vaultUpdateId: this.isCleanAtVersion(id, base.version)
                    ? base.version
                    : null,
                cursors: cursors.slice(0, spansLeft)
            };
            const cost =
                encoder.encode(JSON.stringify(selection)).length +
                (documentsWithCursors.length ? 1 : 0);
            if (cost > bytesLeft) {
                continue;
            }

            documentsWithCursors.push(selection);
            bytesLeft -= cost;
            pathBytesLeft -= size;
            spansLeft -= selection.cursors.length;
        }

        // Send one empty update to withdraw the last visible selection.
        if (documentsWithCursors.length) {
            this.startHeartbeat();
        } else {
            this.stopHeartbeat();
        }

        const message = JSON.stringify(documentsWithCursors);
        if (
            this.lastCursorMessage === message &&
            (!force || !documentsWithCursors.length)
        ) {
            return;
        }

        this.lastCursorMessage = message;
        this.webSocketManager.updateLocalCursors({ documentsWithCursors });
    }

    private emitVisibleRemoteCursors(): void {
        const visible: MaybeOutdatedClientCursors[] = [];

        for (const client of this.latestRemoteCursors) {
            const documentsWithCursors: DocumentWithCursors[] = [];
            let isAhead = false;
            let isOutdated = false;

            for (const document of client.documentsWithCursors) {
                const { documentId, vaultUpdateId } = document;
                const doc = this.store.state.docs[documentId];
                const relativePath = doc?.path ?? document.relativePath;

                if (this.isExcluded(documentId, relativePath)) {
                    continue;
                }

                const version = doc?.baseContent?.version ?? 0;
                if (
                    vaultUpdateId !== null &&
                    (doc?.path === undefined || version < vaultUpdateId)
                ) {
                    isAhead = true;
                    break;
                }

                if (
                    vaultUpdateId === null ||
                    !this.isCleanAtVersion(documentId, vaultUpdateId)
                ) {
                    isOutdated = true;
                }

                documentsWithCursors.push({ ...document, relativePath });
            }

            if (!isAhead && documentsWithCursors.length) {
                visible.push({ ...client, documentsWithCursors, isOutdated });
            }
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

function validSpan({ start, end }: CursorSpan): boolean {
    return (
        Number.isSafeInteger(start) &&
        start >= 0 &&
        Number.isSafeInteger(end) &&
        end >= 0
    );
}

function orderedSpan({ start, end }: CursorSpan): CursorSpan {
    return { start: Math.min(start, end), end: Math.max(start, end) };
}
