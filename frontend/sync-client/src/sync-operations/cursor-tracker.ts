import {
    type DocumentId,
    type RelativePath,
    type VaultUpdateId,
    parseRelativePath,
    type PathInput
} from "../domain";
import { systemClock, type SyncClock } from "../services/clock";
import type { ClientStore } from "../persistence/store";
import type { CursorSpan } from "../services/types/CursorSpan";
import {
    type ClientCursors,
    type DocumentWithCursors,
    isCursorSpan,
    MAX_DOCUMENTS,
    MAX_SPANS,
    MAX_MESSAGE_BYTES
} from "../services/websocket-message";
import type { WebSocketManager } from "../services/websocket-manager";
import { EventListeners } from "../utils/data-structures/event-listeners";

const encoder = new TextEncoder();

export interface RemoteClientCursors extends ClientCursors {
    documentsWithCursors: (DocumentWithCursors & {
        relativePath: RelativePath;
        isOutdated: boolean;
    })[];
}

/**
 * Synchronous, in-memory collaborative cursor tracker.
 * Stays idle (no timers or work) when no local cursors or remote listeners exist.
 */
export class CursorTracker {
    public readonly onRemoteCursorsUpdated = new EventListeners<
        [cursors: RemoteClientCursors[]]
    >();

    private latestRemoteCursors: ClientCursors[] = [];
    private heartbeatMs: number | undefined;
    private lastCursorMessage = "[]";
    private localCursors: {
        path: RelativePath;
        cursors: CursorSpan[];
        owner: DocumentId | undefined;
    }[] = [];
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
        private readonly isBlocked: (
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
        documentToCursors: Record<PathInput, CursorSpan[]>
    ): void {
        this.localCursors = Object.entries(documentToCursors).map(
            ([input, spans]) => {
                const path = parseRelativePath(input);

                return {
                    path,
                    owner: this.store.findDocumentId(path),
                    cursors: spans
                        .filter(isCursorSpan)
                        .slice(0, MAX_SPANS)
                        .map(orderedSpan)
                };
            }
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

    public setHeartbeatInterval(interval: number): void {
        if (interval === this.heartbeatMs) {
            return;
        }

        this.heartbeatMs = interval;
        if (
            this.lastCursorMessage !== "[]" &&
            this.webSocketManager.isWebSocketConnected
        ) {
            this.stopHeartbeat();
            this.startHeartbeat();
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
        if (this.heartbeatMs === undefined) {
            return;
        }

        this.cancelHeartbeat ??= this.clock.every(
            this.heartbeatMs,
            () => {
                this.publishLocalCursors(true);
            },
            true
        );
    }

    private publishLocalCursors(force: boolean): void {
        const documentsWithCursors: DocumentWithCursors[] = [];
        let spansLeft = MAX_SPANS;
        let bytesLeft =
            MAX_MESSAGE_BYTES -
            encoder.encode(
                JSON.stringify({
                    type: "cursorPositions",
                    documentsWithCursors
                })
            ).length;

        for (const local of this.localCursors) {
            if (documentsWithCursors.length === MAX_DOCUMENTS || !spansLeft) {
                break;
            }

            const { path, cursors } = local;
            const id = this.store.findDocumentId(path);

            // Bind a newly created, untracked file once. Its selection
            // must never be reused for a later occupant of the same path.
            local.owner ??= id;
            if (
                id === undefined ||
                id !== local.owner ||
                this.isBlocked(id, path)
            ) {
                continue;
            }

            const doc = this.store.state.docs[id];
            const base = doc?.baseContent;

            if (!base || !cursors.length) {
                continue;
            }

            const selection = {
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
        const visible: RemoteClientCursors[] = [];

        for (const client of this.latestRemoteCursors) {
            const documentsWithCursors: RemoteClientCursors["documentsWithCursors"] =
                [];

            for (const document of client.documentsWithCursors) {
                const { documentId, vaultUpdateId } = document;
                const doc = this.store.state.docs[documentId];
                const relativePath = doc?.path;

                if (
                    relativePath === undefined ||
                    doc?.observedHash === undefined ||
                    this.store.findDocumentId(relativePath) !== documentId ||
                    this.isBlocked(documentId, relativePath)
                ) {
                    continue;
                }

                const version = doc.baseContent?.version ?? 0;
                if (vaultUpdateId !== null && version < vaultUpdateId) {
                    continue;
                }

                const isOutdated =
                    vaultUpdateId === null ||
                    !this.isCleanAtVersion(documentId, vaultUpdateId);
                documentsWithCursors.push({
                    ...document,
                    relativePath,
                    isOutdated
                });
            }

            if (documentsWithCursors.length) {
                const { userName, deviceId } = client;

                visible.push({ userName, deviceId, documentsWithCursors });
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

function orderedSpan({ start, end }: CursorSpan): CursorSpan {
    return { start: Math.min(start, end), end: Math.max(start, end) };
}
