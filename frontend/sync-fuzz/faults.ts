import assert from "node:assert/strict";
import { readSync } from "node:fs";
import type { Attempt, Fault, WorkerReply } from "./types.ts";

export function createFaults(
    send: (message: WorkerReply) => void,
    audit?: (label: string) => Promise<void>
) {
    const rules: {
        tag: string;
        matcher: RegExp;
        nth: number;
        effect: Fault;
        scheduled: boolean;
    }[] = [];

    const deferred = new Map<string, () => void>();
    const counts = new Map<string, number>();

    function arm(
        tag: string,
        pattern: string,
        effect: Fault,
        nth: number,
        scheduled = false
    ) {
        const escape = (s: string) => s.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");

        rules.push({
            tag,
            matcher: new RegExp(
                "^" + pattern.split("*").map(escape).join(".*") + "$",
                "su"
            ),
            effect,
            nth,
            scheduled
        });
    }

    function point(
        label: string,
        observation?: () => string,
        onDelivery?: (tag: string) => void,
        upload?: Attempt
    ) {
        counts.set(label, (counts.get(label) || 0) + 1);
        const i = rules.findIndex((r) => r.matcher.test(label));

        const rule = rules[i];
        if (!rule || --rule.nth > 0) {
            return;
        }

        const { effect, tag, scheduled } = rule;
        rules.splice(i, 1);

        if (scheduled) {
            onDelivery?.(tag);
        }

        send({
            hit: tag,
            label,
            ...(scheduled && observation && { observed: observation() }),
            ...(upload && { upload })
        });

        if (effect === "hold") {
            // The extra pipe releases synchronous native probes as well as async I/O.
            assert.equal(readSync(4, Buffer.alloc(1), 0, 1, null), 1);
            return;
        }

        if (effect === "defer") {
            const wait = Promise.withResolvers<void>();
            deferred.set(tag, wait.resolve);

            return wait.promise;
        } else if (typeof effect === "object" && "error" in effect) {
            throw Object.assign(
                new Error("injected " + effect.error + " at " + label),
                { code: effect.error }
            );
        } else {
            return effect;
        }
    }

    function instrument<T extends object>(object: T, kind: string): T {
        return new Proxy(object, {
            get(target, key) {
                const method: unknown = Reflect.get(target, key);
                if (key === "streams" && method) {
                    return instrument(method, "fs streams");
                }

                if (typeof method !== "function") {
                    return method;
                }

                return async (...args: unknown[]) => {
                    const label = [
                        kind,
                        String(key),
                        typeof args[0] === "string" ? args[0] : ""
                    ]
                        .join(" ")
                        .trimEnd()
                        .replace(/^fs streams /, "fs streams.");

                    await point("before " + label);

                    let result: unknown;
                    try {
                        result = await method.apply(target, args);
                    } finally {
                        if (
                            audit &&
                            (key === "save" ||
                                (kind.startsWith("fs") &&
                                    ![
                                        "read",
                                        "stat",
                                        "listFilesRecursively",
                                        "listPortablePaths"
                                    ].includes(String(key))))
                        ) {
                            await audit(label);
                        }
                    }

                    await point("after " + label);

                    return result;
                };
            }
        });
    }

    function matches(label: string) {
        return rules.some((rule) => rule.matcher.test(label));
    }

    function release(tag: string) {
        const resume = deferred.get(tag);
        assert(resume);

        resume();
        deferred.delete(tag);
    }

    return { arm, counts, instrument, matches, point, release };
}
