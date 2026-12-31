import { checkPrepared } from "./checkpoint.ts";
import { Progress } from "./progress.ts";
import { ObservedTags } from "./reads.ts";
import { recordAttempt } from "./history.ts";
import {
    errorOf,
    eventId,
    type Attempt,
    type Delivery,
    type Ledger,
    type Fault,
    type Step,
    type Scenario,
    type Observation
} from "./types.ts";
import type { Sandbox } from "./server.ts";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { Actor, bounded } from "./actor.ts";
import { recordPutReply } from "./oracle.ts";
import { BoundarySchedule, isAsyncBoundary } from "./schedule.ts";
import type { Replicas } from "./replicas.ts";

type Rule = { name: string; fired?: boolean; effect: Fault } & (
    | { target: "server"; pattern: string; finished?: boolean }
    | {
          target: "client";
          ready: PromiseWithResolvers<void>;
          actor: Actor;
          released?: boolean;
          upload?: Attempt;
      }
);

interface WorkerOptions {
    replicas: Replicas;
    trace: Scenario;
    server: Sandbox;
    record: (event: Observation) => void;
    workerEntry: URL | undefined;
    currentLedger: () => Ledger;
    audit: (name: string) => Promise<void>;
}

export function createWorkers({
    replicas,
    trace,
    server,
    record,
    workerEntry,
    audit,
    currentLedger
}: WorkerOptions) {
    const { client, model, storePath, running, syncTimeout, checkpoint, cli } =
        replicas;
    let backgroundError: unknown;

    const rules = new Map<string, Rule>();
    const progress = new Progress();
    const tags = new ObservedTags();
    const devices = new Map<string, string>();
    const selections = new Map<string, Set<string>>();

    let schedule: BoundarySchedule | undefined;
    const deliveries = new Map<string, PromiseWithResolvers<void>>();
    let scheduleTags = new Map<string, number>();

    function checkFinished() {
        assert(!schedule, "undrained schedule");

        for (const [tag, r] of rules) {
            assert(r.fired, "fault never fired: " + tag);
        }
    }

    function onHit(tag: string, label: string) {
        const index = scheduleTags.get(tag);

        if (index !== undefined) {
            schedule!.arrive(index, label);
        }
    }

    function checkBackground() {
        if (backgroundError) {
            throw backgroundError;
        }
    }

    function observeUpload(name: string, ledger: Ledger, sent: Attempt) {
        const { path, hash, deviceId } = sent.request;
        const session = devices.get(name);

        if (session) {
            assert.equal(
                deviceId,
                session,
                "wrong session device for upload by " + name
            );
        }

        record({ actor: name, sent });

        const retry = ledger.attempts?.get(sent.request.requestId)?.[0];

        // A retry after a later edit cannot retroactively justify
        // the rename or deletion in the original request.
        recordAttempt(ledger, {
            ...sent,
            actor: name,
            authoredThrough: retry?.authoredThrough ?? model.authoredThrough
        });

        tags.check(name, sent.request);

        if (retry) {
            record({
                transition: "request-retried",
                actor: name
            });
        }

        if (hash !== undefined) {
            assert(path, "content upload without path");
            model.checkUpload(
                path,
                hash,
                name,
                sent.request.parentVersionId === null
                    ? sent.documentId
                    : undefined
            );

            if (model.permitsMerge(path)) {
                record({
                    transition: "upload-during-merge",
                    actor: name
                });
            }
        } else if (path !== null) {
            model.checkRename(path, name);
        }
    }

    function observeDelivery(name: string, ledger: Ledger, msg: Delivery) {
        (ledger.reads ??= []).push({ ...msg, actor: name });

        if ("seenHead" in msg) {
            if (msg.manifest !== undefined) {
                tags.received(name, msg.tag);
            }

            if (msg.reset) {
                model.replica(name).downloads.clear();
                progress.restart(name);
            }
        } else {
            const { id, path, version, hash } = msg.download;
            progress.downloaded(name, id, version, path);

            if (path) {
                model.replica(name).received(path, hash);
            }
        }

        record({ actor: name, ...msg });
    }

    function worker(name: string) {
        const c = client(name);
        if (c.actor) {
            return c.actor;
        }

        c.actor = new Actor(
            (msg) => {
                try {
                    const ledger = currentLedger();

                    if ("audit" in msg) {
                        const origin = c.actor!;
                        void audit(name)
                            .then(() => {
                                record({
                                    transition:
                                        "audited/" +
                                        msg.boundary
                                            .split(" ")
                                            .slice(0, 2)
                                            .join(" "),
                                    actor: name
                                });
                            })
                            .catch((error) => {
                                backgroundError ??= error;
                            })
                            .finally(async () => {
                                if (origin === c.actor) {
                                    await origin
                                        .call("verified", msg.audit)
                                        .catch(() => undefined);
                                }
                            });
                        return;
                    }

                    if ("mutation" in msg) {
                        record({
                            actor: name,
                            transition: msg.mutation
                                ? "defect-executed"
                                : "defect-reached"
                        });
                        return;
                    }

                    if ("violation" in msg) {
                        throw Error(name + ": " + msg.violation);
                    }

                    if ("sessionDevice" in msg) {
                        devices.set(name, msg.sessionDevice);
                        return;
                    }

                    if ("deliveredTag" in msg) {
                        tags.received(name, msg.deliveredTag);
                        return;
                    }

                    if ("seenHead" in msg || "download" in msg) {
                        observeDelivery(name, ledger, msg);
                        return;
                    }

                    if ("delay" in msg) {
                        record({ actor: name, ...msg });
                        return;
                    }

                    if ("delivered" in msg) {
                        const completion = deliveries.get(msg.delivered);
                        assert(completion, "unexpected HTTP completion");

                        completion.resolve();
                        return;
                    }

                    if ("statusRead" in msg) {
                        record({ actor: name, ...msg });
                        (ledger.statusReads ??= []).push(msg.statusRead);
                        return;
                    }

                    if ("sent" in msg) {
                        observeUpload(name, ledger, msg.sent);
                        return;
                    }

                    if ("hit" in msg) {
                        const r = rules.get(msg.hit);

                        assert(
                            r?.target === "client" &&
                                r.name === name &&
                                !r.fired
                        );

                        r.fired = true;
                        if (msg.upload) {
                            r.upload = msg.upload;
                        }

                        r.ready.resolve();
                        record({ actor: name, ...msg });

                        onHit(msg.hit, msg.observed ?? msg.label);
                    } else {
                        recordPutReply(ledger, msg);
                        const id = msg.request.requestId;

                        if ("ack" in msg) {
                            progress.accepted(msg.documentId, eventId(msg));
                            record({
                                actor: name,
                                accepted: id,
                                version: eventId(msg)
                            });
                        } else {
                            if (msg.conflictHead !== undefined) {
                                progress.conflict(
                                    name,
                                    msg.documentId,
                                    msg.request
                                );
                            }

                            record({
                                actor: name,
                                rejected: id,
                                status: msg.status,
                                ...(msg.conflictHead !== undefined && {
                                    conflictHead: msg.conflictHead
                                })
                            });
                        }
                    }
                } catch (e) {
                    backgroundError ??= e;
                }
            },
            workerEntry,
            JSON.stringify([trace.idSeed ?? 0, name, c.incarnation++]),
            syncTimeout
        );

        return c.actor;
    }

    async function start(name: string) {
        const c = client(name);
        assert(!c.started, "already started: " + name);

        await mkdir(c.root, { recursive: true });
        await mkdir(c.metadata, { recursive: true });

        const replica = model.replica(name);
        replica.started = true;
        model.offer(name);

        await worker(name).call(
            "start",
            c.root,
            storePath(name),
            server.base,
            server.token,
            trace.latency,
            cli.has(name) ? replica.settings : undefined,
            trace.chunkBytes,
            trace.audit
        );

        c.started = true;

        if (c.nativeWatch) {
            await c.actor!.call("watch", true);
        }
    }

    async function kill(name: string, graceful: boolean) {
        const c = client(name);
        const a = running(name);

        if (graceful) {
            await a.call("close");
        }

        await a.kill();
        devices.delete(name);
        selections.delete(name);
        model.replica(name).downloads.clear();
        delete c.actor;
        c.frozen = false;
        c.started = false;
        model.replica(name).started = false;
        model.replica(name).online = true;
    }

    async function scheduleStep(
        command: Extract<Step, ["schedule" | "drain", ...unknown[]]>,
        source: number
    ) {
        const [op, a, b] = command;

        switch (op) {
            case "schedule": {
                assert(!schedule, "drain the previous schedule first");

                const points = b;
                const groups = new Map<string, [string, string][]>();
                const tagAt = (index: number) =>
                    "~schedule-" + source + "-" + index;
                scheduleTags = new Map(
                    points.map((_, index) => [tagAt(index), index])
                );

                schedule = new BoundarySchedule(
                    points,
                    a,
                    async (index, label) => {
                        const point = points[index];
                        assert(point, "unknown schedule point");
                        const tag = tagAt(index);

                        record({
                            scheduleStep: source,
                            granted: index,
                            point,
                            label
                        });

                        await applyFault(["release", tag]);
                        await deliveries.get(tag)?.promise;
                    }
                );

                for (const [i, [name, pattern]] of points.entries()) {
                    const tag = tagAt(i);
                    assert(!rules.has(tag), "duplicate schedule tag");

                    if (pattern.startsWith("deliver http ")) {
                        deliveries.set(tag, Promise.withResolvers<void>());
                    }

                    const group = groups.get(name) ?? [];
                    group.push([tag, pattern]);
                    groups.set(name, group);

                    rules.set(tag, {
                        target: "client",
                        name,
                        actor: worker(name),
                        ready: Promise.withResolvers<void>(),
                        effect: isAsyncBoundary(pattern) ? "defer" : "hold"
                    });
                }

                await Promise.all(
                    [...groups].map(([name, gates]) =>
                        worker(name).call("gates", gates)
                    )
                );
                break;
            }

            case "drain":
                assert(schedule, "no active schedule");

                try {
                    await bounded(schedule.done, "schedule");
                } catch (error) {
                    throw Error(
                        errorOf(error).message + " " + schedule.describe()
                    );
                }

                schedule = undefined;
                scheduleTags.clear();
                deliveries.clear();
                break;
        }
    }

    async function applyFault(command: Step) {
        const [op, a, b, c, d, n] = command;

        switch (op) {
            case "arm": {
                assert(!rules.has(b), "fault tag must be unique");

                if (a === "server") {
                    assert(
                        ![...rules.values()].some(
                            (r) => r.target === "server" && !r.finished
                        ),
                        "one outstanding server fault"
                    );

                    rules.set(b, {
                        target: "server",
                        name: a,
                        effect: d,
                        pattern: c
                    });

                    return server.arm(c, d, n ?? 1);
                }

                rules.set(b, {
                    name: a,
                    target: "client",
                    ready: Promise.withResolvers<void>(),
                    effect: d,
                    actor: worker(a)
                });

                return worker(a).call("arm", b, c, d, n ?? 1);
            }

            case "prepared": {
                const gate = rules.get(a);

                assert(
                    gate?.target === "client" && gate.fired && gate.upload,
                    "expected a gated PUT"
                );

                const stored = await checkpoint(gate.name);

                checkPrepared(stored, gate.upload);
                record({
                    prepared: a,
                    requestId: gate.upload.request.requestId
                });
                break;
            }

            case "hit": {
                assert(rules.has(a), "unknown fault " + a);

                const rule = rules.get(a)!;

                if (rule.target === "server") {
                    await server.hit();
                    rule.fired = true;
                    rule.finished = rule.effect !== "hold";
                    record({ actor: "server", hit: a, label: rule.pattern });

                    return;
                }

                return bounded(rule.ready.promise, "fault not observed: " + a);
            }

            case "server-prepared": {
                const rule = rules.get(a);

                assert(
                    rule?.target === "client" && rule.upload,
                    "server-prepared needs a hit PUT gate"
                );

                const { requestId } = rule.upload.request;
                await server.prepared(requestId);
                record({ serverPrepared: a, requestId });
                break;
            }

            case "release": {
                const rule = rules.get(a);

                if (rule?.target === "server") {
                    assert(rule.fired && !rule.finished);

                    server.release();
                    rule.finished = true;

                    return;
                }

                assert(
                    rule?.fired &&
                        (rule.effect === "hold" || rule.effect === "defer") &&
                        !rule.released &&
                        client(rule.name).actor === rule.actor,
                    "gate not held"
                );

                rule.released = true;

                return rule.effect === "defer"
                    ? rule.actor.call("continue", a)
                    : rule.actor.release();
            }

            default:
                throw Error("unknown fault command " + op);
        }
    }

    return {
        rules,
        progress,
        devices,
        selections,
        checkBackground,
        worker,
        start,
        kill,
        scheduleStep,
        checkFinished,
        applyFault
    };
}
