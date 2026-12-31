import type { RelativePath } from "../domain";
import { EventListeners } from "../utils/data-structures/event-listeners";

export interface TransferProgress {
    readonly direction: "upload" | "download";
    readonly path: RelativePath;
    readonly transferredBytes: number;
    readonly totalBytes: number;
    readonly bytesPerSecond: number;
    // Other content transfers planned in this direction, excluding this file.
    readonly remainingFiles: number;
}

export type ReportProgress = (transferredBytes: number) => void;

// The sync engine moves one file at a time. Keep progress out of the
// checkpoint and publish bounded updates even for very small network chunks.
export class TransferTracker {
    public readonly changed = new EventListeners<
        [TransferProgress | undefined]
    >();
    private current: TransferProgress | undefined;
    private remaining = 0;

    public constructor(
        private readonly now: () => number = () => performance.now()
    ) {}

    public get progress(): TransferProgress | undefined {
        return this.current;
    }

    public plan(count: number): void {
        this.remaining = count;
    }

    public async track<T>(
        direction: TransferProgress["direction"],
        path: RelativePath,
        totalBytes: number,
        run: (report: ReportProgress) => Promise<T>
    ): Promise<T> {
        const remainingFiles = Math.max(0, this.remaining - 1);
        this.remaining = remainingFiles;

        let lastSample = this.now();
        let lastBytes = 0;
        let active = true;

        const publish = (
            transferredBytes: number,
            bytesPerSecond: number
        ): void => {
            this.current = Object.freeze({
                direction,
                path,
                transferredBytes,
                totalBytes,
                bytesPerSecond,
                remainingFiles
            });
            this.changed.trigger(this.current);
        };

        const report = (bytes: number): void => {
            if (
                !active ||
                !Number.isFinite(bytes) ||
                bytes <= lastBytes ||
                lastBytes === totalBytes
            ) {
                return;
            }

            const now = this.now();
            const elapsed = now - lastSample;
            const transferred = Math.min(bytes, totalBytes);

            if (elapsed < 125 && transferred !== totalBytes) {
                return;
            }

            const rate =
                elapsed > 0
                    ? Math.round(((transferred - lastBytes) * 1000) / elapsed)
                    : 0;
            lastBytes = transferred;
            lastSample = now;
            publish(transferred, rate);
        };

        publish(0, 0);

        try {
            const result = await run(report);
            report(totalBytes);
            return result;
        } finally {
            active = false;
            this.current = undefined;
            this.changed.trigger(undefined);
        }
    }
}
