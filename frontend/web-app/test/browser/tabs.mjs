import assert from "node:assert/strict";
import { test } from "node:test";
import {
    exactButton,
    workspace,
    createNote,
    syncedLabel,
    typeNote,
    tabFocus,
    syncServer
} from "./fixtures.mjs";

test("editing and sync follow focus between tabs in the same workspace", async (t) => {
    const { page, context } = await workspace(t);
    const server = await syncServer(t);
    const other = await context.newPage();
    const errors = [];

    for (const tab of [page, other]) {
        tab.setDefaultTimeout(10_000);
        tab.on("pageerror", (error) => errors.push(error.message));
    }

    await server.connect(page);
    await createNote(page, "Shared");

    await page.keyboard.insertText("First edit");
    await tabFocus(page, false);
    await other.goto(page.url());

    const paused = page.getByRole("dialog", { name: "Workspace paused" });
    await paused.waitFor();
    await page.keyboard.press("Escape");

    assert.ok(await paused.isVisible());
    await other.getByLabel("Note body").getByText("First edit").waitFor();
    await other.getByText(syncedLabel, { exact: true }).waitFor();

    await typeNote(other, "Second edit. ", syncedLabel);
    await tabFocus(other, false);
    await tabFocus(page, true);

    await paused.waitFor({ state: "hidden" });
    assert.equal(
        await page.getByLabel("Note body").innerText(),
        "Second edit. First edit"
    );

    await page.keyboard.insertText("!");

    await page
        .getByLabel("Note body")
        .getByText(/First edit!/u)
        .waitFor();
    await page.getByText(syncedLabel, { exact: true }).waitFor();
    assert.deepEqual(errors, []);
});

test("a background tab waits for visibility and each tab keeps its own note", async (t) => {
    const { page, context } = await workspace(t);
    const other = await context.newPage();
    other.setDefaultTimeout(10_000);

    await createNote(page, "First");
    const first = page.url();
    await createNote(page, "Second");
    await tabFocus(page, false);

    await other.addInitScript(() => {
        Object.defineProperty(document, "hidden", {
            configurable: true,
            value: true
        });
    });

    await other.goto(first);
    await other.getByText("Opening workspace…").waitFor();

    const locks = await page.evaluate(() => navigator.locks.query());

    assert.equal(locks.pending.length, 0);
    assert.ok(locks.held.some((lock) => lock.name === "vaultlink-web-writer"));

    await other.evaluate(() => {
        delete document.hidden;
        document.dispatchEvent(new Event("visibilitychange"));
    });

    await other.getByRole("heading", { name: "First", exact: true }).waitFor();

    await tabFocus(other, false);
    await tabFocus(page, true);

    await page
        .getByRole("dialog", { name: "Workspace paused" })
        .waitFor({ state: "hidden" });
    await page.getByRole("heading", { name: "Second", exact: true }).waitFor();
    await other.getByRole("dialog", { name: "Workspace paused" }).waitFor();
});

test("a failed save keeps the draft and writer until the owning tab can save", async (t) => {
    const { page, context } = await workspace(t);
    const other = await context.newPage();
    other.setDefaultTimeout(10_000);

    await createNote(page, "Draft");
    await page.evaluate(() => {
        const put = IDBObjectStore.prototype.put;

        IDBObjectStore.prototype.put = function (...args) {
            if (this.name === "bytes") {
                throw new DOMException("Full", "QuotaExceededError");
            }

            return put.apply(this, args);
        };

        window.allowWrites = () => {
            IDBObjectStore.prototype.put = put;
        };
    });

    await page.keyboard.insertText("Keep this draft");
    await tabFocus(page, false);
    await other.goto(page.url());

    await other
        .getByRole("status")
        .filter({ hasText: /other tab couldn’t save/u })
        .waitFor();
    assert.equal(await other.getByLabel("Note body").count(), 0);
    assert.equal(
        await page.getByLabel("Note body").innerText(),
        "Keep this draft"
    );

    await tabFocus(other, false);
    await tabFocus(page, true);
    await other.waitForFunction(
        async () => !(await navigator.locks.query()).pending.length
    );

    await page.evaluate(() => window.allowWrites());
    await exactButton(page, "Retry").click();
    await page.getByText("Saved on this device", { exact: true }).waitFor();

    await tabFocus(page, false);
    await tabFocus(other, true);

    await other.getByLabel("Note body").getByText("Keep this draft").waitFor();
});

test("an edit during navigation survives a failed commit until explicitly discarded", async (t) => {
    const { page } = await workspace(t);

    await createNote(page, "First");
    await typeNote(page, "original");
    await createNote(page, "Second");

    await page
        .locator(".recent-nav")
        .getByRole("button", { name: "First" })
        .click();

    await page.getByLabel("Note body").getByText("original").waitFor();

    // Exercise the interval between requesting the next file and receiving its bytes.
    await page.evaluate(() => {
        const get = IDBObjectStore.prototype.get;

        IDBObjectStore.prototype.get = function (...args) {
            const request = get.apply(this, args);

            if (this.name === "bytes") {
                IDBObjectStore.prototype.get = get;

                queueMicrotask(() => {
                    document.querySelector(".cm-content").focus();
                    document.execCommand("insertText", false, "late edit ");
                });
            }

            return request;
        };

        const put = IDBObjectStore.prototype.put;

        IDBObjectStore.prototype.put = function (...args) {
            const request = put.apply(this, args);
            if (this.name === "bytes")
                request.addEventListener("success", () =>
                    this.transaction.abort()
                );

            return request;
        };
    });

    await page
        .locator(".recent-nav")
        .getByRole("button", { name: "Second" })
        .click();

    await page.getByRole("button", { name: "Discard draft" }).waitFor();
    assert.match(await page.getByLabel("Note body").innerText(), /late edit/u);

    await page.getByRole("button", { name: "Discard draft" }).click();
    await page
        .getByRole("button", { name: "Discard draft" })
        .waitFor({ state: "hidden" });

    assert.equal(await page.getByLabel("Note body").innerText(), "original");

    await page
        .locator(".recent-nav")
        .getByRole("button", { name: "Second" })
        .click();

    await page.getByRole("heading", { name: "Second", exact: true }).waitFor();
});
