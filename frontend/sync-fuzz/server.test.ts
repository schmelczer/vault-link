import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { waitForServer } from "./server.ts";

test("a server can take five seconds to start accepting connections", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let attempts = 0;

    const ready = waitForServer({
        async get() {
            if (++attempts <= 100) {
                throw Error("connection refused");
            }

            return Response.json({ isAuthenticated: true });
        },
        logs: () => ""
    });

    for (let i = 0; i < 100; i++) {
        await setImmediate();
        t.mock.timers.tick(50);
    }

    await ready;

    assert.equal(attempts, 101);
});

test("the startup deadline also cancels an in-flight config request", async () => {
    const deadline = new AbortController();
    const pending = Promise.withResolvers<Response>();
    const server = {
        get(path: string, signal?: AbortSignal) {
            assert.equal(path, "/config");
            signal?.addEventListener("abort", () =>
                pending.reject(signal.reason)
            );

            return pending.promise;
        },
        logs: () => "waiting for storage"
    };

    const ready = waitForServer(server, deadline.signal);
    deadline.abort(Error("probe timed out"));

    await assert.rejects(ready, /probe timed out\nwaiting for storage/);
});

test("server readiness requires authentication and reports the last failure and log", async () => {
    const deadline = new AbortController();
    const server = {
        async get() {
            deadline.abort();
            return Response.json({ isAuthenticated: false });
        },
        logs: () => "server log"
    };

    await assert.rejects(
        waitForServer(server, deadline.signal),
        /did not authenticate the test user\nserver log/
    );
});
