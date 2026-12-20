import assert from "node:assert/strict";
import type { SchedulePoint } from "./types.ts";

export const isAsyncBoundary = (pattern: string) =>
    /^(?:(?:before|after) (?:fs|metadata|http)|deliver http|before timer|before watcher notify|before ws (?:send|receive)) /.test(
        pattern
    );

// A grant orders passage through a boundary. Including both ends of an operation
// lets a trace order its externally visible effect against a competing operation.
export class BoundarySchedule {
    private readonly ready = new Map<number, string>();
    private readonly completed = Promise.withResolvers<void>();
    private granted = 0;
    private pumping = false;
    private failed = false;

    readonly points: SchedulePoint[];
    private readonly mode: "record" | "replay";
    private readonly grant: (index: number, label: string) => Promise<void>;

    constructor(
        points: SchedulePoint[],
        mode: "record" | "replay",
        grant: BoundarySchedule["grant"]
    ) {
        this.points = points;
        this.mode = mode;
        this.grant = grant;

        // A grant can fail before the scenario gets to its drain command.
        this.completed.promise.catch(() => {});
    }

    arrive(index: number, label: string) {
        assert(this.points[index] && !this.ready.has(index));

        this.ready.set(index, label);
        void this.pump();
    }

    private async pump() {
        if (this.pumping || this.failed) {
            return;
        }

        this.pumping = true;

        try {
            while (this.granted < this.points.length) {
                const index =
                    this.mode === "replay"
                        ? this.granted
                        : this.ready.keys().next().value;

                if (index === undefined || !this.ready.has(index)) {
                    return;
                }

                const label = this.ready.get(index)!;
                this.ready.delete(index);

                const point = this.points[index];
                assert(point, "unknown schedule point");
                const observed = point[2];

                if (observed !== undefined) {
                    assert.equal(
                        label,
                        observed,
                        "scheduled operation diverged"
                    );
                }

                await this.grant(index, label);
                this.granted++;
            }

            this.completed.resolve();
        } catch (error) {
            this.failed = true;
            this.completed.reject(error);
        } finally {
            this.pumping = false;
        }
    }

    get done() {
        return this.completed.promise;
    }

    describe() {
        return JSON.stringify({
            granted: this.granted,
            total: this.points.length,
            next:
                this.mode === "replay" ? this.points[this.granted] : undefined,
            waiting: [...this.ready.values()]
        });
    }
}
