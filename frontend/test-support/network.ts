import assert from "node:assert/strict";
import { Checkpoint } from "./checkpoint";

export type RequestKind = "create" | "content" | "manifest";
export interface RequestRecord {
    kind: RequestKind;
    method: string;
    url: string;
    body: Record<string, unknown>;
    status?: number;
    responseType?: string;
}

export interface RequestCheckpoint {
    kind: RequestKind | "read-content" | "events";
    point: "before" | "after";
    responseType?: string;
}

interface InjectedFault {
    kind: RequestKind;
    point: "before" | "after";
    fired: boolean;
    remaining: number;
    interrupted?: RequestRecord;
    retried: boolean;
    reached: Promise<void>;
    resolve: () => void;
}

export function classifyRequest(
    input: RequestInfo | URL,
    init?: RequestInit
): RequestRecord | undefined {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (method !== "PUT") return undefined;
    // The engine passes JSON strings. Fail loudly if that contract changes.
    if (!/\/(documents\/[^/]+|file-manifest)\/?$/.test(url.pathname))
        return undefined;
    assert.equal(
        typeof init?.body,
        "string",
        "CAS request body must be observable JSON"
    );
    const body = JSON.parse(init!.body as string) as Record<string, unknown>;
    const kind = /\/file-manifest\/?$/.test(url.pathname)
        ? "manifest"
        : body.parentVersionId === null
          ? "create"
          : "content";
    assert.equal(
        typeof body.requestId,
        "string",
        "CAS request missing requestId"
    );
    return { kind, method, url: url.href, body };
}

