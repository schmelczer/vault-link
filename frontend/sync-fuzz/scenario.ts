import { checkDispute } from "./contested.ts";
import { checkReference } from "./reference.ts";
import { validate } from "./validate.ts";
import { checkHistory } from "./history.ts";
import { lineage } from "./differential.ts";
import {
    errorOf,
    type Ledger,
    type Step,
    type Scenario,
    type Observation
} from "./types.ts";
import { checkObservation, locateEdit } from "./observations.ts";
import { flushDevice, recoverDevice } from "./client-media.ts";
import type { Sandbox } from "./server.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { inspect } from "./inspection.ts";
import { digest, bytes, safePath } from "./oracle.ts";
import { createReplicas } from "./replicas.ts";
import { settle as waitForConvergence } from "./settle.ts";
import { applyDiskStep } from "./disk-steps.ts";
import { createWorkers } from "./scenario-workers.ts";

// The expected tree is advanced only by successful user actions. Production
// output never becomes expected bytes. Explicit expect is for policy scenarios.
export async function replay(
    trace: Scenario,
    server: Sandbox,
    directory: string,
    record: (event: Observation) => void,
    workerEntry?: URL
) {
    validate(trace);

    const replicas = createReplicas(directory, trace);
    const {
        model,
        clients,
        retired,
        identities,
        protectedEdits,
        client,
        checkpoint,
        running
    } = replicas;
    const backups = new Map<string, Ledger>();
    const tasks = new Map<string, Promise<{ error?: Error }>>();

    let stepIndex = 0;
    let ledger: Ledger = { acks: new Map() };
    let lastHead: number | undefined;
    let diskQueue = Promise.resolve();

    // A driver save and its model update are one user action. Auditing
    // halfway through either would charge the new bytes to the previous save.
    function orderedDisk(action: () => Promise<void>) {
        const done = diskQueue.then(action);
        diskQueue = done.catch(() => {});

        return done;
    }

    const {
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
    } = createWorkers({
        replicas,
        trace,
        server,
        record,
        workerEntry,
        audit: (name) => orderedDisk(() => checkProtection(name, true)),
        currentLedger: () => ledger
    });

    async function checkProtection(
        target: string | undefined,
        audited = false
    ) {
        for (const [actor, edits] of protectedEdits) {
            for (const [
                path,
                { hash, explicit, since, destinations, sequence }
            ] of edits) {
                if ((!explicit || audited) && actor !== target) {
                    continue;
                }

                const location = await locateEdit(
                    client(actor).root,
                    path,
                    hash,
                    () => checkpoint(actor),
                    ledger,
                    server,
                    since,
                    destinations,
                    explicit
                        ? undefined
                        : (result) => model.preserves(path, hash, result),
                    sequence
                );

                record({ actor, protected: path, location });
            }
        }
    }

    async function settle(names = [...clients.keys()]) {
        lastHead = await waitForConvergence(
            replicas,
            server,
            ledger,
            names,
            stepIndex === trace.steps.length - 1,
            checkBackground
        );

        record({ settled: lastHead });
    }

    async function monitor() {
        assert.equal(
            model.authored.files.size,
            0,
            "monitor requires an emptied vault"
        );

        for (const [actor, replica] of clients) {
            if (!replica.started) {
                continue;
            }

            const { sync } = await checkpoint(actor);
            assert(
                sync &&
                    !Object.keys(sync.docs).length &&
                    !Object.keys(sync.remoteDocs).length &&
                    !Object.keys(sync.inFlight ?? {}).length,
                "retired generation still present on " + actor
            );
        }

        await checkHistory(server, ledger);
        record({ transition: "verified-empty-generation", actor: "driver" });
    }

    async function watch(
        actor: string,
        mode: "automatic" | "manual" | "native"
    ) {
        const target = client(actor);
        const native = mode === "native";

        if (target.started && (native || target.nativeWatch)) {
            await running(actor).call("watch", native);
        }

        target.nativeWatch = native;
        target.autoWatch = mode === "automatic";
    }

    async function step(command: Step): Promise<void> {
        const [op, a, b, c] = command;
        progress.action(command);

        switch (op) {
            case "freeze": {
                const c = client(a);

                assert(
                    !c.started && !c.frozen,
                    "freeze before starting the client"
                );

                await worker(a).call("freeze");
                c.frozen = true;
                break;
            }

            case "tick":
                return running(a).call("tick", b);

            case "schedule":
            case "drain":
                return scheduleStep(command, stepIndex);

            case "flush":
            case "powerloss": {
                if (a === "server") {
                    server.powerloss();

                    for (const rule of rules.values()) {
                        if (rule.target === "server" && rule.fired) {
                            rule.finished = true;
                        }
                    }
                    break;
                }

                const c = client(a);
                const image = join(directory, ".media", a);

                if (op === "flush") {
                    assert(!c.started, "flush requires a stopped client");

                    c.checkpointSettings = structuredClone(
                        model.replica(a).settings
                    );

                    await flushDevice(
                        c,
                        image,
                        trace.powerProfile ?? "discard"
                    );
                } else {
                    await kill(a, false);

                    const replica = model.replica(a);
                    replica.settings = { ...c.checkpointSettings };

                    await recoverDevice(
                        c,
                        image,
                        trace.powerProfile ?? "discard"
                    );
                }
                break;
            }

            case "write":
            case "atomic":
            case "edit":
            case "competing-move":
            case "move":
            case "remove":
            case "mkdir":
            case "rmdir":
            case "disk":
            case "protect":
                return orderedDisk(() =>
                    applyDiskStep(replicas, command, step)
                );

            case "discard-sibling":
                // This step delegates to "remove", which enters the queue.
                return applyDiskStep(replicas, command, step);

            case "checkpoint":
            case "status":
            case "presence":
                return checkObservation(
                    replicas,
                    ledger,
                    record,
                    { devices, selections },
                    command
                );

            case "expect":
                model.change(undefined, safePath(a), bytes(b));
                break;

            case "allow":
                model.allow(safePath(a), bytes(b), undefined, c);
                break;

            case "displaced":
                model.displace(a, b);
                break;

            case "revisions":
                assert(
                    lastHead !== undefined,
                    "revisions requires a prior settle"
                );

                (ledger.revisions ??= []).push({
                    path: a,
                    since: lastHead,
                    sequences: b.map((sequence) =>
                        sequence.map((value) => digest(bytes(value)))
                    )
                });
                break;

            case "retain":
                model.retain(safePath(a), bytes(b));
                break;

            case "begin":
                assert(!tasks.has(a), "duplicate task " + a);
                tasks.set(
                    a,
                    step(b).then(
                        () => ({}),
                        (error) => ({ error })
                    )
                );
                break;

            case "end": {
                assert(tasks.has(a), "unknown task " + a);

                const { error } = await tasks.get(a)!;
                tasks.delete(a);

                if (b !== undefined) {
                    assert(
                        error && error.message.includes(b),
                        "missing expected task error " + b
                    );
                } else if (error) {
                    throw error;
                }
                break;
            }

            case "idle":
                return running(a).call("idle");

            case "elapse":
                return sleep(a);

            case "disconnect":
                return running(a).call("disconnect");

            case "observe":
                return running(a).call("observe");

            case "report":
                record({ actor: a, ...(await running(a).call("diagnose")) });
                break;

            case "start":
                return start(a);

            case "kill":
                return kill(a, false);

            case "reload":
                await kill(a, true);
                return start(a);
            case "pause":
            case "resume":
                return step([
                    "settings",
                    a,
                    { isSyncEnabled: op === "resume" }
                ]);

            case "network":
                model.replica(a).online = b === "online";
                model.offer(a);
                await worker(a).call("network", b === "online");
                break;

            case "watch":
                return watch(a, b);

            case "watched":
                await running(a).call("watched", b);
                record({ transition: "native-discovery", actor: a });
                break;

            case "compat":
                await running(a).call("compat");
                record({ transition: "checked-upgrade", actor: a });
                break;

            case "notify":
                return c === undefined
                    ? running(a).call(op, b)
                    : running(a).call(op, b, c);

            case "settings": {
                // setSettings can finish the rescan before resolving.
                const replica = model.replica(a);
                const previous = replica.settings;
                replica.settings = { ...previous, ...b };
                model.offer(a);

                try {
                    await running(a).call(op, b);
                } catch (error) {
                    replica.settings = previous;
                    throw error;
                }
                break;
            }

            case "message":
                return running(a).call(op, b);

            case "cursor":
                selections.set(
                    a,
                    new Set(Object.keys(b).filter((path) => b[path]!.length))
                );
                return running(a).call(op, b);

            case "reset":
                return running(a).call(op);

            case "arm":
            case "prepared":
            case "hit":
            case "server-prepared":
            case "release":
                return applyFault(command);

            case "parallel": {
                const results = await Promise.allSettled(a.map(step));

                for (const r of results) {
                    if (r.status === "rejected") {
                        throw r.reason;
                    }
                }
                break;
            }

            case "server":
                if (a === "start") {
                    return server.start();
                }
                // Check the old branch before the restore discards its
                // history. Do not force an outstanding request to settle.
                if (
                    trace.steps
                        .slice(stepIndex + 1)
                        .find(
                            (cmd) => cmd[0] === "server" || cmd[0] === "restore"
                        )?.[0] === "restore"
                ) {
                    const fork = structuredClone(ledger);
                    const view = await inspect(server, fork);
                    fork.snapshot = view.snapshot;
                    model.recordWindow(fork, view.head);

                    for (const window of fork.revisions ?? []) {
                        window.through ??= view.head;
                    }

                    await checkHistory(server, fork, trace.audit);
                    record({
                        branch: view.snapshot.stateTag,
                        verifiedHead: view.head
                    });
                }

                server.kill();
                for (const r of rules.values()) {
                    if (r.target === "server" && r.fired) {
                        r.finished = true;
                    }
                }
                break;

            case "storage":
                return server.storage(a);

            case "backup":
                server.backup(a, false);
                backups.set(a, structuredClone(ledger));
                break;

            case "restore":
                assert(backups.has(a));
                server.backup(a, true);
                if (b === "branch") {
                    ledger = structuredClone(backups.get(a)!);
                    identities.clear();
                    retired.clear();
                }
                break;

            case "monitor":
                return monitor();

            case "events":
                assert.equal(
                    (await (await server.get("/vault-snapshot")).json())
                        .headEventId,
                    a,
                    "unexpected number of committed events"
                );
                break;

            case "settle":
                return settle(a);
            case "delta":
            case "quiet": {
                assert(lastHead !== undefined, "quiet requires a prior settle");

                const before = lastHead;
                await settle();

                assert.equal(
                    lastHead - before,
                    op === "quiet" ? 0 : a,
                    "unexpected number of new mutations"
                );

                break;
            }
        }
    }

    try {
        for (const [i, cmd] of trace.steps.entries()) {
            stepIndex = i;
            record({ step: i, cmd });

            try {
                const [op, name] = cmd;
                const gate =
                    typeof name === "string" ? rules.get(name) : undefined;
                const target =
                    gate?.target === "client" ? gate.name : undefined;

                if (op === "release" || op === "start") {
                    await checkProtection(op === "start" ? name : target);
                }

                // The driver may reject a request before the client sees a
                // mismatching reply. Report that first violation even on rejection.
                await step(cmd).finally(checkBackground);

                if (op === "hit" || op === "prepared") {
                    await checkProtection(target);
                } else if (op === "kill" || op === "protect" || op === "idle") {
                    await checkProtection(name);
                } else if (op === "powerloss") {
                    // A simulated cut may intentionally discard unflushed
                    // sectors. Only explicit protections span such a cut.
                    await checkProtection(undefined);
                }

                switch (cmd[0]) {
                    case "move":
                    case "competing-move":
                    case "write":
                    case "atomic":
                    case "edit":
                    case "remove":
                    case "rmdir":
                    case "mkdir": {
                        const replica = client(cmd[1]);
                        if (!replica.started || !replica.autoWatch) {
                            break;
                        }

                        if (cmd[0] === "move" || cmd[0] === "competing-move") {
                            await running(cmd[1]).call(
                                "notify",
                                cmd[3],
                                cmd[2]
                            );
                        } else {
                            await running(cmd[1]).call("notify", cmd[2]);
                        }
                        break;
                    }
                }

                checkBackground();
            } catch (e) {
                throw Error(
                    "step " +
                        i +
                        " " +
                        JSON.stringify(cmd) +
                        ": " +
                        errorOf(e).message,
                    { cause: e }
                );
            }
        }

        assert.equal(tasks.size, 0, "unjoined background action");
        checkFinished();

        const events = await checkHistory(server, ledger, trace.audit);
        if (trace.dispute) {
            checkDispute(trace.dispute, events, trace.first);
            record({
                transition: "verified-" + trace.dispute,
                actor: "driver"
            });
        }

        if (trace.reference) {
            checkReference(trace.reference, events, trace.referenceOrder);
            record({ transition: "verified-reference", actor: "driver" });
        }

        record({ lineage: lineage(events) });
        assert.deepEqual(
            await (await server.get("/vault-snapshot")).json(),
            ledger.snapshot,
            "vault changed during final history inspection"
        );

        checkBackground();

        return lastHead;
    } finally {
        await Promise.all(
            [...clients.values()]
                .filter((c) => c.actor)
                .map((c) => c.actor!.kill())
        );
    }
}
