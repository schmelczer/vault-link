import assert from "node:assert/strict";
import { bytes, safePath } from "./oracle.ts";
import { disputes } from "./contested.ts";
import { choices, commitOrders } from "./reference.ts";
import { isAsyncBoundary } from "./schedule.ts";
import type { Scenario, Step } from "./types.ts";

export const commands = {
    powerloss: "actor",
    flush: "actor",
    freeze: "actor",
    tick: "actor count",
    schedule: "mode points",
    drain: "",
    monitor: "",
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
    watched: "actor path",
    compat: "actor",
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
    "discard-sibling": "actor path bytes",
    protect: "actor path",
    checkpoint: "actor",
    status: "actor path status",
    presence: "actor path presence",
    allow: "path bytes actors?",
    displaced: "path path",
    revisions: "path sequences",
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

export function validate(trace: unknown): asserts trace is Scenario {
    assert(object(trace));
    assert.equal(trace.version, 1);
    assert(
        trace.dispute === undefined
            ? trace.first === undefined
            : disputes.some((d) => d === trace.dispute) &&
                  ["A", "B"].includes(String(trace.first)),
        "invalid contested history"
    );
    assert(
        trace.referenceOrder === undefined ||
            (trace.reference &&
                typeof trace.referenceOrder === "string" &&
                commitOrders.includes(trace.referenceOrder)),
        "invalid reference commit order"
    );
    assert(
        trace.reference === undefined ||
            (typeof trace.reference === "string" &&
                choices.includes(trace.reference)),
        "invalid reference workload"
    );
    assert(
        trace.audit === undefined || typeof trace.audit === "boolean",
        "invalid audit flag"
    );
    assert(
        trace.cli === undefined ||
            (Array.isArray(trace.cli) &&
                trace.cli.every(
                    (name) => actorName(name) && name !== "server"
                ) &&
                new Set(trace.cli).size === trace.cli.length),
        "invalid CLI actors"
    );
    assert(
        trace.chunkBytes === undefined ||
            (Number.isSafeInteger(trace.chunkBytes) &&
                typeof trace.chunkBytes === "number" &&
                trace.chunkBytes > 0),
        "invalid transfer chunk size"
    );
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

        const valid = validArgument(param, v, op, args);

        assert(valid, op + ": invalid " + param);
    }
}

function validArgument(
    param: string,
    v: unknown,
    op: keyof typeof commands,
    args: unknown[]
): boolean {
    switch (param.replace(/\?$/, "")) {
        case "actor":
            return (
                actorName(v) &&
                (v !== "server" || op === "arm" || op === "powerloss")
            );

        case "mode":
            return v === "record" || v === "replay";

        case "points":
            return validPoints(v);

        case "name":
            return actorName(v);

        case "actors":
            return (
                Array.isArray(v) &&
                v.length > 0 &&
                v.every(actorName) &&
                new Set(v).size === v.length
            );

        case "text":
        case "tag":
            return typeof v === "string" && (param !== "tag" || v.length > 0);

        case "path":
            safePath(v);
            return true;

        case "status":
            return (
                v === "pending" ||
                v === "UP_TO_DATE" ||
                v === "EXCLUDED" ||
                v === "SYNCING_IS_DISABLED"
            );

        case "presence":
            return (
                v === "absent" ||
                v === "stale" ||
                (Array.isArray(v) &&
                    v.length === 2 &&
                    v.every(Number.isSafeInteger) &&
                    v[0] >= 0 &&
                    v[1] >= v[0])
            );

        case "bytes":
            bytes(v);
            return true;

        case "discovery":
            return v === "automatic" || v === "manual" || v === "native";

        case "online":
            return v === "online" || v === "offline";

        case "lifecycle":
            return v === "kill" || v === "start";

        case "capacity":
            return v === "full" || v === "free";

        case "branch":
            return v === "branch";

        case "replace":
            return v === "replace";

        case "count":
        case "nth":
            return (
                typeof v === "number" &&
                Number.isSafeInteger(v) &&
                v >= (param === "count" ? 0 : 1)
            );

        case "effect":
            return validEffect(v, args);

        default:
            return validPayload(param, v);
    }
}

function validPayload(param: string, v: unknown): boolean {
    switch (param.replace(/\?$/, "")) {
        case "sequences":
            assert(Array.isArray(v) && v.length, "expected revision sequences");

            for (const sequence of v) {
                assert(Array.isArray(sequence), "expected a revision sequence");

                for (const value of sequence) {
                    bytes(value);
                }
            }

            return true;

        case "tree":
            assert(object(v));

            for (const [path, data] of Object.entries(v)) {
                safePath(path);

                if (data !== null) {
                    bytes(data);
                }
            }

            return true;

        case "cursors":
            return (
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
                )
            );

        case "object":
            return object(v);

        case "settings":
            return (
                object(v) &&
                Object.entries(v).every(([key, value]) => {
                    if (!localSettings.has(key)) {
                        return false;
                    }

                    if (key === "credential") {
                        return value === "valid" || value === "invalid";
                    }

                    if (key === "vaultName") {
                        return typeof value === "string" && actorName(value);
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
                })
            );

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

            return new Set(ops.map((c) => c[1])).size === ops.length;
        }

        default:
            throw Error("unknown grammar type " + param);
    }
}

function validPoints(v: unknown) {
    return (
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
                (isAsyncBoundary(p[1]) || /^(before ws |native:)/.test(p[1]))
        )
    );
}

function validEffect(v: unknown, args: unknown[]) {
    const pattern = args[2];
    assert(typeof pattern === "string");

    if (args[0] === "server") {
        return (
            /^(?:(?:before|after) (?:db|wal) (?:write|sync)|after (?:db|wal) sector)$/.test(
                pattern
            ) &&
            (v === "hold" ||
                (object(v) && (v.error === "EIO" || v.error === "ENOSPC")))
        );
    }

    return (
        v === "hold" ||
        (object(v) && typeof v.error === "string") ||
        (v === "defer" && isAsyncBoundary(pattern)) ||
        (/^before ws (send|receive) /.test(pattern) &&
            (v === "duplicate" || v === "drop")) ||
        (pattern.startsWith("before http ") && v === "duplicate") ||
        validHttpResponse(pattern, v)
    );
}

function validHttpResponse(pattern: string, v: unknown) {
    return (
        /^(?:before|after|deliver) http /.test(pattern) &&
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
                Object.values(v.headers).every((h) => typeof h === "string")))
    );
}
