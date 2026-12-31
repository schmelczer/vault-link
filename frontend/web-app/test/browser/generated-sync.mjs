import assert from "node:assert/strict";
import { test } from "node:test";
import {
    exactButton,
    syncedLabel,
    syncServer,
    typeNote,
    until,
    workspace
} from "./fixtures.mjs";

test("offline saves and peer edits survive repeated reloads (seed 42)", async (t) => {
    const server = await syncServer(t);
    const id = crypto.randomUUID();
    const path = "Journey.md";
    let expected = "start · same · same · end";
    let state = 42;

    function pick(n) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;

        return Math.floor((state / 2 ** 32) * n);
    }

    await server.publish(id, path, expected);

    const { page, context } = await workspace(t);
    const body = page.getByLabel("Note body");
    const synced = page.getByText(syncedLabel, { exact: true });

    await server.connect(page);
    await exactButton(page.locator(".recent-nav"), "Journey").click();
    await synced.waitFor();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);

    for (let i = 0; i < 4; i++) {
        const prefix = ["編集", "🌱", "Alpha"][pick(3)] + i + " ";
        const suffix = " " + i + ["🧭", "End", "終"][pick(3)];
        const left = pick(2) === 0;
        const local = left ? prefix + expected : expected + suffix;
        const peer = left ? expected + suffix : prefix + expected;
        expected = prefix + expected + suffix;

        await context.setOffline(true);
        await body.press(left ? "Home" : "End");
        await typeNote(
            page,
            left ? prefix : suffix,
            "Saved on this device · Offline"
        );
        await server.publish(id, path, peer);

        // Reopen the real IndexedDB vault before it can fetch the peer edit.
        await page.reload();
        await page
            .getByText("Saved on this device · Offline", { exact: true })
            .waitFor();

        assert.equal(await body.innerText(), local);

        // If the reconnect overlaps the initial offline attempt the
        // configured retry interval is already ten seconds.
        await context.setOffline(false);
        await synced.waitFor({ timeout: 20_000 });

        const head = 3 + 2 * i;
        const snapshot = await until(async () => {
            const current = await server.snapshot();

            return current.headEventId >= head && current;
        });

        assert.equal(snapshot.headEventId, head);
        assert.equal(snapshot.documents.length, 1);
        assert.equal(snapshot.documents[0].documentId, id);
        assert.equal(snapshot.documents[0].path, path);
        assert.equal(await body.innerText(), expected);

        // Check both immutable revisions, including the one superseded by
        // the merge. A later successful round cannot hide an extra upload.
        for (const [version, bytes] of [
            [head - 1, peer],
            [head, expected]
        ]) {
            const response = await fetch(
                server.url +
                    "/vaults/default/documents/" +
                    id +
                    "/versions/" +
                    version +
                    "/content?baseStateTag=" +
                    encodeURIComponent(snapshot.stateTag),
                { headers: server.headers }
            );

            assert.equal(response.status, 200);
            assert.equal(await response.text(), bytes);
        }
    }
});

test("another tab recovers an accepted save after a lost reply and aborted checkpoint", async (t) => {
    const server = await syncServer(t);
    const id = crypto.randomUUID();
    const path = "Handoff.md";
    const local = "draft 🌿 base";
    const peer = local + " peer";
    const { page, context } = await workspace(t, undefined, {
        serviceWorkers: "block"
    });
    const url = server.url + "/vaults/default/documents/" + id;

    await server.publish(id, path, "base");
    await server.connect(page);
    await page.getByRole("treeitem", { name: "Handoff" }).click();
    await page.getByText(syncedLabel, { exact: true }).waitFor();

    // Let the browser construct and transmit the real multipart body.
    // Suppress delivery only after the server has replied.
    await page.evaluate((target) => {
        const open = XMLHttpRequest.prototype.open;

        XMLHttpRequest.prototype.open = function (method, url, ...args) {
            if (method === "PUT" && url === target) {
                this.addEventListener(
                    "load",
                    (event) => {
                        event.stopImmediatePropagation();
                        window.lostReply = JSON.parse(this.responseText);
                    },
                    { capture: true }
                );
            }

            return open.call(this, method, url, ...args);
        };
    }, url);

    const next = await context.newPage();
    const address = page.url();

    await page.getByLabel("Note body").press("Home");
    await page.keyboard.insertText("draft 🌿 ");
    await page.waitForFunction(() => !!window.lostReply);

    assert.equal(await page.evaluate(() => window.lostReply.type), "Accepted");
    assert.equal(await page.getByLabel("Note body").innerText(), local);
    assert.equal(await page.getByText(syncedLabel, { exact: true }).count(), 0);

    await server.publish(id, path, peer);
    await page.close();

    // The next owner loses the entire first metadata transaction. Reopening
    // must recover from the previous checkpoint and avoid a duplicate save.
    await next.addInitScript(() => {
        if (sessionStorage.interrupted) return;

        const put = IDBObjectStore.prototype.put;

        IDBObjectStore.prototype.put = function (...args) {
            const request = put.apply(this, args);
            if (this.name === "client") {
                IDBObjectStore.prototype.put = put;
                request.addEventListener("success", () => {
                    this.transaction.abort();
                    sessionStorage.interrupted = "yes";
                });
            }

            return request;
        };
    });

    await next.goto(address);
    await next.waitForFunction(() => sessionStorage.interrupted === "yes");
    await next.reload();
    await next.getByText(syncedLabel, { exact: true }).waitFor();

    assert.equal(await next.getByLabel("Note body").innerText(), peer);

    const snapshot = await server.snapshot();

    assert.equal(snapshot.headEventId, 3);
    assert.equal(snapshot.documents[0].documentId, id);

    for (const [version, expected] of [
        [2, local],
        [3, peer]
    ]) {
        const response = await fetch(
            url +
                "/versions/" +
                version +
                "/content?baseStateTag=" +
                encodeURIComponent(snapshot.stateTag),
            { headers: server.headers }
        );

        assert.equal(await response.text(), expected);
    }
});
