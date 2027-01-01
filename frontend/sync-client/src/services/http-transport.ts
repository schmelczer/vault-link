import type { ReportProgress } from "../sync-operations/transfer-progress";
import type { UploadSource } from "../file-operations/streams";
import type { HashedSnapshot } from "../utils/content-utils";

export type HttpReply = Pick<
    Response,
    "status" | "ok" | "json" | "text" | "arrayBuffer"
>;

export interface DocumentBody {
    metadata: string;
    file: UploadSource | HashedSnapshot | undefined;
}

export type HttpTransport = (
    url: string,
    options: {
        method: "GET" | "POST" | "PUT";
        headers: Record<string, string>;
        signal: AbortSignal;
        body: DocumentBody | undefined;
        consume: ((chunk: Uint8Array) => void) | undefined;
        // Cumulative file bytes only, without multipart headers or framing.
        onProgress?: ReportProgress;
    }
) => Promise<HttpReply>;

export function fetchTransport(
    customFetch?: typeof globalThis.fetch
): HttpTransport {
    const fetch = customFetch ?? globalThis.fetch.bind(globalThis);

    // WebKit can drop the file bytes from a delayed PUT if the form is collected.
    const pendingUploads = new Set<FormData>();

    return async (
        url,
        { method, headers, signal, body, consume, onProgress }
    ) => {
        if (body) {
            const form = documentForm(body);

            // Fetch has no upload events. Preserve injected transports and
            // use the browser's native multipart uploader for sync files.
            if (
                !customFetch &&
                onProgress &&
                body.file?.content &&
                typeof XMLHttpRequest !== "undefined"
            ) {
                return browserUpload(
                    url,
                    headers,
                    signal,
                    form,
                    body.file.content.length,
                    onProgress
                );
            }

            pendingUploads.add(form);

            try {
                return await fetch(url, {
                    method: "PUT",
                    body: form,
                    signal,
                    headers
                });
            } finally {
                pendingUploads.delete(form);
            }
        }

        const response = await fetch(url, { method, signal, headers });

        let received = 0;
        const report = (chunk: Uint8Array): void => {
            received += chunk.byteLength;
            onProgress?.(received);
        };

        if (response.ok && onProgress && !consume && response.body) {
            const stream = response.body.pipeThrough(
                new TransformStream<Uint8Array, Uint8Array>({
                    transform(chunk, controller): void {
                        report(chunk);
                        controller.enqueue(chunk);
                    }
                })
            );

            return new Response(stream, {
                status: response.status,
                headers: response.headers
            });
        }

        if (response.ok && consume && response.body) {
            const reader = response.body.getReader();

            try {
                for (;;) {
                    const { value, done } = await reader.read();

                    if (done) {
                        break;
                    }

                    consume(value);
                    report(value);
                }
            } finally {
                await reader.cancel().catch(() => undefined);
            }
        }

        return response;
    };
}

async function browserUpload(
    url: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    form: FormData,
    size: number,
    report: ReportProgress
): Promise<HttpReply> {
    const request = new XMLHttpRequest();
    const abort = (): void => {
        request.abort();
    };

    try {
        return await new Promise<Response>((resolve, reject) => {
            signal.throwIfAborted();
            signal.addEventListener("abort", abort, { once: true });

            request.open("PUT", url);
            for (const [name, value] of Object.entries(headers)) {
                request.setRequestHeader(name, value);
            }

            request.upload.onprogress = (event): void => {
                if (event.lengthComputable) {
                    // Discount the entire multipart envelope up front.
                    report(Math.max(0, size - (event.total - event.loaded)));
                }
            };

            request.onerror = (): void => {
                reject(new Error("Upload failed"));
            };

            request.onabort = (): void => {
                reject(new DOMException("Upload cancelled", "AbortError"));
            };

            request.onload = (): void => {
                try {
                    const empty = [204, 205, 304].includes(request.status);
                    resolve(
                        new Response(empty ? null : request.responseText, {
                            status: request.status
                        })
                    );
                } catch (error) {
                    reject(
                        error instanceof Error
                            ? error
                            : new Error(String(error))
                    );
                }
            };

            request.send(form);
        });
    } finally {
        signal.removeEventListener("abort", abort);
    }
}

function documentForm({ metadata, file }: DocumentBody): FormData {
    const form = new FormData();
    form.set("metadata", metadata);

    if (file) {
        if ("pump" in file) {
            throw new Error(
                "Streamed files require a streaming HTTP transport"
            );
        }

        form.set("sha256", file.hash);
        form.set("file", new Blob([file.content]), "file");
    }

    return form;
}
