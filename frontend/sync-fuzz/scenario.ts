import type { StoredClient } from "sync-client";
import {
    errorOf,
    eventId,
    type Ledger,
    type Fault,
    type Step,
    type Scenario,
    type Settings,
    type Observation
} from "./types.ts";
import { Expectations } from "./expectations.ts";
import { flushDevice, recoverDevice } from "./client-media.ts";
import { BoundarySchedule, isAsyncBoundary } from "./schedule.ts";
import type { Sandbox } from "./server.ts";

import assert from "node:assert/strict";
import {
    mkdir,
    readFile,
    writeFile,
    rename,
    unlink,
    rmdir
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Actor, bounded, stallTimeoutMs } from "./actor.ts";
import {
    Tree,
    bytes,
    inspect,
    recordPutReply,
    readDisk,
    checkRecoveryMetadata,
    checkIdentities,
    replaceOnce,
    safePath
} from "./oracle.ts";

async function readExistingFile(path: string): Promise<Buffer | undefined> {
    return readFile(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") {
            return undefined;
        }

        throw error;
    });
}

interface Client {
    root: string;
    metadata: string;
    actor?: Actor;
    incarnation: number;
    started?: boolean;
    autoWatch?: boolean;
    frozen?: boolean;
    mediaIds?: Map<string, string>;
    checkpointSettings?: Settings;
}

type Rule = { name: string; fired?: boolean; effect: Fault } & (
    | { target: "server"; pattern: string; finished?: boolean }
    | {
          target: "client";
          ready: PromiseWithResolvers<void>;
          actor: Actor;
          released?: boolean;
          requestId?: string;
      }
);

const commands = {
    powerloss: "actor",
    flush: "actor",
    freeze: "actor",
    tick: "actor count",
    schedule: "mode points",
    drain: "",
    write: "actor path bytes",
    atomic: "actor path bytes",
    edit: "actor path text text",
    move: "actor path path replace?",
    "competing-move": "actor path path path",
    remove: "actor path",
    mkdir: "actor path",
    rmdir: "actor path",
    notify: "actor path path?",
    watch: "actor discovery",
    start: "actor",
    kill: "actor",
    reload: "actor",
    pause: "actor",
    resume: "actor",
    reset: "actor",
    settings: "actor settings",
    network: "actor online",
    cursor: "actor cursors",
    message: "actor object",
    arm: "actor tag text effect nth?",
    hit: "tag",
    prepared: "tag",
    "server-prepared": "tag",
    release: "tag",
    server: "lifecycle",
    storage: "capacity",
    backup: "name",
    restore: "name branch?",
    settle: "actors?",
    quiet: "",
    delta: "count",
    events: "count",
    begin: "tag operation",
    end: "tag text?",
    parallel: "operations",
    disconnect: "actor",
    elapse: "count",
    idle: "actor",
    observe: "actor",
    report: "actor",
    retain: "path bytes",
    disk: "actor tree",
    expect: "path bytes"
} satisfies Record<Step[0], string>;

const asyncCommands = new Set([
    "tick",
    "notify",
    "settings",
    "start",
    "resume",
    "pause",
    "reset",
    "reload",
    "idle",
    "cursor",
    "network"
]);

const localSettings = new Set([
    "isSyncEnabled",
    "networkRetryIntervalMs",
    "webSocketRetryIntervalMs",
    "requestTimeoutMs",
    "syncIntervalMs",
    "ignorePatterns",
    "maxFileSizeMB",
    "credential",
    "vaultName"
]);

const actorName = (v: unknown) =>
    typeof v === "string" && /^[A-Za-z][A-Za-z0-9_-]*$/.test(v);

const object = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);

