import { createHash } from "node:crypto";
import type { HttpTransport } from "sync-client";
import type { VaultSnapshot } from "../sync-client/src/services/types/VaultSnapshot.ts";
import type { Delivery } from "./types.ts";
import { digest } from "./oracle.ts";

type Reply = Awaited<ReturnType<HttpTransport>>;

// Keep snapshot indexes inside the worker. Sending an entire manifest over
// IPC at a synchronous gate can block the driver that is about to release it.
export class Downloads {
    private readonly versions = new Map<string, string>();
    private head: number | undefined;

    private readonly report: (event: Delivery) => void;

    constructor(report: (event: Delivery) => void) {
        this.report = report;
    }

    track(
        path: string,
        consume: Parameters<HttpTransport>[1]["consume"],
        chunkBytes?: number
    ) {
        const match = /^documents\/([^/]+)\/versions\/(\d+)\/content$/.exec(
            path
        );
        const stream = match && consume ? createHash("sha256") : undefined;
        const forward =
            stream && consume
                ? (chunk: Uint8Array) => {
                      if (!chunkBytes) {
                          consume(chunk);
                      } else {
                          for (let i = 0; i < chunk.length; i += chunkBytes) {
                              consume(chunk.subarray(i, i + chunkBytes));
                          }
                      }

                      stream.update(chunk);
                  }
                : consume;

        const complete = (hash: string) => {
            if (!match) {
                return;
            }

            const id = match[1]!;
            const version = Number(match[2]);
            const source = this.versions.get(id + "/" + version);
            this.report({
                download: { id, version, hash, ...(source && { path: source }) }
            });
        };

        // Record only bodies handed to the client after all reply gates,
        // including the final byte of a streamed download.
        const delivered = (reply: Reply): Reply => {
            if (!reply.ok || (!match && path !== "vault-snapshot")) {
                return reply;
            }

            if (stream) {
                complete(stream.digest("hex"));
                return reply;
            }

            return {
                status: reply.status,
                ok: reply.ok,
                text: () => reply.text(),
                json: async () => {
                    const value = (await reply.json()) as VaultSnapshot;

                    if (
                        path === "vault-snapshot" &&
                        Array.isArray(value?.documents)
                    ) {
                        this.observed(value);
                    }

                    return value;
                },
                arrayBuffer: async () => {
                    const bytes = await reply.arrayBuffer();

                    complete(digest(new Uint8Array(bytes)));
                    return bytes;
                }
            };
        };

        return { consume: forward, delivered };
    }

    private observed(snapshot: VaultSnapshot) {
        if (snapshot.historyReset) {
            this.versions.clear();
        }

        for (const doc of snapshot.documents) {
            this.versions.set(
                doc.documentId + "/" + doc.contentVersion,
                doc.path
            );
        }

        if (this.head !== snapshot.headEventId || snapshot.historyReset) {
            this.head = snapshot.headEventId;
            this.report({
                seenHead: this.head,
                reset: !!snapshot.historyReset
            });
        }
    }
}
