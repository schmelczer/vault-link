import * as http from "node:http";
import * as https from "node:https";
import { randomUUID } from "node:crypto";
import type { DocumentBody, HttpTransport, UploadSource } from "sync-client";
import { MAX_ERROR_RESPONSE_BYTES } from "./consts";

interface MultipartUpload {
    contentType: string;
    size: number;
    pump: UploadSource["pump"];
}

// Use the socket write callback as the ownership boundary for the reusable
// upload buffer. File responses go directly to the synchronous disk sink.
export const nodeTransport: HttpTransport = async (
    url,
    { body, headers, signal, consume, onProgress }
) => {
    const request = url.startsWith("https:") ? https.request : http.request;
    const upload = body && multipart(body, onProgress);

    return new Promise((resolve, reject) => {
        const req = request(
            url,
            {
                method: body === undefined ? "GET" : "PUT",
                signal,
                headers: {
                    ...headers,
                    ...(upload && {
                        "Content-Type": upload.contentType,
                        "Content-Length": upload.size
                    })
                }
            },
            (res) => {
                const status = res.statusCode ?? 0;
                const ok = status >= 200 && status < 300;
                const chunks: Buffer[] = [];
                let buffered = 0;
                let received = 0;

                res.on("error", reject);

                res.on("data", (chunk: Buffer) => {
                    try {
                        if (ok && consume) {
                            consume(chunk);
                        } else if (ok || buffered < MAX_ERROR_RESPONSE_BYTES) {
                            chunks.push(chunk);
                            buffered += chunk.length;
                        }

                        if (ok && !body && onProgress) {
                            received += chunk.length;
                            onProgress(received);
                        }
                    } catch (error) {
                        reject(
                            error instanceof Error
                                ? error
                                : Error(String(error))
                        );
                        res.destroy();
                    }
                });

                res.on("end", () => {
                    if (!res.complete) {
                        reject(Error("Truncated response"));
                        return;
                    }

                    const data = Buffer.concat(chunks);

                    resolve({
                        status,
                        ok,
                        text: async () => data.toString("utf8"),
                        json: async () =>
                            JSON.parse(data.toString("utf8")) as unknown,
                        arrayBuffer: async () => new Uint8Array(data).buffer
                    });
                });
            }
        );

        req.on("error", reject);

        if (upload) {
            void upload
                .pump(
                    async (chunk) =>
                        new Promise<void>((done, fail) => {
                            req.write(chunk, (error) => {
                                if (error) {
                                    fail(error);
                                } else {
                                    done();
                                }
                            });
                        })
                )
                .then(
                    () => req.end(),
                    (error: unknown) => {
                        reject(
                            error instanceof Error
                                ? error
                                : Error(String(error))
                        );
                        req.destroy();
                    }
                );
        } else {
            req.end();
        }
    });
};

// Frame the file without buffering it. Only fixed field names appear in part headers.
function multipart(
    { metadata, file }: DocumentBody,
    onProgress?: (bytes: number) => void
): MultipartUpload {
    const boundary = "vaultlink-" + randomUUID();
    const field = (name: string): string =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"`;

    let start = `${field("metadata")}\r\n\r\n${metadata}`;

    if (file) {
        start += `\r\n${field("sha256")}\r\n\r\n${file.hash}`;
        start += `\r\n${field("file")}; filename="file"\r\nContent-Type: application/octet-stream\r\n\r\n`;
    }

    const prefix = Buffer.from(start);
    const suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
    const size = file ? ("pump" in file ? file.size : file.content.length) : 0;

    return {
        contentType: `multipart/form-data; boundary=${boundary}`,
        size: prefix.length + size + suffix.length,
        pump: async (write): Promise<void> => {
            await write(prefix);

            if (file) {
                if ("pump" in file) {
                    let sent = 0;

                    await file.pump(async (chunk) => {
                        await write(chunk);
                        sent += chunk.length;
                        onProgress?.(sent);
                    });
                } else {
                    await write(file.content);
                    onProgress?.(file.content.length);
                }
            }

            await write(suffix);
        }
    };
}