export class NetworkFaults {
    private serverResetRevision = 0;
    private serverResetActive = false;
    private readonly serverResetFailures = new Set<string>();
    public beginServerReset(): void {
        assert(!this.serverResetActive, "Server reset already active");
        this.serverResetRevision++;
        this.serverResetActive = true;
    }
    public endServerReset(): void {
        this.serverResetActive = false;
    }
    public readonly requests: RequestRecord[] = [];
    public readonly schedule: { type: string; detail: unknown }[] = [];
    private readonly checkpoints: {
        spec: RequestCheckpoint;
        gate: Checkpoint<unknown>;
        firstRequest: number;
    }[] = [];
    public hold(spec: RequestCheckpoint): void {
        assert(
            spec.point === "after" || spec.responseType === undefined,
            "Response predicates require an after-response checkpoint"
        );
        this.checkpoints.at(-1)?.gate.assertConsumed();
        this.checkpoints.push({
            spec,
            gate: new Checkpoint(),
            firstRequest: this.requests.length
        });
        this.schedule.push({ type: "armed", detail: spec });
    }
    public waitForHeldRequest(): Promise<unknown> {
        const current = this.checkpoints.at(-1);
        assert(current, "No request checkpoint armed");
        return current.gate.wait();
    }
    public requestsSinceCheckpoint(): RequestRecord[] {
        const current = this.checkpoints.at(-1);
        assert(current, "No request checkpoint armed");
        return this.requests.slice(current.firstRequest);
    }
    public checkpointRequests(): RequestRecord[] {
        const current = this.checkpoints.at(-1);
        return current ? this.requests.slice(current.firstRequest) : [];
    }
    public assertKillable(): void {
        assert(
            !this.observation || this.observation.fired,
            "Killed runtime had an unreached observation checkpoint"
        );
        for (const { gate } of this.checkpoints)
            assert(gate.fired, "Killed runtime had an unreached checkpoint");
        for (const fault of this.faults)
            assert(
                fault.remaining === 0,
                "Killed runtime had unexercised network faults"
            );
    }
    public resumeRequest(): void {
        const current = this.checkpoints.at(-1);
        assert(current, "No request checkpoint armed");
        assert(
            current.gate.fired,
            "Cannot release a request checkpoint before it is reached"
        );
        current.gate.resume();
        this.schedule.push({ type: "released", detail: current.spec });
    }
    public releaseRequests(): void {
        for (const { gate } of this.checkpoints) gate.resume();
    }
    public assertCheckpointsConsumed(): void {
        for (const { gate } of this.checkpoints) gate.assertConsumed();
        assert(
            !this.observation ||
                (this.observation.fired && this.observation.released),
            "Observation checkpoint was not exercised and released"
        );
    }
    private async requestCheckpoint(
        kind: RequestCheckpoint["kind"] | undefined,
        point: RequestCheckpoint["point"],
        detail: unknown,
        signal?: AbortSignal | null,
        responseType?: string
    ): Promise<void> {
        const current = this.checkpoints.at(-1);
        if (
            !current ||
            current.gate.fired ||
            current.spec.kind !== kind ||
            current.spec.point !== point ||
            (current.spec.responseType !== undefined &&
                current.spec.responseType !== responseType)
        )
            return;
        this.schedule.push({
            type: "reached",
            detail: structuredClone({ spec: current.spec, request: detail })
        });
        await current.gate.enter(detail, signal);
    }
    private observation?: {
        released: boolean;
        fired: boolean;
        held: Promise<void>;
        release: () => void;
        reached: Promise<void>;
        reach: () => void;
    };
    public pauseObservation(): void {
        assert(
            !this.observation || this.observation.released,
            "Observation already paused"
        );
        let release!: () => void, reach!: () => void;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const reached = new Promise<void>((resolve) => {
            reach = resolve;
        });
        this.observation = {
            released: false,
            fired: false,
            held,
            release,
            reached,
            reach
        };
    }
    public async waitForObservation(): Promise<void> {
        assert(this.observation, "No observation checkpoint armed");
        await this.observation.reached;
    }
    public resumeObservation(): void {
        if (this.observation) {
            this.observation.released = true;
            this.observation.release();
        }
    }
    private async observationCheckpoint(
        signal?: AbortSignal | null
    ): Promise<void> {
        const gate = this.observation;
        if (!gate || gate.released) return;
        gate.fired = true;
        gate.reach();
        signal?.throwIfAborted();
        let abort = () => {};
        try {
            await Promise.race([
                gate.held,
                new Promise<never>((_, reject) => {
                    abort = () =>
                        reject(
                            signal?.reason ?? new Error("Observation aborted")
                        );
                    signal?.addEventListener("abort", abort, { once: true });
                })
            ]);
        } finally {
            signal?.removeEventListener("abort", abort);
        }
    }
    private armed?: InjectedFault;
    private readonly faults: InjectedFault[] = [];
    public isExpectedFailure(message: string): boolean {
        return (
            [...this.serverResetFailures].some((failure) =>
                message.includes(failure)
            ) ||
            this.faults.some(
                (fault) =>
                    fault.fired &&
                    message.includes(
                        `Injected ${fault.point}-commit ${fault.kind} network failure`
                    )
            )
        );
    }
    public arm(
        kind: RequestKind,
        point: "before" | "after" = "after",
        count = 1
    ): void {
        assert(
            Number.isInteger(count) && count > 0,
            "Invalid network failure count"
        );
        assert(
            !this.armed || (this.armed.remaining === 0 && this.armed.retried),
            "Previous network fault was not exercised and retried"
        );
        let resolve!: () => void;
        const reached = new Promise<void>((r) => {
            resolve = r;
        });
        this.armed = {
            kind,
            point,
            fired: false,
            remaining: count,
            retried: false,
            reached,
            resolve
        };
        this.faults.push(this.armed);
    }
    public async wait(): Promise<void> {
        assert(this.armed, "No network fault armed");
        await this.armed.reached;
    }
    public assertConsumed(): void {
        this.assertCheckpointsConsumed();
        for (const fault of this.faults) {
            assert(fault.fired, "Armed network fault never fired");
            assert(
                fault.remaining === 0,
                "Armed network faults were not all exercised"
            );
            assert(
                fault.retried,
                "Interrupted CAS request was never recovered"
            );
        }
    }
    public wrap(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
        return async (input, init) => {
            const resetRevision = this.serverResetRevision;
            const beganDuringReset = this.serverResetActive;
            try {
                const url = new URL(
                    input instanceof Request ? input.url : String(input)
                );
                const observing =
                    (
                        init?.method ??
                        (input instanceof Request ? input.method : "GET")
                    ).toUpperCase() === "GET" &&
                    !url.pathname.endsWith("/config");
                const signal =
                    init?.signal ??
                    (input instanceof Request ? input.signal : undefined);
                if (observing) await this.observationCheckpoint(signal);
                const record = classifyRequest(input, init);
                const kind =
                    record?.kind ??
                    (observing && /\/documents\/.*\/content$/.test(url.pathname)
                        ? "read-content"
                        : observing && url.pathname.endsWith("/events-since")
                          ? "events"
                          : undefined);
                if (record) {
                    const previous = this.requests.find(
                        (r) => r.body.requestId === record.body.requestId
                    );
                    if (previous) {
                        assert.equal(
                            record.url,
                            previous.url,
                            "Retry changed target"
                        );
                        assert.deepEqual(
                            record.body,
                            previous.body,
                            "Retry changed payload/request identity"
                        );
                    }
                    if (
                        this.armed?.interrupted &&
                        this.armed.remaining === 0 &&
                        !this.armed.retried &&
                        record.kind === this.armed.kind
                    ) {
                        this.armed.retried = true;
                        this.schedule.push({
                            type: `retry:${record.kind}`,
                            detail: structuredClone(record)
                        });
                    }
                    this.requests.push(record);
                }
                const fault = this.armed;
                const matches =
                    record &&
                    fault &&
                    fault.remaining > 0 &&
                    fault.kind === record.kind;
                const fail = () => {
                    fault!.interrupted = structuredClone(record!);
                    fault!.fired = true;
                    fault!.retried = false;
                    fault!.remaining--;
                    this.schedule.push({
                        type: `drop:${fault!.kind}:${fault!.point}`,
                        detail: structuredClone(record)
                    });
                    if (!fault!.remaining) fault!.resolve();
                    throw new TypeError(
                        `Injected ${fault!.point}-commit ${fault!.kind} network failure`
                    );
                };
                if (matches && fault.point === "before") fail();
                await this.requestCheckpoint(
                    kind,
                    "before",
                    record ?? { url: url.href },
                    signal
                );
                const response = await fetch(input, init);
                if (observing) await this.observationCheckpoint(signal);
                if (
                    response.ok &&
                    observing &&
                    (url.pathname.endsWith("/events-since") ||
                        url.pathname.endsWith("/vault-snapshot")) &&
                    this.armed?.point === "after" &&
                    this.armed.fired &&
                    this.armed.remaining === 0 &&
                    !this.armed.retried
                ) {
                    this.armed.retried = true;
                    this.schedule.push({
                        type: `recover:${this.armed.kind}`,
                        detail: { url: url.href }
                    });
                }
                if (record) {
                    record.status = response.status;
                    if (response.ok)
                        record.responseType = (
                            (await response.clone().json()) as { type?: string }
                        ).type;
                }
                await this.requestCheckpoint(
                    kind,
                    "after",
                    record ?? { url: url.href },
                    signal,
                    record?.responseType
                );
                // Only drop accepted replies, never confuse a rejected CAS with commit.
                if (
                    matches &&
                    fault.remaining > 0 &&
                    fault.point === "after" &&
                    response.ok &&
                    record?.responseType === "Accepted"
                ) {
                    await response.body?.cancel();
                    fail();
                }
                return response;
            } catch (error) {
                // Only network transport failures overlapping an explicitly
                // injected server reset are expected. Invariant/oracle failures
                // and errors outside that bounded window still fail the test.
                if (
                    (this.serverResetActive ||
                        beganDuringReset ||
                        resetRevision !== this.serverResetRevision) &&
                    error instanceof TypeError &&
                    /^(fetch failed|terminated)$/.test(error.message)
                ) {
                    const label = `Injected server-reset network failure ${this.serverResetRevision}`;
                    this.serverResetFailures.add(label);
                    this.schedule.push({
                        type: "server-reset-network-failure",
                        detail: label
                    });
                    throw new TypeError(label, { cause: error });
                }
                throw error;
            }
        };
    }
}
