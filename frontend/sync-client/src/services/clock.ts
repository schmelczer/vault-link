/** Timers used by the sync engine. A host can supply a logical clock for replay. */
export interface SyncClock {
    after: (ms: number, callback: () => void, unref?: boolean) => () => void;
    every: (ms: number, callback: () => void, unref?: boolean) => () => void;
    timeoutSignal: (ms: number) => AbortSignal;
}

function unrefTimer(timer: NodeJS.Timeout | number): void {
    if (typeof timer !== "number") {
        timer.unref();
    }
}

export const systemClock: SyncClock = {
    after(ms, callback, unref) {
        const timer = setTimeout(callback, ms);

        if (unref ?? false) {
            unrefTimer(timer);
        }

        return () => {
            clearTimeout(timer);
        };
    },

    every(ms, callback, unref) {
        const timer = setInterval(callback, ms);

        if (unref ?? false) {
            unrefTimer(timer);
        }

        return () => {
            clearInterval(timer);
        };
    },

    timeoutSignal: (ms) => AbortSignal.timeout(ms)
};
