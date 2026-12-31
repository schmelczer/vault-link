import * as http from "node:http";
import * as https from "node:https";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type {
    DocumentBody,
    HttpTransport,
    UploadSource
} from "sync-client/host";

const MAX_ERROR_RESPONSE_BYTES = 64 * 1024;

type HttpReply = Awaited<ReturnType<HttpTransport>>;
type RequestOptions = Parameters<HttpTransport>[1];

interface MultipartUpload {
    contentType: string;
    size: number;
    pump: UploadSource["pump"];
}

// A large PUT can race a server closing its socket after a 413. Send the
// length first so the server can reject it before the source is opened.
export const nodeTransport: HttpTransport = async (url, options) => {
    const file = options.body?.file;
    const expectContinue =
        file !== undefined && "pump" in file && file.size > 1024 * 1024;

    return sendRequest(url, options, expectContinue);
};

// Use the socket write callback as the ownership boundary for the reusable
// upload buffer. File responses go directly to the synchronous disk sink.
async function sendRequest(
    url: string,
    options: RequestOptions,
    expectContinue: boolean
): Promise<HttpReply> {
    const { body, headers, signal, consume, onProgress } = options;
    const request = url.startsWith("https:") ? https.request : http.request;
    const upload = body && multipart(body, onProgress);

    let sending = Promise.resolve();
    const reply = new Promise<HttpReply>((resolve, reject) => {
        let started = false;
        let refusal: Error | undefined = undefined;
        let cancelWrite: ((error: Error) => void) | undefined = undefined;

        const req = request(
            url,
            {
                method: body === undefined ? "GET" : "PUT",
                signal,
                headers: {
                    ...headers,
                    ...(expectContinue && { Expect: "100-continue" }),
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

                // A server can refuse a PUT before reading the entire body.
                // Stop the source now, keeping the socket until the reply ends.
                if (upload && !ok && !req.writableFinished) {
                    refusal = Error(`Upload refused (HTTP ${status})`);
                    cancelWrite?.(refusal);
                }

                res.on("error", reject);

                res.on("data", (chunk: Buffer) => {
                    try {
                        if (ok && consume) {
                            consume(chunk);
                        } else if (ok || buffered < MAX_ERROR_RESPONSE_BYTES) {
                            const data = ok
                                ? chunk
                                : chunk.subarray(
                                      0,
                                      MAX_ERROR_RESPONSE_BYTES - buffered
                                  );
                            chunks.push(data);
                            buffered += data.length;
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
                    if (refusal) {
                        req.destroy();
                    }

                    if (!res.complete) {
                        reject(Error("Truncated response"));
                        return;
                    }

                    // Some intermediaries explicitly refuse Expect. Only
                    // retry if the original source has never been touched.
                    if (expectContinue && !started && status === 417) {
                        resolve(sendRequest(url, options, false));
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

        req.on("error", (error) => {
            cancelWrite?.(error);

            if (!refusal) {
                reject(error);
            }
        });

        if (!upload) {
            req.end();
            return;
        }

        const send = (): void => {
            started = true;
            sending = upload
                .pump(async (chunk) => {
                    if (refusal) {
                        throw refusal;
                    }

                    await new Promise<void>((done, fail) => {
                        cancelWrite = fail;
                        req.write(chunk, (error) => {
                            cancelWrite = undefined;
                            if (error) {
                                fail(error);
                            } else {
                                done();
                            }
                        });
                    });
                })
                .then(
                    () => {
                        req.end();
                    },
                    (error: unknown) => {
                        if (refusal) {
                            return;
                        }

                        reject(
                            error instanceof Error
                                ? error
                                : Error(String(error))
                        );
                        req.destroy();
                    }
                );
        };

        if (expectContinue) {
            waitForContinue(req, send);
        } else {
            send();
        }
    });

    try {
        return await reply;
    } finally {
        // Release the file descriptor before the next pass.
        await sending;
    }
}

function waitForContinue(req: http.ClientRequest, send: () => void): void {
    // Older servers may ignore the expectation. A late 100 must not start
    // a second pump after the fallback or a final response.
    const timeout = setTimeout(start, 1000);

    function cancel(): void {
        clearTimeout(timeout);
        req.off("continue", start);
        req.off("response", cancel);
        req.off("error", cancel);
        req.off("close", cancel);
    }

    function start(): void {
        cancel();
        send();
    }

    req.once("continue", start);
    req.once("response", cancel);
    req.once("error", cancel);
    req.once("close", cancel);
    req.flushHeaders();
}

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

                        // A socket write can finish synchronously. Give an
                        // early refusal a chance to reach the response handler
                        // before the next write races the server closing.
                        await setImmediate();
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
