import assert from "node:assert/strict";
import type { DocumentId } from "sync-client";
import type { HttpTransport } from "sync-client/host";
import type {
    NodeFileSystemOperations,
    SqlitePersistence
} from "sync-client/node";
import type { DocumentUpdateResponse } from "../sync-client/src/services/types/DocumentUpdateResponse.ts";
import type { PutDocument } from "../sync-client/src/services/types/PutDocument.ts";
import { digest } from "./oracle.ts";
import variant from "./variant.json" with { type: "json" };

// Wrap the instrumented transport so the oracle sees the actual request,
// including the changed bytes and their digest, before any delivery gates.
export function withNetworkFault(
    transport: HttpTransport,
    label = variant.label
): HttpTransport {
    if (!label) {
        return transport;
    }

    let bounced = false;

    return async (url, options) => {
        const { body } = options;

        if (!body) {
            if (
                label === "repeat-read" &&
                new URL(url).pathname.endsWith("/content")
            ) {
                executed();

                for (let i = 0; i < 8; i++) {
                    const reply = await transport(url, options);
                    await reply.arrayBuffer();
                }
            }

            return transport(url, options);
        }

        const metadata: PutDocument = JSON.parse(body.metadata);
        let { file } = body;

        if (
            label === "rename-bounce" &&
            !bounced &&
            metadata.path === "new.md" &&
            !file
        ) {
            bounced = true;
            const result = await transport(url, options);
            let reply = result;

            for (const path of ["old.md", "new.md"]) {
                const ack: DocumentUpdateResponse = await (
                    reply instanceof Response ? reply.clone() : reply
                ).json();
                assert.equal(ack.type, "Accepted");
                const next: PutDocument = {
                    ...metadata,
                    path,
                    parentVersionId: ack.document.version,
                    baseStateTag: ack.stateTag,
                    requestId: crypto.randomUUID()
                };

                executed();
                reply = await transport(url, {
                    ...options,
                    body: { metadata: JSON.stringify(next), file }
                });
            }

            return result;
        }

        if (label === "wrong-session") {
            metadata.deviceId = "previous-session";
        } else if (
            label === "wrong-parent" &&
            metadata.parentVersionId !== null
        ) {
            metadata.parentVersionId = null;
        } else if (
            label === "wrong-identity" &&
            metadata.parentVersionId !== null
        ) {
            url = url.slice(0, url.lastIndexOf("/") + 1) + crypto.randomUUID();
        } else if (label === "delete-as-rename" && metadata.path === null) {
            metadata.path = "resurrected.md";
        } else if (file?.content) {
            const content = changeBytes(label, file.content);

            if (!content) {
                return transport(url, options);
            }

            file = { content, hash: digest(content) as typeof file.hash };
        } else {
            return transport(url, options);
        }

        executed();

        return transport(url, {
            ...options,
            body: { metadata: JSON.stringify(metadata), file }
        });
    };
}

export function injectStorageFault(
    disk: NodeFileSystemOperations,
    state: SqlitePersistence
) {
    const { label } = variant;

    if (label === "partial-publication") {
        const write = disk.writeIfUnchanged.bind(disk);

        disk.writeIfUnchanged = async (path, expected, snapshot, ...rest) => {
            if (snapshot.content.length) {
                executed();
            }

            return write(
                path,
                expected,
                { content: snapshot.content.slice(1) },
                ...rest
            );
        };
    }

    if (
        ![
            "lost-checkpoint-row",
            "missing-receipt",
            "wrong-receipt-path"
        ].includes(label)
    ) {
        return;
    }

    const save = state.save.bind(state);

    state.save = async (data, ids) => {
        const { sync } = data;

        if (!sync) {
            return save(data, ids);
        }

        if (label === "lost-checkpoint-row") {
            const docs = { ...sync.docs };
            const [id] = Object.keys(docs) as DocumentId[];

            if (id) {
                Reflect.deleteProperty(docs, id);
                executed();
            }

            return save({ ...data, sync: { ...sync, docs } }, ids);
        }

        const inFlight = { ...sync.inFlight };

        for (const id of Object.keys(inFlight) as DocumentId[]) {
            const receipt = inFlight[id];

            if (
                receipt?.kind !== "upload" ||
                receipt.parentVersionId === null
            ) {
                continue;
            }

            if (label === "missing-receipt") {
                Reflect.deleteProperty(inFlight, id);
            } else {
                inFlight[id] = {
                    ...receipt,
                    path: "wrong.bin" as typeof receipt.path
                };
            }

            executed();
        }

        return save({ ...data, sync: { ...sync, inFlight } }, ids);
    };
}

function executed() {
    process.send?.({ mutation: true });
}

function changeBytes(label: string, content: Uint8Array<ArrayBuffer>) {
    if (label === "truncated-upload" && content.length) {
        return content.slice(1);
    }

    const text = new TextDecoder().decode(content);

    if (label === "unseen-merge" && text === "hello world") {
        return new TextEncoder().encode("say hello world");
    }

    if (label === "foreign-save" && text === "local") {
        return new TextEncoder().encode("elsewhere");
    }

    return undefined;
}
