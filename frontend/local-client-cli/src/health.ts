import { createServer, get, type IncomingMessage } from "node:http";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { healthPort } from "./config";
import { HEALTH_CHECK_TIMEOUT_MS, HEALTH_HOST, HEALTH_PATH } from "./consts";

// A live response also verifies that the daemon's event loop is making progress.
export async function serveHealth(
    port: number,
    status: () => string
): Promise<() => Promise<void>> {
    const server = createServer((request, response) => {
        if (request.method !== "GET" || request.url !== HEALTH_PATH) {
            response.writeHead(404).end();
            return;
        }

        const message = status();

        response
            .writeHead(message === "healthy" ? 200 : 503, {
                "content-type": "text/plain",
                "cache-control": "no-store"
            })
            .end(message);
    });

    server.listen(port, HEALTH_HOST);
    await once(server, "listening");

    return async () => {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();

        await closed;
    };
}

export async function checkHealth(configPort?: number): Promise<void> {
    const port = healthPort(configPort);
    if (port === undefined) {
        throw Error(
            "Set health_port in the YAML config or VAULTLINK_HEALTH_PORT to enable the health probe"
        );
    }

    const result = await new Promise<IncomingMessage>((resolve, reject) => {
        get(
            {
                host: HEALTH_HOST,
                port,
                path: HEALTH_PATH,
                signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS)
            },
            resolve
        ).on("error", reject);
    });
    const message = await text(result);

    if (result.statusCode !== 200 || message !== "healthy") {
        throw Error(`Unhealthy: ${message}`);
    }

    console.log(message);
}
