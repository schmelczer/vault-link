import * as http from "node:http";
import * as https from "node:https";
import type { HttpTransport } from "sync-client";

// Use the socket write callback as the ownership boundary for the reusable
// upload buffer. File responses go directly to the synchronous disk sink.
export const nodeTransport: HttpTransport = async (
    url,
    { body, headers, signal, consume }
) => {
    const request = url.startsWith("https:") ? https.request : http.request;
    const length = body instanceof Uint8Array ? body.length : body?.size;

    return new Promise((resolve, reject) => {
        const req = request(
            url,
            {
                method: body === undefined ? "GET" : "PUT",
                signal,
                headers: {
                    ...headers,
                    ...(length !== undefined && { "Content-Length": length })
                }
            },
            (res) => {
                const status = res.statusCode ?? 0;
                const ok = status >= 200 && status < 300;
                const chunks: Buffer[] = [];
                let buffered = 0;

                res.on("error", reject);

                res.on("data", (chunk: Buffer) => {
                    try {
                        if (ok && consume) {
                            consume(chunk);
                        } else if (ok || buffered < 65536) {
                            chunks.push(chunk);
                            buffered += chunk.length;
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

        if (body && "pump" in body) {
            void body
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
            req.end(body);
        }
    });
};