function checkCommand(step: unknown): asserts step is Step {
    assert(
        Array.isArray(step) && Object.hasOwn(commands, step[0]),
        "unknown command " + JSON.stringify(step)
    );

    const [op, ...args] = step as [keyof typeof commands, ...unknown[]];
    const spec = commands[op].split(" ").filter(Boolean);

    assert(args.length <= spec.length, op + ": extra arguments");

    for (const [i, param] of spec.entries()) {
        const v = args[i];
        if (v === undefined && param.endsWith("?")) {
            continue;
        }

        let valid: boolean = true;

        switch (param.replace(/\?$/, "")) {
            case "actor":
                valid =
                    actorName(v) &&
                    (v !== "server" || op === "arm" || op === "powerloss");
                break;

            case "mode":
                valid = v === "record" || v === "replay";
                break;

            case "points":
                valid =
                    Array.isArray(v) &&
                    v.length > 0 &&
                    v.every(
                        (p) =>
                            Array.isArray(p) &&
                            (p.length === 2 ||
                                (p.length === 3 && typeof p[2] === "string")) &&
                            actorName(p[0]) &&
                            p[0] !== "server" &&
                            typeof p[1] === "string" &&
                            (isAsyncBoundary(p[1]) ||
                                /^(before ws |native:)/.test(p[1]))
                    );
                break;

            case "name":
                valid = actorName(v);
                break;

            case "actors":
                valid =
                    Array.isArray(v) &&
                    v.length > 0 &&
                    v.every(actorName) &&
                    new Set(v).size === v.length;
                break;
            case "text":
            case "tag":
                valid =
                    typeof v === "string" && (param !== "tag" || v.length > 0);
                break;

            case "path":
                safePath(v);
                break;

            case "bytes":
                bytes(v);
                break;

            case "tree":
                assert(object(v));
                for (const [path, data] of Object.entries(v)) {
                    safePath(path);

                    if (data !== null) {
                        bytes(data);
                    }
                }
                break;

            case "cursors":
                valid =
                    object(v) &&
                    Object.values(v).every(
                        (spans) =>
                            Array.isArray(spans) &&
                            spans.every(
                                (span) =>
                                    object(span) &&
                                    typeof span.start === "number" &&
                                    typeof span.end === "number"
                            )
                    );
                break;

            case "object":
                valid = object(v);
                break;

            case "settings":
                valid =
                    object(v) &&
                    Object.entries(v).every(([key, value]) => {
                        if (!localSettings.has(key)) {
                            return false;
                        }

                        if (key === "credential") {
                            return value === "valid" || value === "invalid";
                        }

                        if (key === "vaultName") {
                            return (
                                typeof value === "string" && actorName(value)
                            );
                        }

                        if (key === "isSyncEnabled") {
                            return typeof value === "boolean";
                        }

                        if (key === "ignorePatterns") {
                            return (
                                Array.isArray(value) &&
                                value.every((p) => typeof p === "string")
                            );
                        }

                        return typeof value === "number";
                    });
                break;

            case "discovery":
                valid = v === "automatic" || v === "manual";
                break;

            case "online":
                valid = v === "online" || v === "offline";
                break;

            case "lifecycle":
                valid = v === "kill" || v === "start";
                break;

            case "capacity":
                valid = v === "full" || v === "free";
                break;

            case "branch":
                valid = v === "branch";
                break;

            case "replace":
                valid = v === "replace";
                break;
            case "count":
            case "nth":
                valid =
                    typeof v === "number" &&
                    Number.isSafeInteger(v) &&
                    v >= (param === "count" ? 0 : 1);
                break;

            case "effect": {
                const pattern = args[2];
                assert(typeof pattern === "string");

                if (args[0] === "server") {
                    valid =
                        /^(?:(?:before|after) (?:db|wal) (?:write|sync)|after (?:db|wal) sector)$/.test(
                            pattern
                        ) &&
                        (v === "hold" ||
                            (object(v) &&
                                (v.error === "EIO" || v.error === "ENOSPC")));
                    break;
                }

                valid =
                    v === "hold" ||
                    (object(v) && typeof v.error === "string") ||
                    (v === "defer" && isAsyncBoundary(pattern)) ||
                    (/^before ws (send|receive) /.test(pattern) &&
                        (v === "duplicate" || v === "drop")) ||
                    (pattern.startsWith("before http ") && v === "duplicate") ||
                    (/^(?:before|after|deliver) http /.test(pattern) &&
                        object(v) &&
                        typeof v.status === "number" &&
                        Number.isInteger(v.status) &&
                        v.status >= 200 &&
                        v.status <= 599 &&
                        (v.body === undefined ||
                            v.body === "" ||
                            (typeof v.body === "string" &&
                                ![204, 205, 304].includes(v.status))) &&
                        (v.headers === undefined ||
                            (object(v.headers) &&
                                Object.values(v.headers).every(
                                    (h) => typeof h === "string"
                                ))));
                break;
            }
            case "operations":
            case "operation": {
                const ops = param === "operations" ? v : [v];
                assert(Array.isArray(ops) && ops.length);

                for (const child of ops) {
                    assert(
                        asyncCommands.has(child?.[0]),
                        "expected client scheduling command"
                    );

                    checkCommand(child);
                }

                valid = new Set(ops.map((c) => c[1])).size === ops.length;
                break;
            }

            default:
                throw Error("unknown grammar type " + param);
        }

        assert(valid, op + ": invalid " + param);
    }
}

