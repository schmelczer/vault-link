import { HISTORY_HEADER, HISTORY_MISMATCH_HEADER } from "../../src/consts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Settings } from "../../src/persistence/settings";
import { Logger } from "../../src/tracing/logger";
import {
    ServerHistoryChangedError,
    SyncResetError
} from "../../src/errors/errors";
import { SyncService } from "../../src/services/sync-service";

const settings = (): Settings =>
    new Settings(
        new Logger(),
        {
            remoteUri: "http://test",
            vaultName: "test",
            requestTimeoutMs: 1000
        },
        async () => undefined
    );

test("paused sync sends no requests, while connection checks still work", async (): Promise<void> => {
    let requests = 0;
    const service = new SyncService(
        "device",
        settings(),
        async () => {
            requests++;
            return Response.json(
                { headEventId: 0, endEventId: 0, events: [] },
                { headers: { [HISTORY_HEADER]: "0:empty" } }
            );
        },
        () => undefined
    );
    await assert.rejects(service.getEvents(0), SyncResetError);
    assert.equal(requests, 0);
    await service.getServerConfig();
    assert.equal(requests, 1);
    service.resume();
    assert.equal((await service.getEvents(0)).headEventId, 0);
    assert.equal(requests, 2);
});

test("pause aborts requests and fences late responses from an injected fetch", async (): Promise<void> => {
    const response = Promise.withResolvers<Response>();
    const signals: AbortSignal[] = [];
    const service = new SyncService(
        "device",
        settings(),
        async (_, init) => {
            assert.ok(init?.signal);
            signals.push(init.signal);
            return signals.length === 1
                ? response.promise
                : Response.json(
                      { headEventId: 0, endEventId: 0, events: [] },
                      { headers: { [HISTORY_HEADER]: "0:empty" } }
                  );
        },
        () => undefined
    );
    service.resume();
    const first = service.getEvents(0);
    service.pause();
    await assert.rejects(first, SyncResetError);
    assert.equal(signals[0]?.aborted, true);
    service.resume();
    await service.getEvents(0);
    assert.equal(signals[1]?.aborted, false);
    response.resolve(
        Response.json({}, { headers: { [HISTORY_HEADER]: "99:abandoned" } })
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(service.historyCheckpoint, "0:empty");
});

for (const binary of [false, true]) {
    test(`pause interrupts a stalled ${binary ? "binary" : "JSON"} response body`, async (): Promise<void> => {
        const bodyReady =
            Promise.withResolvers<
                ReadableStreamDefaultController<Uint8Array>
            >();
        const service = new SyncService(
            "device",
            settings(),
            async () =>
                new Response(
                    new ReadableStream<Uint8Array>({
                        start(controller): void {
                            bodyReady.resolve(controller);
                        }
                    }),
                    { headers: { [HISTORY_HEADER]: "1:head" } }
                ),
            () => undefined
        );
        service.resume();
        const request = binary
            ? service.getDocumentVersionContent({
                  documentId: "a",
                  vaultUpdateId: 1
              })
            : service.getEvents(0);
        const body = await bodyReady.promise;
        await new Promise((resolve) => setImmediate(resolve));
        service.pause();
        await assert.rejects(request, SyncResetError);
        body.enqueue(new TextEncoder().encode("{}"));
        body.close();
    });
}

test("history tracks the newest checkpoint, including a changed token at the same event ID", async (): Promise<void> => {
    let responseCheckpoint = "1:first";
    const service = new SyncService(
        "device",
        settings(),
        async () =>
            Response.json(
                {},
                { headers: { [HISTORY_HEADER]: responseCheckpoint } }
            ),
        () => undefined
    );
    service.resume();
    const seen: (string | undefined)[] = [];
    for (const value of [
        "1:first",
        "1:first",
        "2:next",
        "1:first",
        "2:replacement",
        "2:replacement"
    ]) {
        responseCheckpoint = value;
        await service.getEvents(0);
        seen.push(service.historyCheckpoint);
    }

    assert.deepEqual(seen, [
        "1:first",
        "1:first",
        "2:next",
        "2:next",
        "2:replacement",
        "2:replacement"
    ]);
});

for (const checkpoint of [undefined, ""]) {
    test(`successful sync responses reject ${checkpoint === undefined ? "missing" : "empty"} history checkpoints`, async () => {
        const service = new SyncService(
            "device",
            settings(),
            async () =>
                Response.json(
                    { headEventId: 0, endEventId: 0, events: [] },
                    {
                        headers:
                            checkpoint === undefined
                                ? {}
                                : { [HISTORY_HEADER]: checkpoint }
                    }
                ),
            () => undefined
        );
        service.resume();
        await assert.rejects(
            service.getEvents(0),
            /Missing server history checkpoint/
        );
        assert.equal(service.historyCheckpoint, undefined);
    });
}

test("history recovery retains the server's reason and handles a missing error body", async () => {
    let body: string | undefined = JSON.stringify({
        errorType: "ServerHistoryChanged",
        message:
            "The requested event cursor 9 is ahead of the vault's latest event 2."
    });
    const service = new SyncService(
        "device",
        settings(),
        async () =>
            new Response(body, {
                status: 409,
                headers: { [HISTORY_MISMATCH_HEADER]: "1" }
            }),
        () => undefined
    );
    service.resume();
    await assert.rejects(service.getEvents(9), {
        constructor: ServerHistoryChangedError,
        message: /cursor 9.*latest event 2/
    });
    body = undefined;
    await assert.rejects(service.getEvents(9), {
        constructor: ServerHistoryChangedError,
        message: /fresh vault snapshot/
    });
});

test("server configuration uses GET /config even when synchronization is paused", async () => {
    const config = {
        supportedApiVersion: 4,
        serverVersion: "test",
        isAuthenticated: true,
        mergeableFileExtensions: ["md"]
    };
    const service = new SyncService(
        "device",
        settings(),
        async (input, init) => {
            assert.equal(input, "http://test/vaults/test/config");
            assert.equal(init?.method, "GET");
            assert.equal(init.body, undefined);
            assert.equal(new Headers(init.headers).has(HISTORY_HEADER), false);
            return Response.json(config);
        },
        () => "10:old-history"
    );
    assert.deepEqual(await service.getServerConfig(), config);
    assert.equal(service.historyCheckpoint, "10:old-history");
});
