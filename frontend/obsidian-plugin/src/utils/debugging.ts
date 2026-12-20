import type { LogLine, SyncClient, Logger } from "sync-client";
import { LogLevel } from "sync-client";

const sleep = async (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

export function logToConsole(client: SyncClient): void {
    client.logger.onLogEmitted.add((logLine: LogLine) => {
        const formatted = `${logLine.timestamp.toISOString()} ${logLine.level} ${logLine.message}`;

        switch (logLine.level) {
            case LogLevel.ERROR:
                console.error(formatted);
                break;

            case LogLevel.WARNING:
                console.warn(formatted);
                break;

            case LogLevel.INFO:
                console.info(formatted);
                break;

            case LogLevel.DEBUG:
                console.debug(formatted);
                break;
        }
    });
}

export const slowFetchFactory =
    (jitterScaleInSeconds: number) =>
    async (
        input: string | URL | globalThis.Request,
        init?: RequestInit
    ): Promise<Response> => {
        if (jitterScaleInSeconds > 0) {
            await sleep(((Math.random() * jitterScaleInSeconds) / 2) * 1000);
        }

        const response = await fetch(input, init);

        if (jitterScaleInSeconds > 0) {
            await sleep(((Math.random() * jitterScaleInSeconds) / 2) * 1000);
        }

        return response;
    };

export function slowWebSocketFactory(
    jitterScaleInSeconds: number,
    logger: Logger
): typeof WebSocket {
    const delay = async (): Promise<void> => {
        if (jitterScaleInSeconds > 0) {
            await sleep(Math.random() * jitterScaleInSeconds * 1000);
        }
    };

    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    return class FlakyWebSocket extends WebSocket {
        private receiving: Promise<unknown> = Promise.resolve();
        private sending: Promise<unknown> = Promise.resolve();

        public set onopen(callback: ((event: Event) => void) | null) {
            super.onopen = async (event: Event): Promise<void> => {
                await delay();
                callback?.(event);
            };
        }

        public set onmessage(callback: ((event: MessageEvent) => void) | null) {
            super.onmessage = (event: MessageEvent): void => {
                this.receiving = this.receiving
                    .then(async () => {
                        await delay();
                        callback?.(event);
                    })
                    .catch(() => undefined);
            };
        }

        public set onclose(callback: ((event: CloseEvent) => void) | null) {
            super.onclose = async (event: CloseEvent): Promise<void> => {
                await delay();
                callback?.(event);
            };
        }

        public set onerror(callback: ((event: Event) => void) | null) {
            super.onerror = async (event: Event): Promise<void> => {
                await delay();
                callback?.(event);
            };
        }

        public send(
            data: string | ArrayBufferLike | Blob | ArrayBufferView
        ): void {
            this.sending = this.sending
                .then(async () => {
                    await delay();
                    super.send(data);
                })
                .catch((error: unknown) => {
                    logger.error(`Error sending WebSocket message: ${error}`);
                });
        }
    } as unknown as typeof WebSocket;
}
