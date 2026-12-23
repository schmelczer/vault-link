type Listener<Args extends unknown[]> = (...args: Args) => unknown;

export class EventListeners<Args extends unknown[]> {
    private readonly listeners = new Set<Listener<Args>>();

    public constructor(
        private readonly onError: (error: unknown) => void = (error) => {
            console.error("Event observer failed", error);
        }
    ) {}

    public get count(): number {
        return this.listeners.size;
    }

    public add(listener: Listener<Args>): () => void {
        this.listeners.add(listener);

        return () => {
            this.remove(listener);
        };
    }

    public remove(listener: Listener<Args>): boolean {
        return this.listeners.delete(listener);
    }

    public trigger(...args: Args): void {
        for (const listener of [...this.listeners]) {
            try {
                void Promise.resolve(listener(...args)).catch(
                    (error: unknown) => {
                        this.reportFailure(error);
                    }
                );
            } catch (error) {
                this.reportFailure(error);
            }
        }
    }

    public async triggerAsync(...args: Args): Promise<void> {
        const results = await Promise.allSettled(
            [...this.listeners].map(async (listener) => {
                await listener(...args);
            })
        );

        for (const result of results) {
            if (result.status === "rejected") {
                throw result.reason;
            }
        }
    }

    public clear(): void {
        this.listeners.clear();
    }

    private reportFailure(error: unknown): void {
        try {
            this.onError(error);
        } catch {
            // A diagnostic callback must not break background work either.
        }
    }
}
