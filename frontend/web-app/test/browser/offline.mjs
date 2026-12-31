import assert from "node:assert/strict";
import { test } from "node:test";
import {
    exactButton,
    workspace,
    createNote,
    typeNote,
    syncServer,
    until
} from "./fixtures.mjs";

test("syntax bundles download on first use and stay available offline", async (t) => {
    const requested = new Set();
    const { page, context } = await workspace(t, (path) => {
        if (path.startsWith("/syntax.")) requested.add(path);

        return false;
    });

    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await createNote(page, "Highlight");

    assert.equal(requested.size, 0);

    await typeNote(page, "```rust\nfn main() {}\n```");
    await until(() => requested.size > 0);
    await page.waitForFunction(
        async (paths) => {
            const matches = await Promise.all(
                paths.map((path) => caches.match(path))
            );

            return matches.every(Boolean);
        },
        [...requested]
    );

    await context.setOffline(true);
    await page.reload();
    await page.getByLabel("Note body").getByText("fn main() {}").waitFor();
});

test("missing syntax highlighters still allow offline editing", async (t) => {
    const missing = new Set();
    const { page, context } = await workspace(t, (path) => {
        if (!path.startsWith("/syntax.")) return false;

        missing.add(path);
        return true;
    });

    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    assert.equal(missing.size, 0);

    await context.setOffline(true);
    await page.reload();
    await createNote(page, "Code");
    await typeNote(page, "```rust\nfn main() {}\n```");
    await page.reload();

    await page.getByLabel("Note body").getByText("fn main() {}").waitFor();
});

test("an optional app icon can fail while the editor still opens offline", async (t) => {
    const { page, context } = await workspace(
        t,
        (path) => path === "/icon-512.png"
    );

    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await context.setOffline(true);
    await page.reload();
    await page.locator(".brand use").waitFor({ state: "visible" });

    await createNote(page, "Offline");
    await typeNote(page, "stored offline");

    await page.reload();
    await page.getByLabel("Note body").getByText("stored offline").waitFor();
});

test("failed installation of a required editor chunk is visible", async (t) => {
    const { page } = await workspace(t, (path) =>
        /^\/\d+\..*\.js$/u.test(path)
    );

    await page
        .getByRole("alert")
        .filter({ hasText: "Offline launch is unavailable" })
        .waitFor();
});

test("a quota-blocked download allows an independent upload and resumes after space is available", async (t) => {
    const server = await syncServer(t);
    await server.publish(crypto.randomUUID(), "archive.bin", "remote content");

    const { page } = await workspace(t);

    await createNote(page, "Local");
    await typeNote(page, "keep this edit");
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));

    await page.evaluate(() => {
        const put = IDBObjectStore.prototype.put;

        IDBObjectStore.prototype.put = function (value, ...args) {
            if (this.name === "entries" && value.path === "archive.bin") {
                throw new DOMException("Storage full", "QuotaExceededError");
            }

            return put.call(this, value, ...args);
        };

        window.restoreQuota = () => {
            IDBObjectStore.prototype.put = put;
        };
    });

    await page.getByRole("button", { name: "Workspace settings" }).click();
    await page.getByLabel("Server URL").fill(server.url);
    await page
        .getByLabel("Access token")
        .fill(server.headers.Authorization.slice(7));
    await page.getByRole("button", { name: "Connect vault" }).click();

    await until(async () =>
        (await server.snapshot()).documents.some(
            (doc) => doc.path === "Local.md"
        )
    );

    await page.getByRole("button", { name: "Sync needs attention" }).click();
    const warning = page.getByRole("alert").filter({ hasText: "archive.bin" });

    await warning.waitFor();

    assert.match(await warning.innerText(), /Free space/u);

    await page
        .getByRole("dialog")
        .getByText(/Pending downloads/u)
        .waitFor();

    await exactButton(page, "Close dialog").click();
    await page.evaluate(() => window.restoreQuota());
    await page.evaluate(() => window.dispatchEvent(new Event("online")));

    await page
        .locator(".recent-nav")
        .getByRole("button", { name: "archive" })
        .waitFor();

    await page.getByText("Up to date", { exact: true }).waitFor();
});

test("a broken sync store leaves local notes available for reading", async (t) => {
    const { page } = await workspace(t);

    await createNote(page, "Local recovery");
    await typeNote(page, "still here");

    await page.evaluate(async () => {
        const request = indexedDB.open("vaultlink-web");

        await new Promise((resolve, reject) => {
            request.onsuccess = resolve;
            request.onerror = reject;
        });

        const db = request.result;
        const tx = db.transaction("client", "readwrite");

        tx.objectStore("client").put(
            {
                settings: { vaultName: "new" },
                sync: {
                    vaultKey: "previous",
                    headEventId: 1,
                    docs: {},
                    remoteDocs: {}
                }
            },
            "metadata"
        );

        await new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onabort = reject;
        });

        db.close();
    });

    await page.reload();

    await page
        .getByRole("alert")
        .filter({ hasText: "Local files are available" })
        .waitFor();

    await page.getByLabel("Note body").getByText("still here").waitFor();

    assert.equal(
        await page.getByRole("button", { name: /^Download/u }).count(),
        0
    );
});
