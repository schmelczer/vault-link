import { createHash } from "node:crypto";

export type Channel = "watcher" | "http-out" | "http-in" | "ws-out" | "ws-in";

// Separate streams keep traffic on one channel from changing another's timing.
export class Latency {
    private readonly seed: string;
    private readonly counts = new Map<Channel, number>();

    constructor(seed: string) {
        this.seed = seed;
    }

    next(channel: Channel) {
        const ordinal = (this.counts.get(channel) ?? 0) + 1;
        this.counts.set(channel, ordinal);

        const n = createHash("sha256")
            .update(JSON.stringify([this.seed, channel, ordinal]))
            .digest()
            .readUInt32BE();
        const ms =
            channel === "watcher"
                ? n % 3 === 0
                    ? 0
                    : 5 + (n % 116)
                : n % 16 === 0
                  ? 100 + (n % 151)
                  : 12 + (n % 54);

        return { channel, ordinal, ms };
    }
}

// Start transit immediately. Later frames can arrive early but a single
// WebSocket direction (or watcher subscription) delivers them in FIFO order.
export class OrderedDelivery {
    private tail = Promise.resolve();

    enqueue(transit: Promise<void>, deliver: () => void | Promise<void>) {
        this.tail = Promise.all([this.tail, transit]).then(deliver);
        return this.tail;
    }

    get drained() {
        return this.tail;
    }
}