export function validate(trace: unknown): asserts trace is Scenario {
    assert(object(trace));
    assert.equal(trace.version, 1);
    assert(
        trace.latency === undefined || trace.latency === "wan",
        "unknown latency profile"
    );
    assert(
        trace.idSeed === undefined ||
            (typeof trace.idSeed === "number" &&
                Number.isInteger(trace.idSeed) &&
                trace.idSeed >= 0 &&
                trace.idSeed <= 0xffffffff),
        "invalid identity seed"
    );
    assert(
        Array.isArray(trace.steps) &&
            ["settle", "quiet"].includes(trace.steps.at(-1)?.[0]) &&
            trace.steps.at(-1).length === 1,
        "history must finish with a full settle or quiet"
    );
    assert(
        trace.powerProfile === undefined ||
            ["discard", "sector-prefix"].includes(String(trace.powerProfile)),
        "unknown power profile"
    );

    for (const step of trace.steps) {
        checkCommand(step);

        if (
            step[0] === "arm" &&
            step[1] === "server" &&
            step[3].endsWith(" sector")
        ) {
            assert.equal(
                trace.powerProfile,
                "sector-prefix",
                "sector gate needs sector-prefix storage"
            );
        }
    }
}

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

    const model = new Expectations();
    const expected = model.authored,
        clients = new Map<string, Client>(),
        rules = new Map<string, Rule>(),
        backups = new Map<string, Ledger>();
    const identities = new Map<string, string>(),
        tasks = new Map<string, Promise<{ error?: Error }>>();

    let schedule: BoundarySchedule | undefined;
    const deliveries = new Map<string, PromiseWithResolvers<void>>();
    let scheduleTags = new Map<string, number>();

    let stepIndex = 0;
    let ledger: Ledger = { acks: new Map() };
    let lastHead: number | undefined, backgroundError: unknown;

    function client(name: string): Client {
        model.replica(name);

        if (!clients.has(name)) {
            clients.set(name, {
                incarnation: 0,
                root: join(directory, name),
                metadata: join(directory, name + ".json")
            });
        }

        return clients.get(name)!;
    }

    // Initial sync and reload can transfer every file serially. Budget for
    // two one-way delays per request before applying the usual stall timeout.
    const syncTimeout = () =>
        trace.latency
            ? stallTimeoutMs + 1000 * expected.files.size
            : Math.max(stallTimeoutMs, 100 * expected.files.size);

    function worker(name: string) {
        const c = client(name);
        if (c.actor) {
            return c.actor;
        }

        c.actor = new Actor(
            (msg) => {
                try {
                    if ("violation" in msg) {
                        throw Error(name + ": " + msg.violation);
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

                    if ("hit" in msg) {
                        const r = rules.get(msg.hit);

                        assert(
                            r?.target === "client" &&
                                r.name === name &&
                                !r.fired
                        );

                        r.fired = true;
                        if (msg.requestId !== undefined) {
                            r.requestId = msg.requestId;
                        }

                        r.ready.resolve();
                        record({ actor: name, ...msg });

                        const index = scheduleTags.get(msg.hit);
                        if (index !== undefined) {
                            schedule!.arrive(index, msg.observed ?? msg.label);
                        }
                    } else {
                        recordPutReply(ledger, msg);
                        const id = msg.request.requestId;

                        if ("ack" in msg) {
                            record({
                                actor: name,
                                accepted: id,
                                version: eventId(msg)
                            });
                        } else {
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
                    backgroundError = e;
                }
            },
            workerEntry,
            JSON.stringify([trace.idSeed ?? 0, name, c.incarnation++]),
            syncTimeout
        );

        return c.actor;
    }

    function running(name: string) {
        const c = client(name);
        assert(c.started && c.actor, "inactive client " + name);

        return c.actor;
    }

    async function start(name: string) {
        const c = client(name);
        assert(!c.started, "already started: " + name);

        await mkdir(c.root, { recursive: true });

        await worker(name).call(
            "start",
            c.root,
            c.metadata,
            server.base,
            server.token,
            trace.latency
        );

        c.started = true;
        model.replica(name).started = true;
        model.offer(name);
    }

    async function kill(name: string, graceful: boolean) {
        const c = client(name);
        const a = running(name);

        if (graceful) {
            await a.call("close");
        }

        await a.kill();
        delete c.actor;
        c.frozen = false;
        c.started = false;
        model.replica(name).started = false;
        model.replica(name).online = true;
    }

    async function settle(names = [...clients.keys()]) {
        assert(
            Array.isArray(names) &&
                names.length &&
                names.every((name) => clients.get(name)?.started),
            "settle requires selected clients running"
        );

        const deadline = performance.now() + syncTimeout();
        let previous: number | undefined, last: Error | undefined;

        do {
            // A WAN initial sync can keep many sequential transfers in flight.
            // Sample the server after draining, then compare readers to that head.
            const checks = await Promise.allSettled(
                names.map((name) => running(name).call("idle"))
            );

            // Freeze the receipts before reading their corresponding snapshot.
            const acks = new Map(ledger.acks);

            const view = await inspect(server, {
                ...ledger,
                renameConflicts: ledger.renameConflicts?.slice() ?? [],
                acks
            });

            ledger.snapshot = view.snapshot;

            try {
                for (const result of checks) {
                    if (result.status === "rejected") {
                        throw result.reason;
                    }
                }

                const shared = model.shared(names, view.tree);
                shared.tree.compareFiles(view.tree, "server");

                const projections = new Map<string, Tree>();

                for (const name of names) {
                    const replica = model.replica(name);
                    const projection = replica.project(shared.tree);
                    projections.set(name, projection);

                    const disk = await readDisk(client(name).root);
                    projection.compareFiles(disk, name);

                    const { sync }: StoredClient = JSON.parse(
                        await readFile(client(name).metadata, "utf8")
                    );

                    assert(sync, name + ": missing durable sync metadata");
                    assert.equal(
                        sync.vaultKey,
                        JSON.stringify([server.base, "test"]),
                        name + ": durable vault identity"
                    );
                    assert.equal(
                        sync.headEventId,
                        view.head,
                        name + ": durable snapshot head"
                    );
                    assert.equal(
                        sync.stateTag,
                        view.snapshot.stateTag,
                        name + ": durable state tag"
                    );
                    assert.deepEqual(
                        sync.remoteDocs,
                        view.remoteDocs,
                        name + ": durable remote documents"
                    );
                    assert(
                        !Object.keys(sync.inFlight ?? {}).length,
                        name + ": unacknowledged work"
                    );

                    checkRecoveryMetadata(
                        sync,
                        view.tree,
                        disk,
                        (path) => replica.protects(path, shared.tree),
                        name
                    );
                }

                if (view.head === previous && acks.size === ledger.acks.size) {
                    checkIdentities(
                        identities,
                        view.snapshot.documents,
                        shared.recoveryPaths
                    );
                    shared.confirm();

                    for (const [name, tree] of projections) {
                        model.replica(name).local = tree;
                    }

                    lastHead = view.head;
                    record({ settled: view.head });

                    return;
                }

                previous = view.head;
            } catch (e) {
                last = errorOf(e);
                previous = undefined;
            }

            await sleep(60);
        } while (performance.now() < deadline);

        throw Error(
            "failed to settle: " + (last?.message ?? "history still changing"),
            { cause: last }
        );
    }

    async function step(command: Step): Promise<void> {
        const [op, a, b, c, d, n] = command;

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

            case "schedule": {
                assert(!schedule, "drain the previous schedule first");

                const source = stepIndex;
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

                        await step(["release", tag]);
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
                    replica.settings = {};

                    replica.configure({
                        ignorePatterns: [],
                        ...c.checkpointSettings
                    });

                    await recoverDevice(
                        c,
                        image,
                        trace.powerProfile ?? "discard"
                    );
                }
                break;
            }
            case "write":
            case "atomic": {
                const path = join(client(a).root, safePath(b));
                await mkdir(dirname(path), { recursive: true });

                const data = bytes(c);
                const seen = await readExistingFile(path);

                if (op === "atomic") {
                    const temp = path + "." + randomUUID() + ".tmp";
                    await writeFile(temp, data, { flag: "wx" });
                    await rename(temp, path);
                } else {
                    await writeFile(path, data);
                }

                model.change(a, b, data, { overwrite: true, seen });
                break;
            }

            case "edit": {
                const path = join(client(a).root, safePath(b));
                const seen = await readFile(path);
                const data = replaceOnce(seen, c, d);

                await writeFile(path, data);
                model.change(a, b, data, { overwrite: true, seen });
                break;
            }

            case "competing-move": {
                // This device still has the last agreed identity under its old
                // name, while another writer is scheduled to publish the winner.
                const replica = model.replica(a);
                const value = replica.local.files.get(b);
                const id = identities.get(d);

                const stored: StoredClient = JSON.parse(
                    await readFile(client(a).metadata, "utf8")
                );

                assert(
                    value && id && stored.sync?.docs[id]?.path === b,
                    "competing rename must share a settled source identity"
                );
                assert(
                    !expected.files.has(b) && expected.files.has(d),
                    "winner must already be modeled"
                );

                const dest = join(client(a).root, safePath(c));

                assert(
                    !(await readExistingFile(dest)) && !expected.files.has(c),
                    "occupied competing destination"
                );

                const source = join(client(a).root, safePath(b));
                assert.deepEqual(await readFile(source), value);

                await mkdir(dirname(dest), { recursive: true });
                await rename(source, dest);

                replica.local.files.delete(b);
                replica.local.write(c, value);
                break;
            }

            case "move": {
                const path = join(client(a).root, safePath(b));

                assert(
                    expected.files.has(b) || expected.dirs.has(b),
                    "move needs source"
                );
                assert(
                    d === "replace" ||
                        (!expected.files.has(c) && !expected.dirs.has(c)),
                    "occupied destination"
                );

                const dest = join(client(a).root, safePath(c));

                const previousTarget =
                    d === "replace" && expected.files.has(b)
                        ? await readExistingFile(dest)
                        : undefined;

                await mkdir(dirname(dest), { recursive: true });
                await rename(path, dest);

                const moved = (p: string) => p === b || p.startsWith(b + "/");

                for (const source of [...expected.dirs].filter(moved)) {
                    expected.dirs.delete(source);
                    expected.mkdir(c + source.slice(b.length));
                }

                for (const source of [...expected.files.keys()].filter(moved)) {
                    const to = c + source.slice(b.length);

                    model.change(a, to, expected.files.get(source)!, {
                        local: model.replica(a).local.files.get(source),
                        overwrite: true,
                        seen: source === b ? previousTarget : undefined
                    });
                    model.change(a, source, undefined);
                    model.moveObligations(source, to);

                    // Replacing a tracked file while offline is observed as an
                    // edit at its existing identity plus a missing source.
                    // Moving to a new path preserves the source identity.
                    if (!(previousTarget && identities.has(to))) {
                        identities.delete(to);

                        if (identities.has(source)) {
                            identities.set(to, identities.get(source)!);
                        }
                    }

                    identities.delete(source);
                }
                break;
            }

            case "remove": {
                const path = join(client(a).root, safePath(b));
                const seen = await readFile(path);

                await unlink(path);
                model.change(a, b, undefined, { overwrite: true, seen });
                identities.delete(b);
                break;
            }

            case "mkdir": {
                const path = join(client(a).root, safePath(b));
                await mkdir(path, { recursive: true });

                expected.mkdir(b);
                break;
            }

            case "rmdir": {
                const path = join(client(a).root, safePath(b));
                await rmdir(path);

                expected.dirs.delete(b);
                break;
            }

            case "disk": {
                const tree = new Tree();

                for (const [p, v] of Object.entries(b)) {
                    v === null
                        ? tree.mkdir(safePath(p))
                        : tree.write(safePath(p), bytes(v));
                }

                tree.compare(await readDisk(client(a).root), a);
                break;
            }

            case "expect":
                model.change(undefined, safePath(a), bytes(b));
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
                await worker(a).call("network", b === "online");
                model.replica(a).online = b === "online";
                model.offer(a);
                break;

            case "watch":
                client(a).autoWatch = b === "automatic";
                break;

            case "notify":
                return c === undefined
                    ? running(a).call(op, b)
                    : running(a).call(op, b, c);

            case "settings":
                await running(a).call(op, b);
                model.replica(a).configure(b);
                model.offer(a);
                break;

            case "message":
                return running(a).call(op, b);

            case "cursor":
                return running(a).call(op, b);

            case "reset":
                return running(a).call(op);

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
                    gate?.target === "client" && gate.fired && gate.requestId,
                    "expected a gated PUT"
                );

                const stored: StoredClient = JSON.parse(
                    await readFile(client(gate.name).metadata, "utf8")
                );

                assert(
                    Object.values(stored.sync?.inFlight ?? {}).some(
                        (row) =>
                            row.kind === "upload" &&
                            row.requestId === gate.requestId
                    ),
                    "request was not durable before delivery: " + gate.requestId
                );

                record({ prepared: a, requestId: gate.requestId });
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
                    rule?.target === "client" && rule.requestId,
                    "server-prepared needs a hit PUT gate"
                );

                await server.prepared(rule.requestId);
                record({ serverPrepared: a, requestId: rule.requestId });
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
                }
                break;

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
                await step(cmd);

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

                if (backgroundError) {
                    throw backgroundError;
                }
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

        assert(!schedule, "undrained schedule");
        assert.equal(tasks.size, 0, "unjoined background action");

        for (const [tag, r] of rules) {
            assert(r.fired, "fault never fired: " + tag);
        }

        return lastHead;
    } finally {
        await Promise.all(
            [...clients.values()]
                .filter((c) => c.actor)
                .map((c) => c.actor!.kill())
        );
    }
}
