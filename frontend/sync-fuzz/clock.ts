import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import type { SyncClock } from "sync-client/host";

type TimerGate = (label: string) => Promise<void> | void;

export class LogicalClock implements SyncClock {
    private now = 0;
    private sequence = 0;
    private timers = new Map<
        number,
        { due: number; repeat: number; run: () => void }
    >();
    private ticking = false;
    private readonly gate: TimerGate | undefined;

    constructor(gate?: TimerGate) {
        this.gate = gate;
    }

    private add(kind: string, ms: number, run: () => void, repeat = 0) {
        const id = ++this.sequence;
        let cancelled = false;

        const fire = () => {
            const pending = this.gate?.("before timer " + kind + " " + ms);

            if (pending) {
                void pending.then(() => {
                    if (!cancelled) {
                        run();
                    }
                });
            } else {
                run();
            }
        };

        this.timers.set(id, { due: this.now + ms, repeat, run: fire });

        return () => {
            cancelled = true;
            this.timers.delete(id);
        };
    }

    after(ms: number, run: () => void) {
        return this.add("once", Math.max(ms, 1), run);
    }

    every(ms: number, run: () => void) {
        return this.add("repeat", Math.max(ms, 1), run, Math.max(ms, 1));
    }

    timeoutSignal(ms: number) {
        const controller = new AbortController();

        this.add("deadline", ms, () =>
            controller.abort(
                new DOMException("Request timed out", "TimeoutError")
            )
        );

        return controller.signal;
    }

    async tick(ms: number) {
        assert(
            Number.isSafeInteger(ms) &&
                ms >= 0 &&
                Number.isSafeInteger(this.now + ms)
        );
        assert(!this.ticking, "overlapping ticks on one clock");

        this.ticking = true;
        const end = this.now + ms;

        try {
            for (;;) {
                const next = [...this.timers]
                    .filter(([, t]) => t.due <= end)
                    .sort(([i, a], [j, b]) => a.due - b.due || i - j)[0];

                if (!next) {
                    break;
                }

                const [id, timer] = next;
                this.now = timer.due;

                if (timer.repeat) {
                    timer.due += timer.repeat;
                } else {
                    this.timers.delete(id);
                }

                timer.run();

                // Allow promise continuations from each callback to arm/cancel timers.
                await setImmediate();
            }

            this.now = end;
        } finally {
            this.ticking = false;
        }
    }
}
