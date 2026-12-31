import { createHash } from "node:crypto";
import variant from "./variant.json" with { type: "json" };
import type { HttpTransport } from "sync-client/host";
import type { VaultDocument } from "../sync-client/src/services/types/VaultDocument.ts";
import type { VaultSnapshot } from "../sync-client/src/services/types/VaultSnapshot.ts";
import type { Delivery } from "./types.ts";
import { digest } from "./oracle.ts";

type Reply = Awaited<ReturnType<HttpTransport>>;

export function manifestDigest(documents: Iterable<VaultDocument>) {
    const rows = Array.from(documents, (doc) =>
        JSON.stringify([
            doc.documentId,
            doc.path,
            doc.version,
            doc.contentVersion,
            doc.contentSize,
            doc.contentHash,
            doc.userId,
            doc.deviceId,
            doc.updatedDate
        ])
    );

    return digest(Buffer.from(JSON.stringify(rows.sort())));
}

// Keep snapshot indexes inside the worker. Sending an entire manifest over
// IPC at a synchronous gate can block the driver that is about to release it.
export class Downloads {
    private readonly versions = new Map<string, string>();
    private head = 0;

    private readonly report: (event: Delivery) => void;

    constructor(report: (event: Delivery) => void) {
        this.report = report;
    }

    track(
        path: string,
        consume: Parameters<HttpTransport>[1]["consume"],
        chunkBytes?: number,
        base?: string,
        cached?: string
    ) {
        const floor = this.head;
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
            if (path === "vault-snapshot" && reply.status === 304) {
                const tag = cached ?? "";
                this.report({
                    seenHead: Number(tag.split(":")[0]),
                    reset: false,
                    tag,
                    floor,
                    ...(base && { base }),
                    ...(cached && { cached })
                });
            }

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
                        if (
                            variant.label === "inconsistent-snapshot" &&
                            value.documents[0]
                        ) {
                            process.send?.({ mutation: true });
                            value.documents[0].updatedDate =
                                "2000-01-01T00:00:00Z";
                        }

                        this.observed(value);
                        this.report({
                            seenHead: value.headEventId,
                            tag: value.stateTag,
                            reset: !!value.historyReset,
                            manifest: manifestDigest(value.documents),
                            floor,
                            ...(base && { base }),
                            ...(cached && { cached })
                        });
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

        this.head = snapshot.historyReset
            ? snapshot.headEventId
            : Math.max(this.head, snapshot.headEventId);
    }
}
