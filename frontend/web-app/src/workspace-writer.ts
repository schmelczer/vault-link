const name = "vaultlink-web-writer";

type Reason = "request" | "stop";

function focused(): boolean {
    return !document.hidden && document.hasFocus();
}

// A message only asks the current writer to finish. The Web Lock is the
// authority, including when a tab closes without sending a final message.
export function coordinateWriter({
    open,
    save,
    close,
    waiting,
    report,
    fatal
}: {
    open: () => Promise<void>;
    save: () => Promise<void>;
    close: () => Promise<void>;
    waiting: (text: string) => void;
    report: (error: unknown) => void;
    fatal: (error: unknown) => void;
}): () => void {
    const channel =
        typeof BroadcastChannel === "undefined"
            ? undefined
            : new BroadcastChannel(name);
    const events = new AbortController();
    let pending: AbortController | undefined = undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined = undefined;
    let handoff: PromiseWithResolvers<Reason> | undefined = undefined;

    async function canRelease(): Promise<boolean> {
        try {
            await save();
            return true;
        } catch (error) {
            if (!events.signal.aborted) {
                report(error);
                channel?.postMessage("blocked");
            }

            return false;
        }
    }

    async function hold(signal: AbortSignal): Promise<void> {
        if (signal.aborted) {
            return;
        }

        pending = undefined;
        clearTimeout(timeout);
        waiting("");

        if (!focused()) {
            return;
        }

        handoff = Promise.withResolvers<Reason>();
        await open();

        while (
            (await handoff.promise) === "request" &&
            !events.signal.aborted
        ) {
            handoff = Promise.withResolvers<Reason>();

            if (!focused() && (await canRelease())) {
                break;
            }
        }

        await close();
        handoff = undefined;
    }

    function update(): void {
        if (events.signal.aborted || handoff) {
            return;
        }

        if (!focused()) {
            pending?.abort();
            pending = undefined;
            clearTimeout(timeout);
            waiting("");
            return;
        }

        if (pending) {
            return;
        }

        pending = new AbortController();
        const { signal } = pending;

        // Recheck focus after release in case we regained it during shutdown.
        void navigator.locks
            .request(name, { signal }, async () => hold(signal))
            .then(update)
            .catch((error: unknown) => {
                if (!signal.aborted) {
                    fatal(error);
                }
            });

        channel?.postMessage("request");
        timeout = setTimeout(() => {
            if (!focused()) {
                update();
                return;
            }

            // Retry once if the request raced the previous tab's focus loss.
            channel?.postMessage("request");
            waiting(
                "Waiting for the other tab. Check it for unsaved changes before closing it."
            );
        }, 2000);
    }

    channel?.addEventListener("message", (event: MessageEvent<unknown>) => {
        if (event.data === "request") {
            handoff?.resolve("request");
        } else if (event.data === "blocked" && pending) {
            clearTimeout(timeout);
            waiting(
                "The other tab couldn’t save your changes. Return there to resolve them."
            );
        }
    });

    window.addEventListener("focus", update, events);
    window.addEventListener("blur", update, events);
    window.addEventListener("pageshow", update, events);
    document.addEventListener("visibilitychange", update, events);
    update();

    return () => {
        events.abort();
        pending?.abort();
        clearTimeout(timeout);
        channel?.close();
        handoff?.resolve("stop");
    };
}
