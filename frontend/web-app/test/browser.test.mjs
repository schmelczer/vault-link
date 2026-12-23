import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer } from "node:http";
import {
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rm,
    writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, webkit } from "playwright";

let browser;
const root = new URL("../dist/", import.meta.url);
const assets = new Map();

const mime = {
    ".html": "text/html",
    ".js": "application/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".webmanifest": "application/manifest+json"
};

before(async () => {
    for (const name of await readdir(root, { recursive: true })) {
        if (extname(name))
            assets.set("/" + name, await readFile(new URL(name, root)));
    }

    browser =
        process.env.VAULTLINK_TEST_BROWSER === "webkit"
            ? await webkit.launch()
            : await chromium.launch({
                  executablePath: process.env.CHROMIUM_PATH
              });
});

after(() => browser?.close());

async function listen(server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    return server.address().port;
}

const exactButton = (container, name) => container.getByRole("button", { name, exact: true });

async function workspace(t, unavailable = () => false, contextOptions = {}) {
    const web = createServer((req, res) => {
        const path = new URL(req.url, "http://localhost").pathname;
        const name = path === "/" ? "/index.html" : path;
        const bytes = assets.get(name);

        if (!bytes || unavailable(name)) return res.writeHead(404).end();

        res.writeHead(200, {
            "Content-Type": mime[extname(name)] ?? "application/octet-stream"
        }).end(bytes);
    });

    const port = await listen(web);
    const context = await browser.newContext(contextOptions);
    t.after(async () => {
        await context.close();
        web.closeAllConnections();

        await new Promise((resolve) => web.close(resolve));
    });

    const page = await context.newPage();
    page.setDefaultTimeout(10_000);

    await page.goto("http://127.0.0.1:" + port);
    await page.getByLabel("Filter files and folders").waitFor();

    return { page, context };
}

async function createNote(page, name) {
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await page.getByLabel("Note name").fill(name);
    await page
        .getByRole("button", { name: "Create note", exact: true })
        .click();
    await page.getByRole("heading", { name, exact: true }).waitFor();
    await page.getByLabel("Note body").waitFor();
}

const syncedLabel = "Saved on this device and synced to the server";

async function typeNote(page, text, savedLabel = "Saved on this device") {
    await page.getByLabel("Note body").focus();
    await page.keyboard.insertText(text);
    await page.getByText(savedLabel, { exact: true }).waitFor();
}

// Headless Chromium and WebKit report every page as focused, even after
// bringToFront(). Keep the real cross-tab messaging, locks and storage.
async function tabFocus(page, focused) {
    await page.evaluate((active) => {
        Object.defineProperty(document, "hasFocus", {
            configurable: true,
            value: () => active
        });

        window.dispatchEvent(new Event(active ? "focus" : "blur"));
    }, focused);
}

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
    assert.equal(await page.getByLabel("Note body").innerText(), "Second edit. First edit");

    await page.keyboard.insertText("!");

    await page.getByLabel("Note body").getByText(/First edit!/u).waitFor();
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
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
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

    await page.getByRole("dialog", { name: "Workspace paused" }).waitFor({ state: "hidden" });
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

    await other.getByRole("status").filter({ hasText: /other tab couldn’t save/u }).waitFor();
    assert.equal(await other.getByLabel("Note body").count(), 0);
    assert.equal(await page.getByLabel("Note body").innerText(), "Keep this draft");

    await tabFocus(other, false);
    await tabFocus(page, true);
    await other.waitForFunction(async () => !(await navigator.locks.query()).pending.length);

    await page.evaluate(() => window.allowWrites());
    await exactButton(page, "Retry").click();
    await page.getByText("Saved on this device", { exact: true }).waitFor();

    await tabFocus(page, false);
    await tabFocus(other, true);

    await other.getByLabel("Note body").getByText("Keep this draft").waitFor();
});

test("a backdrop click or tap dismisses the popup without activating the page behind it", async (t) => {
    const { page } = await workspace(t, undefined, { hasTouch: true });

    await createNote(page, "History");

    const dialog = page.getByRole("dialog");

    for (const name of ["File history", "Workspace settings"]) {
        await page.getByRole("button", { name, exact: true }).click();
        const box = await dialog.boundingBox();

        assert.ok(box);

        const inside = { x: box.x + 8, y: box.y + 8 };
        await page.mouse.click(inside.x, inside.y);

        assert.ok(await dialog.isVisible());

        await page.mouse.down();
        await page.mouse.move(4, 4);
        await page.mouse.up();

        assert.ok(await dialog.isVisible());

        if (name === "File history") await page.mouse.click(4, 4);
        else await page.touchscreen.tap(4, 4);

        await dialog.waitFor({ state: "hidden" });
        await page.getByRole("heading", { name: "History", exact: true }).waitFor();
    }
});

test("the note footer follows long notes and fills the window for short notes", async (t) => {
    const { page } = await workspace(t);

    await createNote(page, "Footer layout");

    const footer = page.locator(".editor-foot");
    const scroller = page.locator(".main-scroll");
    const viewports = [
        { width: 1440, height: 900 },
        { width: 1024, height: 480 },
        { width: 390, height: 844 }
    ];

    async function assertFooterAtBottom(height) {
        const box = await footer.boundingBox();
        assert.ok(box && Math.abs(box.y + box.height - height) <= 1);
    }

    await typeNote(page, "A short note");

    for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        assert.ok(await scroller.evaluate((el) => el.scrollHeight <= el.clientHeight));

        await assertFooterAtBottom(viewport.height);
    }

    await typeNote(page, " More text".repeat(450));
    await footer.getByText("903 words").waitFor();

    for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        await scroller.evaluate((el) => el.scrollTo(0, 0));

        const box = await footer.boundingBox();
        assert.ok(box && box.y >= viewport.height);

        await scroller.evaluate((el) => el.scrollTo(0, el.scrollHeight));
        assert.ok(await scroller.evaluate((el) => el.scrollTop > 0));

        await assertFooterAtBottom(viewport.height);
    }
});

test("Enter continues a list and exits an empty second item without inserting a blank line", async (t) => {
    const { page } = await workspace(t);

    await createNote(page, "List");
    await page.getByRole("button", { name: "Bulleted list" }).click();
    await page.keyboard.insertText("First item");

    const lines = page.getByLabel("Note body").locator(".cm-line");

    await page.keyboard.press("Enter");
    assert.deepEqual(await lines.allTextContents(), ["- First item", "- "]);

    await page.keyboard.press("Enter");
    await page.keyboard.insertText("Next paragraph");

    assert.deepEqual(await lines.allTextContents(), [
        "- First item",
        "Next paragraph"
    ]);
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

async function syncServer(t, additionalUsers = []) {
    const directory = await mkdtemp(join(tmpdir(), "vaultlink-browser-"));
    const reserve = createServer();

    const port = await listen(reserve);

    await new Promise((resolve) => reserve.close(resolve));

    const config = join(directory, "config.yml");
    const token = crypto.randomUUID();

    await writeFile(
        config,
        [
            "server:",
            "  host: 127.0.0.1",
            "  port: " + port,
            "database:",
            "  databases_directory_path: databases",
            "users:",
            "- name: browser-test",
            "  token: " + token,
            ...additionalUsers.flatMap(({ name, token }) => [
                "- name: " + name, "  token: " + token
            ])
        ].join("\n")
    );

    const executable = new URL(
        "../../../sync-server/target/debug/sync_server",
        import.meta.url
    );
    const child = spawn(executable.pathname, [config], {
        cwd: directory,
        stdio: "ignore"
    });
    const exit = once(child, "exit");
    t.after(async () => {
        child.kill();
        await exit;
        await rm(directory, { recursive: true, force: true });
    });

    const url = "http://127.0.0.1:" + port;
    const headers = { Authorization: "Bearer " + token };

    async function snapshot() {
        const res = await fetch(url + "/vaults/default/vault-snapshot", {
            headers
        });

        assert.ok(res.ok);
        return res.json();
    }

    for (let i = 0; ; i++) {
        try {
            await snapshot();
            break;
        } catch (e) {
            if (i >= 100) throw e;

            await delay(50);
        }
    }

    async function publish(id, path, text) {
        const state = await snapshot();

        const metadata = {
            requestId: crypto.randomUUID(),
            deviceId: "fixture",
            baseStateTag: state.stateTag,
            parentVersionId:
                state.documents.find((doc) => doc.documentId === id)
                    ?.version ?? null,
            path
        };

        const form = new FormData();
        const hash = await crypto.subtle.digest("SHA-256", Buffer.from(text));

        form.set("metadata", JSON.stringify(metadata));
        form.set("sha256", Buffer.from(hash).toString("hex"));
        form.set("file", new Blob([text]), "file");

        const response = await fetch(url + "/vaults/default/documents/" + id, {
            method: "PUT",
            headers,
            body: form
        });

        assert.equal((await response.json()).type, "Accepted");
    }

    async function connect(page, accessToken = token) {
        await page.getByRole("button", { name: "Workspace settings" }).click();
        await page.getByLabel("Server URL").fill(url);
        await page.getByLabel("Access token").fill(accessToken);
        await page.getByRole("button", { name: "Connect vault" }).click();
        await page.getByText("Up to date", { exact: true }).waitFor();
    }

    return { snapshot, publish, connect, url, headers };
}

async function until(read) {
    for (let i = 0; i < 150; i++) {
        const value = await read();
        if (value) return value;

        await delay(60);
    }

    assert.fail("Timed out waiting for the server to converge");
}

test("the editor shows other users and devices selecting the same note", async (t) => {
    const token = crypto.randomUUID();
    const server = await syncServer(t, [{ name: "Taylor", token }]);

    await server.publish(crypto.randomUUID(), "Shared.md", "First\r\nSecond line");
    await server.publish(crypto.randomUUID(), "Other.md", "Another note");

    const { page: reader } = await workspace(t);
    const { page: laptop } = await workspace(t);
    const { page: guest } = await workspace(t);

    const open = (page, name) =>
        page.locator(".recent-nav").getByRole("button", { name, exact: true }).click();

    await server.connect(laptop);
    await open(laptop, "Shared");

    const body = laptop.getByLabel("Note body");
    await body.focus();
    await body.press("ArrowDown");
    await body.press("Home");
    await body.press("Shift+ArrowRight");
    await body.press("Shift+ArrowRight");

    await server.connect(guest, token);
    await open(guest, "Shared");
    await server.connect(reader);
    await open(reader, "Shared");

    const sameUser = reader.getByRole("img", { name: /^browser-test ·/u });
    const otherUser = reader.getByRole("img", { name: /^Taylor ·/u });

    await sameUser.waitFor();
    await otherUser.waitFor();

    assert.equal(await reader.locator(".remote-selection").innerText(), "Se");

    // The reader and laptop use the same account but identify each other's device.
    const readerCaret = laptop.getByRole("img", { name: /^browser-test ·/u });
    await readerCaret.waitFor();

    assert.notEqual(await readerCaret.getAttribute("aria-label"), await sameUser.getAttribute("aria-label"));

    await body.press("ArrowRight");
    await reader.locator(".remote-selection").waitFor({ state: "detached" });

    const beforeCaret = () => sameUser.evaluate((el) => {
        // CodeMirror can replace the caret between Playwright locating it and
        // this callback running. Retry with the current widget on the next poll.
        const line = el.closest(".cm-line");
        if (!el.isConnected || !line) return null;

        const preceding = document.createRange();
        preceding.selectNodeContents(line);
        preceding.setEndBefore(el);

        return preceding.toString();
    });

    await until(async () => await beforeCaret() === "Se");

    await laptop.keyboard.insertText("-");
    await until(async () => await beforeCaret() === "Se-");

    await open(laptop, "Other");
    await sameUser.waitFor({ state: "detached" });
    await otherUser.waitFor();

    await guest.close();
    await otherUser.waitFor({ state: "detached" });
});

test("file history follows a rename and restoring an older page appends an attributed edit", async (t) => {
    const token = crypto.randomUUID();
    const server = await syncServer(t, [{ name: "Taylor", token }]);
    const id = crypto.randomUUID();
    const original = "First draft\r\nSecond line";

    await server.publish(id, "Draft.md", original);

    for (let i = 1; i <= 20; i++) {
        await server.publish(id, "Draft.md", "Edit " + i);
    }

    const url = `${server.url}/vaults/default/documents/${id}`;
    const history = async () => (await fetch(url + "/history?page_size=256", { headers: server.headers })).json();

    const previous = await history();
    const oldest = previous.at(-1).vaultUpdateId;

    const { page } = await workspace(t);

    await server.connect(page, token);
    await page.locator(".recent-nav").getByRole("button", { name: "Draft", exact: true }).click();
    await page.getByText(/Last edited by browser-test/u).waitFor();

    await page.getByRole("heading", { name: "Draft", exact: true }).click();
    await page.getByLabel("File name").fill("Renamed");
    await page.getByLabel("File name").press("Enter");

    await until(async () => (await server.snapshot()).documents[0]?.path === "Renamed.md");

    await page.getByRole("button", { name: "File history" }).click();

    const versions = page.getByRole("list", { name: "File versions" }).getByRole("listitem");
    const diff = page.getByLabel("Compact diff", { exact: true });

    await versions.last().getByRole("button", { name: /Show changes/u }).click();
    await diff.waitFor();

    assert.match(await diff.textContent(), /-First draft␍\n-Second line/u);
    assert.match(await diff.textContent(), /\+Edit 1\n/u);

    await page.getByRole("button", { name: "Load older versions" }).click();

    const restore = page.getByRole("button", { name: `Restore version ${oldest}`, exact: true });
    await restore.waitFor();

    assert.equal(await versions.count(), previous.length);

    await versions.last().getByRole("button", { name: /Show changes/u }).click();
    await page.getByText("File created", { exact: true }).waitFor();
    await diff.waitFor();

    assert.match(await diff.textContent(), /\+First draft␍\n\+Second line/u);

    await restore.click();
    await versions.first().getByText("Taylor", { exact: true }).waitFor();

    await versions.first().getByRole("button", { name: /Show changes/u }).click();
    await diff.waitFor();

    assert.match(await diff.textContent(), /-Edit 20/u);
    assert.match(await diff.textContent(), /\+First draft/u);

    await page.getByRole("button", { name: "Close dialog" }).click();
    await page.getByLabel("Note body").getByText("First draft", { exact: true }).waitFor();
    await page.getByText(/Last edited by Taylor/u).waitFor();

    const [restored, ...older] = await history();

    assert.deepEqual(older, previous);
    assert.equal(restored.userId, "Taylor");
    assert.ok(restored.vaultUpdateId > previous[0].vaultUpdateId);

    const content = await fetch(url + `/versions/${restored.vaultUpdateId}/content?baseStateTag=${encodeURIComponent(restored.stateTag)}`, { headers: server.headers });
    assert.equal(await content.text(), original);
});

test("restoring binary content preserves the bytes and rejects a concurrent edit", async (t) => {
    const server = await syncServer(t);
    const id = crypto.randomUUID();
    const original = Buffer.from([0, 255, 128, 13, 10]);

    await server.publish(id, "Archive.bin", original);

    const first = (await server.snapshot()).documents[0].contentVersion;

    await server.publish(id, "Archive.bin", Buffer.from([1, 2]));

    const { page } = await workspace(t, undefined, { serviceWorkers: "block" });

    await server.connect(page);
    await page.locator(".recent-nav").getByRole("button", { name: "Archive", exact: true }).click();
    await page.getByRole("button", { name: "File history" }).click();

    const url = `${server.url}/vaults/default/documents/${id}`;
    const restore = page.getByRole("button", { name: `Restore version ${first}`, exact: true });
    const contentUrl = `${url}/versions/${first}/content?*`;

    await page.route(contentUrl, (route) => route.abort(), { times: 1 });
    await page.getByRole("button", { name: /Show changes/u }).first().click();
    await page.getByRole("button", { name: "Retry comparison" }).click();
    await page.getByText(/Binary content · 5 B → 2 B/u).waitFor();

    assert.match(await page.getByLabel("Compact diff").textContent(), /-00 ff 80 0d 0a\n\+01 02/u);

    await page.route(url, async (route) => {
        await server.publish(id, "Archive.bin", Buffer.from([3]));
        await route.continue();
    }, { times: 1 });

    await restore.click();
    await page.getByRole("alert").filter({ hasText: "The file changed" }).waitFor();

    const history = await fetch(url + "/history?page_size=256", { headers: server.headers });

    assert.equal((await history.json()).length, 3);

    const held = Promise.withResolvers();
    const release = Promise.withResolvers();

    await page.route(url, async (route) => {
        held.resolve();
        await release.promise;
        await route.continue();
    }, { times: 1 });

    try {
        await restore.click();
        await held.promise;
        await page.mouse.click(4, 4);
        await page.getByRole("dialog").waitFor({ state: "hidden" });
    } finally {
        release.resolve();
    }

    await page.locator(".doc-info").getByText(/5 B/u).waitFor();
    await page.getByRole("button", { name: "File history" }).click();
    await page.getByRole("list", { name: "File versions" }).waitFor();

    await page.getByRole("button", { name: "Close dialog" }).click();

    const downloadEvent = page.waitForEvent("download");

    await page.getByRole("button", { name: "Download file", exact: true }).click();
    const download = await downloadEvent;

    assert.deepEqual(await readFile(await download.path()), original);
});

test("the note footer confirms both saves only after the server accepts the edit", async (t) => {
    const server = await syncServer(t);
    const { page, context } = await workspace(t, undefined, {
        serviceWorkers: "block"
    });

    await createNote(page, "Status");

    const footer = page.locator(".editor-foot");
    const synced = footer.getByText(syncedLabel, { exact: true });
    const historyButton = page.getByRole("button", { name: "File history" });
    const close = page.getByRole("button", { name: "Close dialog" });

    await footer.getByText("Saved on this device", { exact: true }).waitFor();
    await historyButton.click();
    await page.getByText("Connect this workspace to a sync server to see file history.").waitFor();

    await close.click();
    await server.connect(page);
    await synced.waitFor();

    await typeNote(page, "First edit", syncedLabel);

    const { documentId, version } = (await server.snapshot()).documents.find(
        (doc) => doc.path === "Status.md"
    );
    const url = `${server.url}/vaults/default/documents/${documentId}`;
    const release = Promise.withResolvers();
    const held = Promise.withResolvers();

    await page.route(url, async (route) => {
        if (route.request().method() === "PUT") {
            held.resolve();
            await release.promise;
        }

        await route.continue();
    });

    try {
        await Promise.all([
            held.promise,
            typeNote(page, "online edit", "Saved on this device · Sync pending")
        ]);

        assert.equal(await synced.count(), 0);

        await historyButton.click();

        const restore = page.getByRole("button", { name: /^Restore version/u }).first();
        await restore.waitFor();

        assert.ok(await restore.isDisabled());

        await close.click();
    } finally {
        release.resolve();
    }

    await synced.waitFor();

    assert.ok(
        (await server.snapshot()).documents.find(
            (doc) => doc.documentId === documentId
        ).version > version
    );

    await context.setOffline(true);
    await typeNote(page, " offline edit", "Saved on this device · Offline");
    await page.getByText(/Last edited by browser-test/u).waitFor();

    await historyButton.click();
    await page.getByText("Reconnect to the server to see file history.").waitFor();

    await close.click();
    await context.setOffline(false);
    await synced.waitFor();
});

test("sync retains identity across an empty rename and adopts incoming line endings", async (t) => {
    const server = await syncServer(t);
    const id = crypto.randomUUID();

    await server.publish(id, "Eol.md", "alpha\r\nbeta");

    const { page } = await workspace(t);

    await createNote(page, "Empty");
    await server.connect(page);

    async function openBoundSettings() {
        const dialog = page.getByRole("dialog", { name: "Workspace settings" });

        await exactButton(page, "Workspace settings").click();
        await dialog.waitFor();

        assert.equal(await dialog.getByLabel("Server URL").count(), 0);
        assert.equal(await dialog.getByLabel("Vault name").count(), 0);
        assert.ok(await dialog.getByText(server.url, { exact: true }).isVisible());
        assert.ok(await dialog.getByText("default", { exact: true }).isVisible());
        assert.ok(await dialog.getByLabel("Access token").isEditable());
    }

    const before = (await server.snapshot()).documents.find(
        (doc) => doc.path === "Empty.md"
    );
    const path = page.getByRole("textbox", { name: "File path" });
    const name = page.getByRole("textbox", { name: "File name" });

    await page
        .getByRole("treeitem", { name: "Empty", exact: true })
        .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rename" }).click();

    assert.equal(await path.inputValue(), "Empty");

    await path.fill("Folder/Renamed");
    await path.press("Enter");

    const renamed = await until(async () =>
        (await server.snapshot()).documents.find(
            (doc) => doc.path === "Folder/Renamed.md"
        )
    );

    assert.equal(renamed.documentId, before.documentId);

    await openBoundSettings();
    await page.getByRole("button", { name: "Pause sync" }).click();
    await page.getByText("Local only", { exact: true }).waitFor();

    await typeNote(page, "edited while paused");
    await page.getByRole("heading", { name: "Renamed", exact: true }).click();

    assert.equal(await name.inputValue(), "Renamed");

    await name.fill("After restart");
    await name.press("Tab");

    await page
        .getByRole("heading", { name: "After restart", exact: true })
        .getByRole("button")
        .waitFor();

    await page.reload();

    await page
        .getByLabel("Note body")
        .getByText("edited while paused")
        .waitFor();

    await openBoundSettings();
    await page.getByRole("button", { name: "Connect vault" }).click();

    const afterRestart = await until(async () =>
        (await server.snapshot()).documents.find(
            (doc) => doc.path === "Folder/After restart.md"
        )
    );

    assert.equal(afterRestart.documentId, before.documentId);

    await page
        .locator(".recent-nav")
        .getByRole("button", { name: "Eol" })
        .click();

    await page
        .getByLabel("Note body")
        .getByText("alpha", { exact: true })
        .waitFor();

    await server.publish(id, "Eol.md", "remote\nbeta");

    await page
        .getByLabel("Note body")
        .getByText("remote", { exact: true })
        .waitFor();

    await typeNote(page, "extra", syncedLabel);

    const updated = await until(async () => {
        const snapshot = await server.snapshot();
        const doc = snapshot.documents.find((doc) => doc.documentId === id);

        const response = await fetch(
            server.url +
                "/vaults/default/documents/" +
                id +
                "/versions/" +
                doc.contentVersion +
                "/content?baseStateTag=" + encodeURIComponent(snapshot.stateTag),
            { headers: server.headers }
        );

        const value = await response.text();
        return value.includes("extra") && value;
    });

    assert.ok(updated.includes("\n") && !updated.includes("\r"));
});

test("a quota-blocked download allows an independent upload and resumes after space is available", async (t) => {
    const server = await syncServer(t);
    await server.publish(crypto.randomUUID(), "archive.bin", "remote content");

    const { page, context } = await workspace(t);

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
    await page.getByRole("alert").filter({ hasText: "archive.bin" }).waitFor();
    await page.getByRole("dialog").getByText(/Pending downloads/u).waitFor();

    await exactButton(page,"Close dialog").click();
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

test("dropping an existing file cannot insert its raw body into the current note", async (t) => {
    const { page } = await workspace(t);

    await createNote(page, "Target");
    await typeNote(page, "original");

    async function drop() {
        await page.getByLabel("Note body").evaluate((el) => {
            const dataTransfer = new DataTransfer();

            dataTransfer.items.add(
                new File(["raw attachment"], "example.txt", {
                    type: "text/plain"
                })
            );

            el.dispatchEvent(
                new DragEvent("drop", {
                    bubbles: true,
                    cancelable: true,
                    dataTransfer
                })
            );
        });
    }

    await drop();

    await page
        .locator(".linked")
        .getByRole("button", { name: "example", exact: true })
        .waitFor();

    await drop();

    await page
        .getByRole("status")
        .filter({ hasText: "already exists" })
        .waitFor();

    assert.doesNotMatch(
        await page.getByLabel("Note body").innerText(),
        /raw attachment/u
    );
});

test("importing a folder preserves paths and opens its referenced attachment", async (t) => {
    const parent = await mkdtemp(join(tmpdir(), "vaultlink-import-"));
    t.after(() => rm(parent, { recursive: true, force: true }));

    const folder = join(parent, "Journal");
    await mkdir(join(folder, "Media"), { recursive: true });
    await writeFile(join(folder, "Trip.md"), "[receipt](Media/receipt.BIN)");
    await writeFile(join(folder, "Media", "receipt.BIN"), "receipt contents");
    await writeFile(join(folder, "Media", "duplicate.BIN"), "other contents");

    const { page } = await workspace(t);
    const chooser = page.waitForEvent("filechooser");

    await page.getByRole("button", { name: "Import folder" }).click();
    await (await chooser).setFiles(folder);

    await page
        .locator(".recent-nav")
        .getByRole("button", { name: "Trip", exact: true })
        .click();

    await page
        .locator(".linked")
        .getByRole("button", { name: "receipt" })
        .click();

    await page.getByRole("heading", { name: "receipt" }).waitFor();

    assert.match(
        await page.locator(".breadcrumbs").innerText(),
        /Journal\s*Media/u
    );

    const title = page.getByRole("heading", {
        name: "receipt",
        exact: true
    });
    const name = page.getByRole("textbox", { name: "File name" });

    await title.click();

    assert.equal(await name.inputValue(), "receipt");
    assert.doesNotMatch(await page.locator("body").innerText(), /\.bin\b/iu);

    await name.fill("Other/receipt");
    await name.press("Enter");

    await page.getByRole("alert").filter({ hasText: "slash" }).waitFor();

    await name.fill("duplicate");
    await name.press("Enter");

    await page.getByRole("alert").filter({ hasText: "conflicts" }).waitFor();

    await name.press("Escape");
    await title.getByRole("button").press("Enter");
    await page.keyboard.insertText("invoice.v2");

    assert.equal(await name.inputValue(), "invoice.v2");

    await name.press("Enter");

    await page
        .getByRole("heading", { name: "invoice.v2", exact: true })
        .waitFor();
    await exactButton(page.locator(".breadcrumbs"), "Media").waitFor();

    const downloaded = page.waitForEvent("download");

    await page
        .getByRole("button", { name: "Download file", exact: true })
        .click();

    assert.equal((await downloaded).suggestedFilename(), "invoice.v2.BIN");

    await page.goBack();

    await page
        .locator(".linked")
        .getByRole("button", { name: "invoice.v2" })
        .waitFor();
});

test("the file browser and link picker can reach files beyond the first page", async (t) => {
    const { page } = await workspace(t);

    // The local database can finish between two Playwright polls.
    await page.evaluate(() => {
        window.importProgress = [];

        const observer = new MutationObserver(() => {
            const bar = document.querySelector("progress");
            if (bar) window.importProgress.push([bar.value, bar.max]);
            else if (window.importProgress.length) observer.disconnect();
        });

        observer.observe(document.body, { subtree: true, childList: true, attributes: true });
    });

    const files = Array.from({ length: 105 }, (_, i) => ({
        name: "attachment-" + String(i).padStart(3, "0") + ".bin",
        mimeType: "application/octet-stream",
        buffer: Buffer.from([i])
    }));

    await page
        .locator('input[type="file"]:not([webkitdirectory])')
        .setInputFiles(files);

    const main = page.getByRole("main");
    await main.getByRole("button", { name: "Show more items" }).waitFor();

    assert.equal(await main.locator(".file-row").count(), 100);

    await main.getByRole("button", { name: "Show more items" }).click();

    await main
        .locator(".file-row")
        .filter({ hasText: "attachment-104" })
        .waitFor();

    assert.equal(await main.locator(".file-row").count(), 105);
    assert.ok(await page.evaluate(() =>
        window.importProgress.some(([done, total]) => done === 100 && total === 105)
    ));
    assert.equal(await page.getByRole("progressbar").count(), 0);

    const tree = page.getByRole("tree");
    assert.equal(await tree.getByRole("treeitem").count(), 100);

    await page.getByRole("button", { name: "Show more in tree" }).click();
    await tree.getByRole("treeitem", { name: "attachment-104" }).waitFor();

    assert.equal(await tree.getByRole("treeitem").count(), 105);

    await main.getByLabel("Filter files and folders").fill("attachment-000");
    assert.equal(await main.locator(".file-row").count(), 1);

    await createNote(page, "References");
    await page.getByRole("button", { name: "Link a file" }).click();

    const dialog = page.getByRole("dialog");
    assert.equal(await dialog.locator(".file-row").count(), 50);

    const search = dialog.getByLabel("Search files and note text");
    await search.fill("attachment-000");
    await search.press("Enter");

    await page
        .locator(".linked")
        .getByRole("button", { name: "attachment-000" })
        .waitFor();
});

test("resizing an open mobile drawer restores desktop focus and a bookmark reopens its note", async (t) => {
    const { page } = await workspace(t);

    await createNote(page, "Bookmarked");

    const bookmark = page.url();
    assert.match(new URL(bookmark).hash, /^#file=/u);

    await page.setViewportSize({ width: 390, height: 780 });
    await page.getByRole("button", { name: "Toggle navigation" }).click();
    await page.locator("main[inert]").waitFor();

    await page.setViewportSize({ width: 1100, height: 780 });
    await page.locator("main[inert]").waitFor({ state: "detached" });
    await exactButton(page, "VaultLink").click();
    await page.goto(bookmark);
    await page
        .getByRole("heading", { name: "Bookmarked", exact: true })
        .waitFor();
});

test("folders organize notes and attachments together and sync moves and deletions", async (t) => {
    const server = await syncServer(t);
    const { page } = await workspace(t, undefined, {
        viewport: { width: 320, height: 780 }
    });
    const main = page.getByRole("main");
    const dialog = page.getByRole("dialog");

    assert.ok(
        await main
            .locator(".main-scroll")
            .evaluate((el) => el.scrollWidth <= el.clientWidth)
    );

    await main.getByRole("button", { name: "New folder" }).click();
    await dialog.getByLabel("Folder name").fill("Trips");
    await dialog.getByRole("button", { name: "Create folder" }).click();
    await main.getByRole("heading", { name: "Trips", exact: true }).waitFor();

    await page.reload();
    await main.getByRole("heading", { name: "Trips", exact: true }).waitFor();

    await main.getByRole("button", { name: "New note" }).click();
    await dialog.getByLabel("Note name").fill("Log");
    await dialog.getByRole("button", { name: "Create note" }).click();
    await main.getByRole("heading", { name: "Log", exact: true }).waitFor();

    await typeNote(page, "[map](map.bin)");

    assert.equal(await exactButton(main, "Go back").count(), 0);

    await main
        .getByRole("navigation", { name: "Folder path" })
        .getByRole("button", { name: "Trips", exact: true })
        .click();

    await main.getByRole("heading", { name: "Trips", exact: true }).waitFor();

    const chooser = page.waitForEvent("filechooser");

    await main.getByRole("button", { name: "Import files" }).click();

    await (
        await chooser
    ).setFiles({
        name: "map.bin",
        mimeType: "application/octet-stream",
        buffer: Buffer.from([0, 255])
    });

    await main.locator(".file-row").filter({ hasText: "map" }).waitFor();
    await main.locator(".file-row").filter({ hasText: "Log" }).waitFor();

    const map = main.locator(".file-row").filter({ hasText: "map" });
    const rootFolder = exactButton(main, "Workspace root");

    await map.dragTo(rootFolder);
    await map.waitFor({ state: "hidden" });
    await rootFolder.click();

    const trips = main.getByRole("button", { name: "Trips", exact: true });
    await map.dragTo(trips);
    await map.waitFor({ state: "hidden" });
    await server.connect(page);

    const before = await until(async () => {
        const files = (await server.snapshot()).documents.filter((doc) =>
            doc.path?.startsWith("Trips/")
        );

        return files.length === 2 && files;
    });

    await main.getByRole("button", { name: "Trips", exact: true }).click();
    await main.getByRole("button", { name: "Rename or move folder" }).click();
    await dialog.getByLabel("Folder name").fill("Travel");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await main.getByRole("heading", { name: "Travel", exact: true }).waitFor();

    await until(async () => {
        const docs = (await server.snapshot()).documents;

        return before.every((old) =>
            docs.some(
                (doc) =>
                    doc.documentId === old.documentId &&
                    doc.path === old.path.replace("Trips/", "Travel/")
            )
        );
    });

    await main.locator(".file-row").filter({ hasText: "Log" }).click();
    await main.locator(".linked").getByRole("button", { name: "map" }).click();
    await main.getByRole("heading", { name: "map", exact: true }).waitFor();

    await main.getByRole("button", { name: "Travel", exact: true }).click();
    await main.getByRole("button", { name: "Delete folder" }).click();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await main.getByRole("button", { name: "Delete folder" }).click();

    assert.match(await dialog.innerText(), /2\s+files/);

    await dialog.getByRole("button", { name: "Delete folder" }).click();
    await main
        .getByRole("heading", { name: "Your workspace is empty" })
        .waitFor();

    await until(
        async () => !(await server.snapshot()).documents.some((doc) => doc.path)
    );
});

test("Files shows the modification time and synced editor of the newest nested file", async (t) => {
    const token = crypto.randomUUID();
    const server = await syncServer(t, [{ name: "Taylor", token }]);
    const { page } = await workspace(t);
    const list = page.locator(".file-list");
    const projects = exactButton(list, "Projects");
    const drafts = exactButton(list, "Drafts");
    const overview = list.locator(".file-row").filter({ hasText: "Overview" });
    const plan = list.locator(".file-row").filter({ hasText: "Plan" });
    const modified = (row) => row.locator("time").getAttribute("datetime");

    await exactButton(page, "New folder").click();
    await page.getByLabel("Folder name").fill("Projects");
    await exactButton(page, "Create folder").click();
    await createNote(page, "Overview");
    await exactButton(page, "VaultLink").click();

    const original = await modified(projects);

    assert.ok(original);
    assert.doesNotMatch(await projects.innerText(), /Last edited by/u);

    await server.publish(crypto.randomUUID(), "Archive/Notes.md", "Older notes");
    await server.connect(page, token);
    await projects.getByText("Last edited by Taylor").waitFor();

    assert.equal(await modified(projects), original);

    await page.getByLabel("Sort files").selectOption("recent");
    await server.publish(crypto.randomUUID(), "Projects/Drafts/Plan.md", "New plan");
    await projects.getByText("Last edited by browser-test").waitFor();

    const latest = await modified(projects);

    assert.ok(Date.parse(latest) > Date.parse(original));
    assert.deepEqual(await list.locator("strong").allTextContents(), ["Projects", "Archive"]);

    await page.getByLabel("Filter files and folders").fill("Projects");

    assert.equal(await modified(projects), latest);

    await projects.click();

    assert.equal(await modified(drafts), latest);
    assert.equal(await modified(overview), original);

    await drafts.click();

    assert.equal(await modified(plan), latest);
    assert.match(await plan.innerText(), /Last edited by browser-test/u);
});

test("a folder lists subfolders, notes and linked imports together", async (t) => {
    const { page } = await workspace(t);
    const main = page.getByRole("main");
    const dialog = page.getByRole("dialog");

    async function newFolder(name) {
        await main.getByRole("button", { name: "New folder" }).click();
        await dialog.getByLabel("Folder name").fill(name);
        await dialog.getByRole("button", { name: "Create folder" }).click();
        await main.getByRole("heading", { name, exact: true }).waitFor();
    }

    await newFolder("Workshop");
    await newFolder("Archive");

    await main
        .getByRole("navigation", { name: "Folder path" })
        .getByRole("button", { name: "Workshop" })
        .click();

    await createNote(page, "Sketch");
    await page.getByRole("button", { name: "Link a file" }).click();

    const chooser = page.waitForEvent("filechooser");

    await dialog.getByRole("button", { name: "Import a file" }).click();

    await (
        await chooser
    ).setFiles({
        name: "sample.bin",
        mimeType: "application/octet-stream",
        buffer: Buffer.from([0, 255])
    });

    await main
        .locator(".linked")
        .getByRole("button", { name: "sample" })
        .waitFor();

    assert.match(
        await page.getByLabel("Note body").innerText(),
        /\(<sample\.bin>\)/u
    );

    await main.getByRole("button", { name: "Workshop", exact: true }).click();

    assert.deepEqual(await main.locator(".file-row strong").allTextContents(), [
        "Archive",
        "sample",
        "Sketch"
    ]);
    assert.equal(await exactButton(main, "Archive").locator("time").count(), 0);

    await createNote(page, "Index");
    await page.getByRole("button", { name: "Link a file" }).click();
    await dialog.getByLabel("Search files and note text").fill("Sketch");
    await dialog.getByRole("button", { name: /Sketch/u }).click();

    await main
        .locator(".linked")
        .getByRole("button", { name: "Sketch" })
        .click();

    await main.getByRole("heading", { name: "Sketch", exact: true }).waitFor();
});

test("the sidebar tree expands folders and opens notes and attachments on desktop and mobile", async (t) => {
    const { page } = await workspace(t);
    const main = page.getByRole("main");
    const tree = page.getByRole("tree", { name: "File tree" });
    const item = (name) => tree.getByRole("treeitem", { name, exact: true });
    const projects = item("Projects");
    const library = item("Library");
    const trail = main.getByRole("navigation", { name: "Folder path" });

    assert.equal(await tree.getByRole("treeitem").count(), 0);
    assert.equal(await trail.count(), 0);
    assert.equal(await page.title(), "VaultLink");

    await main.getByRole("button", { name: "New folder" }).click();
    await page.getByLabel("Folder name").fill("Projects/Library");
    await page.getByRole("button", { name: "Create folder" }).click();
    await tree
        .getByRole("treeitem", { name: "Library", selected: true })
        .waitFor();

    const chooser = page.waitForEvent("filechooser");

    await main.getByRole("button", { name: "Import files" }).click();

    await (
        await chooser
    ).setFiles([
        {
            name: "Outline.md",
            mimeType: "text/markdown",
            buffer: Buffer.from("Field notes")
        },
        {
            name: "Sample.bin",
            mimeType: "application/octet-stream",
            buffer: Buffer.from([0, 255])
        }
    ]);

    await item("Sample").waitFor();

    assert.equal(await projects.getAttribute("aria-level"), "1");
    assert.equal(await item("Outline").getAttribute("aria-level"), "3");
    assert.deepEqual(await trail.locator("button, h1").allTextContents(), ["Projects", "Library"]);
    assert.equal(await trail.locator("svg").count(), 1);

    await exactButton(page, "VaultLink").click();
    await trail.waitFor({ state: "hidden" });

    assert.equal(await projects.getAttribute("tabindex"), "0");

    await projects.getByTitle("Collapse folder").click();

    assert.equal(await projects.getAttribute("aria-expanded"), "false");
    assert.equal(await library.count(), 0);

    await projects.press("ArrowLeft");

    assert.ok(await projects.evaluate((el) => el === document.activeElement));

    await projects.press("ArrowRight");
    await library.waitFor();

    await projects.press("ArrowRight");
    assert.ok(await library.evaluate((el) => el === document.activeElement));

    await library.press("Enter");
    await main.getByRole("heading", { name: "Library", exact: true }).waitFor();

    await item("Outline").click();
    await page.getByLabel("Note body").getByText("Field notes").waitFor();

    await projects.getByTitle("Collapse folder").click();
    assert.equal(await item("Outline").count(), 0);

    await page.getByRole("heading", { name: "Outline", exact: true }).waitFor();

    await page.setViewportSize({ width: 390, height: 780 });
    await page.getByRole("button", { name: "Toggle navigation" }).click();
    await projects.getByTitle("Expand folder").click();
    await page.locator("main[inert]").waitFor();

    await item("Sample").click();
    await main.getByRole("heading", { name: "Sample", exact: true }).waitFor();
    await main.getByRole("button", { name: "Download file" }).waitFor();

    await page.reload();
    await main.getByRole("heading", { name: "Sample", exact: true }).waitFor();

    await page.getByRole("button", { name: "Toggle navigation" }).click();
    await tree
        .getByRole("treeitem", { name: "Sample", selected: true })
        .waitFor();

    assert.equal(await library.getAttribute("aria-expanded"), "true");
});

async function importFiles(page, files) {
    await page.locator('input[type="file"]:not([webkitdirectory])').setInputFiles(
        files.map(([name, body]) => ({
            name,
            mimeType: "application/octet-stream",
            buffer: Buffer.from(body)
        }))
    );
}

test("reconnecting after a case-only folder rename keeps linked files together on both devices", async (t) => {
    const server = await syncServer(t);
    const { page: first } = await workspace(t);
    const { page: second } = await workspace(t);

    await exactButton(first, "New folder").click();
    await first.getByLabel("Folder name").fill("Notes");
    await exactButton(first, "Create folder").click();
    await first.getByRole("heading", { name: "Notes", exact: true }).waitFor();

    await importFiles(first, [["A.md", "[B](B.md)"], ["B.md", "linked"]]);
    await first.getByRole("treeitem", { name: "B", exact: true }).waitFor();

    await server.connect(first);
    await exactButton(first, "Workspace settings").click();
    await exactButton(first, "Pause sync").click();
    await first.getByText("Local only", { exact: true }).waitFor();

    await server.connect(second);
    await exactButton(second.getByRole("main"), "Notes").click();
    await exactButton(second, "Rename or move folder").click();
    await second.getByLabel("Folder name").fill("notes");
    await exactButton(second, "Save").click();

    const paths = async () => (await server.snapshot()).documents.map((doc) => doc.path).sort();

    await until(async () => (await paths()).join() === "notes/A.md,notes/B.md");
    await exactButton(first, "Workspace settings").click();
    await exactButton(first, "Connect vault").click();
    await first.getByText("Up to date", { exact: true }).waitFor();

    for (const page of [first, second]) {
        await exactButton(page.locator(".recent-nav"), "A").click();
        await exactButton(page.locator(".linked"), "B").click();
        await page.getByLabel("Note body").getByText("linked").waitFor();
        await exactButton(page.locator(".breadcrumbs"), "notes").waitFor();
    }

    assert.deepEqual(await paths(), ["notes/A.md", "notes/B.md"]);
});

test("undo to the old base loads the remote revision and the next edit syncs", async (t) => {
    const server = await syncServer(t);
    const id = crypto.randomUUID();

    await server.publish(id, "Overlap.md", "before");

    const { page } = await workspace(t);

    await server.connect(page);
    await exactButton(page.locator(".recent-nav"), "Overlap").click();

    const body = page.getByLabel("Note body");
    await body.focus();

    // Type while the remote transaction is committing, before its refresh.
    await page.evaluate(() => {
        const put = IDBObjectStore.prototype.put;

        IDBObjectStore.prototype.put = function (...args) {
            const request = put.apply(this, args);

            if (this.name === "bytes" && args[1] !== "blob-support") {
                IDBObjectStore.prototype.put = put;
                queueMicrotask(() => document.execCommand("insertText", false, "draft"));
            }

            return request;
        };
    });

    await server.publish(id, "Overlap.md", "remote");
    await exactButton(page, "Discard draft").waitFor();

    assert.match(await body.innerText(), /draft/u);
    assert.equal(await page.locator(".sync-pill").innerText(), "Sync needs attention");

    await exactButton(page, "Undo").click();
    await page.getByText(syncedLabel, { exact: true }).waitFor();

    assert.equal(await body.innerText(), "remote");

    await body.focus();
    await page.keyboard.press("End");
    await page.keyboard.insertText("!");
    await page.getByText(syncedLabel, { exact: true }).waitFor();

    await page.reload();
    await body.getByText("remote!", { exact: true }).waitFor();
});

test("file and folder confirmation cannot delete unseen remote changes", async (t) => {
    const server = await syncServer(t);
    const id = crypto.randomUUID();

    await server.publish(id, "Old/A.md", "original");

    const { page } = await workspace(t);

    await server.connect(page);
    await exactButton(page.locator(".recent-nav"), "A").click();

    const dialog = page.getByRole("dialog");

    await exactButton(page, "Delete file").click();
    await server.publish(id, "Old/A.md", "new version");
    await page.locator(".cm-content").getByText("new version").waitFor();

    await exactButton(dialog, "Delete file").click();
    await dialog.getByRole("alert").filter({ hasText: "file changed" }).waitFor();

    await exactButton(dialog, "Cancel").click();
    await exactButton(page.locator(".breadcrumbs"), "Old").click();
    await exactButton(page, "Delete folder").click();
    await server.publish(crypto.randomUUID(), "Old/B.md", "new note");
    await page.locator(".file-list strong").filter({ hasText: /^B$/u }).waitFor();

    await exactButton(dialog, "Delete folder").click();
    await dialog.getByRole("alert").filter({ hasText: "folder changed" }).waitFor();

    await exactButton(dialog, "Cancel").click();
    assert.deepEqual((await server.snapshot()).documents.map((doc) => doc.path).sort(), ["Old/A.md", "Old/B.md"]);

    await exactButton(page.locator(".recent-nav"), "A").click();
    await exactButton(page, "Delete file").click();
    await exactButton(dialog, "Delete file").click();
    await until(async () => (await server.snapshot()).documents.length === 1);

    assert.equal((await server.snapshot()).documents[0].path, "Old/B.md");
});

test("pasting LF into a CRLF note preserves logical lines and the original separator", async (t) => {
    const { page } = await workspace(t);

    await importFiles(page, [["Lines.txt", "A\r\nB"]]);
    await exactButton(page.locator(".recent-nav"), "Lines").click();

    const body = page.getByLabel("Note body");
    await body.focus();
    await page.keyboard.press("End");

    await body.evaluate((element) => {
        const data = new DataTransfer();
        data.setData("text/plain", "1\n2");
        element.dispatchEvent(new ClipboardEvent("paste", {
            clipboardData: data, bubbles: true, cancelable: true
        }));
    });

    assert.deepEqual(await body.locator(".cm-line").allTextContents(), ["A1", "2", "B"]);

    await exactButton(page, "Heading").click();
    await page.getByText("Saved on this device", { exact: true }).waitFor();

    const download = page.waitForEvent("download");
    await exactButton(page, "Download").click();

    assert.equal(await readFile(await (await download).path(), "utf8"), "A1\r\n## 2\r\nB");
});

test("undecodable Markdown can be downloaded intact and import retries skip duplicates", async (t) => {
    const { page } = await workspace(t);
    const bytes = Buffer.from([255, 254, 0, 1]);

    await importFiles(page, [["Broken.md", bytes], ["Broken.md", "duplicate"], ["Other.md", "OK"]]);
    await page.getByRole("status").filter({ hasText: "already exists" }).waitFor();
    await page.getByRole("treeitem", { name: "Other", exact: true }).waitFor();

    await exactButton(page.locator(".recent-nav"), "Broken").click();
    await page.getByText(/invalid UTF-8/u).waitFor();

    const download = page.waitForEvent("download");
    await exactButton(page, "Download file").click();

    assert.deepEqual(await readFile(await (await download).path()), bytes);
});

test("a note text search opens the matching revision and reflects subsequent edits", async (t) => {
    const { page } = await workspace(t);
    const dialog = page.getByRole("dialog");
    const query = dialog.getByRole("textbox");

    await importFiles(page, [["Memo.md", "Buy tomatoes"]]);
    await page.getByRole("treeitem", { name: "Memo" }).waitFor();

    await page.locator(".searchbox").click();
    await query.fill("tomatoes");
    await dialog.getByText("Buy tomatoes").click();

    const body = page.getByLabel("Note body");
    await body.getByText("Buy tomatoes").waitFor();

    await body.focus();
    await page.keyboard.press("ControlOrMeta+a");
    await typeNote(page, "Buy carrots");
    await page.locator(".searchbox").click();
    await query.fill("tomatoes");

    await dialog.getByText("No matching files.").waitFor();

    await query.fill("carrots");

    await dialog.getByText("Buy carrots").waitFor();
});

test("workspace search opens empty folders, but link search only offers files", async (t) => {
    const { page } = await workspace(t);

    await exactButton(page, "New folder").click();
    await page.getByLabel("Folder name").fill("Projects/Empty");
    await exactButton(page, "Create folder").click();

    const main = page.getByRole("main");
    await main.getByRole("heading", { name: "Empty", exact: true }).waitFor();

    await exactButton(main, "Workspace root").click();
    await createNote(page, "Root");

    const input = page.getByRole("dialog").getByRole("textbox");

    await exactButton(page, "Link a file").click();
    await input.fill("empty");
    await page.getByText("No matching files.").waitFor();

    await exactButton(page, "Close dialog").click();
    await page.locator(".searchbox").click();
    await input.fill("empty");
    await page.getByRole("dialog").getByText("Empty", { exact: true }).waitFor();

    await input.press("Enter");
    await main.getByRole("heading", { name: "Empty", exact: true }).waitFor();

    assert.match(page.url(), /#folder=Projects%2FEmpty$/u);
});

test("the global sync status includes both the unsaved draft and locally queued edit", async (t) => {
    const server = await syncServer(t);
    await server.publish(crypto.randomUUID(), "Pending.md", "original");

    const { page } = await workspace(t);

    await server.connect(page);
    await exactButton(page.locator(".recent-nav"), "Pending").click();
    await page.getByText(syncedLabel, { exact: true }).waitFor();

    await page.getByLabel("Note body").focus();

    // Hold the two debounce callbacks independently of IndexedDB and network latency.
    await page.evaluate(() => {
        const schedule = window.setTimeout;
        const waiting = new Map();

        window.setTimeout = (callback, ms, ...args) => {
            if (ms === 120 || ms === 350) {
                waiting.set(ms, () => callback(...args));
                return -ms;
            }

            return schedule(callback, ms, ...args);
        };

        window.releaseTimer = (ms) => {
            if (ms === 350) window.setTimeout = schedule;

            waiting.get(ms)();
        };
    });

    await page.keyboard.insertText("local ");
    await page.getByText("Saving…", { exact: true }).waitFor();

    const pill = page.locator(".sync-pill");

    assert.equal(await pill.innerText(), "Sync pending");
    assert.match(await page.locator(".doc-info").innerText(), /Last edited by browser-test/u);

    await page.evaluate(() => window.releaseTimer(120));
    await page.getByText("Saved on this device · Sync pending", { exact: true }).waitFor();

    assert.equal(await pill.innerText(), "Sync pending");

    await page.evaluate(() => window.releaseTimer(350));
    await page.getByText(syncedLabel, { exact: true }).waitFor();

    assert.equal(await pill.innerText(), "Up to date");
});

test("task markers reveal their source inside the brackets and toggle outside", async (t) => {
    const { page } = await workspace(t);

    await createNote(page, "Tasks");
    await typeNote(page, "- [ ] test");

    const body = page.getByLabel("Note body");
    const box = body.getByRole("checkbox");

    await box.waitFor();
    await page.keyboard.press("Home");

    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight");

    await body.getByText("- [ ] test").waitFor();
    assert.equal(await box.count(), 0);

    await page.keyboard.press("Delete");
    await page.keyboard.insertText("x");
    await page.keyboard.press("ArrowRight");
    await box.waitFor();

    assert.ok(await box.isChecked());

    await box.click();
    assert.ok(!(await box.isChecked()));
});

test("Find uses the note toolbar style and supports keyboard navigation and replacement", async (t) => {
    const { page } = await workspace(t);

    await createNote(page, "Search");
    await typeNote(page, "one One stone");
    await exactButton(page, "Find in note").click();

    const find = page.getByRole("textbox", { name: "Find", exact: true });
    await find.fill("one");

    const panel = page.getByRole("search");
    await panel.getByText("3", { exact: true }).waitFor();

    await find.press("Enter");
    await panel.getByText("1 of 3").waitFor();

    await find.press("Shift+Enter");
    await panel.getByText("3 of 3").waitFor();

    await exactButton(panel, "Match case").click();
    await exactButton(panel, "Whole word").click();
    await panel.getByText("1", { exact: true }).waitFor();

    await exactButton(panel, "Toggle replace").click();
    await page.setViewportSize({ width: 320, height: 700 });
    await panel.getByRole("textbox", { name: "Replace" }).fill("two");

    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));

    await exactButton(panel, "Replace all").click();
    await page.getByLabel("Note body").getByText("two One stone").waitFor();

    await panel.getByRole("textbox", { name: "Replace" }).press("Escape");
    await panel.waitFor({state: "hidden"});
});

test("Markdown previews show code, wiki links and editable tables", async (t) => {
    const { page } = await workspace(t);

    const text = [
        "See [[Target]] and [[Target|reference]].", "",
        "```js", "const message = '[[Target]]'", "```", "",
        "| Tool | Price | Note |", "|---|---:|:---:|",
        "| **Item** | [£12](https://example.org/) | [[Target]] |",
        "| a \\| b || `code` |", "", "End"
    ].join("\n");

    await importFiles(page, [["Source.md", text], ["Target.md", "Hello"]]);

    const tree = page.getByRole("tree");
    await tree.getByRole("treeitem", {name: "Source"}).click();

    const body = page.getByLabel("Note body");
    const table = body.getByRole("table");

    await table.getByRole("columnheader", {name: "Price"}).waitFor();
    assert.equal(await table.locator("strong").innerText(), "Item");

    const price = table.getByRole("link", {name: "£12"});

    assert.equal(await price.getAttribute("href"), "https://example.org/");
    assert.equal(await price.evaluate(a => getComputedStyle(a.parentElement).textAlign), "right");
    assert.deepEqual(await table.locator("tr").last().locator("td").allTextContents(), ["a | b", "", "code"]);

    await body.locator(".code-keyword").getByText("const").waitFor();

    assert.equal(await body.locator(".md-fence a").count(), 0);
    assert.equal(await body.getByRole("link", {name: "Target"}).count(), 2);

    await page.setViewportSize({ width: 320, height: 780 });

    assert.ok(await page.locator(".main-scroll").evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await page.locator(".md-table").evaluate(el => el.scrollWidth > el.clientWidth));

    await table.getByText("Item").click();

    const cell = table.getByRole("textbox", { name: "Edit table cell" });
    assert.equal(await cell.inputValue(), "Item");

    await cell.pressSequentially("Edited Item");
    await cell.press("Tab");

    assert.equal(await cell.inputValue(), "£12");

    await cell.fill("£14");
    await cell.press("Enter");
    await table.locator("strong").getByText("Edited Item").waitFor();
    await table.getByRole("link", {name: "£14"}).waitFor();

    await body.getByRole("link", {name: "reference"}).click();
    await page.getByRole("heading", {name: "Target"}).waitFor();
    await page.getByLabel("Note body").getByText("Hello").waitFor();
});

test("the sidebar can expand and collapse all and drag an open file into another folder", async (t) => {
    const { page } = await workspace(t);

    await exactButton(page, "New folder").click();
    await page.getByLabel("Folder name").fill("A/Nested");
    await exactButton(page, "Create folder").click();

    const tree = page.getByRole("tree");
    const item = name => tree.getByRole("treeitem", { name, exact: true });
    const root = exactButton(page, "VaultLink");
    const trail = page.locator(".breadcrumbs");

    await root.click();
    await createNote(page, "Draft");
    await exactButton(page, "Collapse all folders").click();

    assert.equal(await tree.getByRole("treeitem").count(), 2);
    assert.equal(await item("Nested").count(), 0);
    assert.equal(await trail.innerText(), "Draft");
    assert.equal(await trail.locator("svg").count(), 0);

    await exactButton(page, "Expand all folders").click();
    await item("Nested").waitFor();

    await page.getByLabel("Note body").focus();
    await page.keyboard.insertText("In progress");
    await item("Draft").dragTo(item("Nested"));
    await trail.getByText("Nested").waitFor();

    await page.reload();
    await page.getByLabel("Note body").getByText("In progress").waitFor();

    await item("Draft").dragTo(root);
    await trail.getByText("Nested").waitFor({ state: "hidden" });

    assert.equal(await trail.innerText(), "Draft");
    assert.equal(await item("Draft").getAttribute("aria-level"), "1");
});

test("image thumbnails load in file lists, tree, recent files and search", async (t) => {
    const { page } = await workspace(t);

    await importFiles(page, [["Photo.png", await readFile(new URL("icon-192.png", root))]]);

    for (const scope of ["main", "[role=tree]", ".recent-nav"]) {
        await page.locator(scope + " .thumbnail img").evaluate(img => img.decode());
    }

    await page.locator(".searchbox").click();
    await page.locator("dialog .thumbnail img").evaluate(img => img.decode());
});

test("a photo fits the available space without scrolling or stretching", async (t) => {
    const { page } = await workspace(t);
    const portrait = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 1200;
        canvas.height = 1600;

        return canvas.toDataURL().split(",")[1];
    });

    await importFiles(page, [
        ["Portrait.png", Buffer.from(portrait, "base64")],
        ["Album.md", "![[Portrait.png]]"]
    ]);
    await page.getByRole("treeitem", { name: "Portrait" }).click();

    const photo = exactButton(page, "View full image").locator("img");
    await photo.evaluate((img) => img.decode());
    await page.getByRole("region", { name: "Backlinks" }).waitFor();

    for (const size of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
        { width: 844, height: 390 }
    ]) {
        await page.setViewportSize(size);

        const fits = await page.locator(".main-scroll").evaluate(
            (el) => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth
        );
        const box = await photo.boundingBox();
        const frame = await page.locator(".preview").boundingBox();

        assert.ok(fits, `Photo overflowed at ${size.width} × ${size.height}`);
        assert.ok(Math.abs(box.width - box.height * 0.75) <= 1);
        assert.ok(box.width >= frame.width * 0.85 || box.height >= frame.height * 0.85);
    }

    await exactButton(page, "Download file").waitFor();
    await photo.click();

    const dialog = page.getByRole("dialog", { name: "Image preview" });
    await dialog.getByRole("img").evaluate((img) => img.decode());

    assert.ok(await dialog.evaluate((el) => el.scrollHeight <= el.clientHeight));
});

test("the PDF frame fills the remaining workspace on desktop and mobile", async (t) => {
    const { page } = await workspace(t);
    const title = "A very long title ".repeat(5).trim();

    await importFiles(page, [[title + ".pdf", "%PDF-1.4\n%%EOF"]]);
    await page.getByRole("treeitem", { name: title }).click();

    const frame = page.locator(".pdf-viewer");
    await frame.waitFor();

    for (const size of [{width: 1440, height: 900}, {width: 375, height: 812}]) {
        await page.setViewportSize(size);

        const area = await page.locator(".main-scroll").boundingBox();
        const box = await frame.boundingBox();

        assert.ok(Math.abs(box.width - area.width) <= 1);
        assert.ok(box.height >= area.height * 0.8);
        assert.ok(Math.abs(box.y + box.height - size.height) <= 1);
    }

    await exactButton(page, "Download file").waitFor();
});

test("each breadcrumb edits one part of the open file's path and leaves siblings in place", async (t) => {
    const { page } = await workspace(t, undefined, { hasTouch: true });
    const trail = page.getByRole("navigation", { name: "Folder path" });
    const folder = trail.getByRole("textbox", { name: "Folder name" });
    const filename = trail.getByRole("textbox", { name: "File name" });
    const tree = page.getByRole("tree");

    await exactButton(page, "New folder").click();
    await page.getByLabel("Folder name").fill("Projects/Notes");
    await exactButton(page, "Create folder").click();
    await createNote(page, "Sibling");
    await createNote(page, "Draft.v1");
    await typeNote(page, "Keep this draft");

    const bookmark = page.url();

    await exactButton(trail, "Edit Projects in file path").click();

    assert.equal(await folder.inputValue(), "Projects");

    await folder.fill("Archive/Old");
    await folder.press("Enter");

    await page.getByRole("status").filter({ hasText: "slash" }).waitFor();

    await folder.fill("Archive");
    await exactButton(trail, "Edit Notes in file path").click();

    await exactButton(trail, "Archive").waitFor();
    assert.equal(await folder.inputValue(), "Notes");
    await tree.getByTitle("Archive/Notes/Draft.v1", { exact: true }).waitFor();

    await folder.fill("Travel");
    await folder.press("Enter");

    await exactButton(trail, "Travel").waitFor();

    await exactButton(trail, "Edit Archive in file path").press("Enter");
    await exactButton(trail, "Draft.v1").click();
    await filename.fill("Discard");
    await filename.press("Escape");

    await exactButton(trail, "Draft.v1").waitFor();

    await page.setViewportSize({ width: 390, height: 780 });
    await exactButton(trail, "Draft.v1").tap();

    assert.equal(await filename.inputValue(), "Draft.v1");

    await filename.fill("Final");
    await filename.press("Enter");

    await page.getByRole("heading", { name: "Final", exact: true }).waitFor();
    assert.equal(page.url(), bookmark);

    await exactButton(page, "Undo file action").click();

    await exactButton(trail, "Draft.v1").waitFor();

    await page.setViewportSize({ width: 1100, height: 780 });
    await page.reload();

    await page.getByLabel("Note body").getByText("Keep this draft").waitFor();
    await tree.getByTitle("Archive/Travel/Draft.v1", { exact: true }).waitFor();
    await page
        .locator(".recent-nav")
        .getByTitle("Projects/Notes/Sibling", { exact: true })
        .waitFor();

    await exactButton(trail, "Archive").click();

    await page.getByRole("heading", { name: "Archive", exact: true }).waitFor();
});

test("appearance follows the system by default and remembers a manual theme", async (t) => {
    const { page } = await workspace(t, undefined, { colorScheme: "dark" });
    const settings = exactButton(page, "Workspace settings");
    const themes = page.getByRole("radiogroup", { name: "Appearance" });
    const system = themes.getByRole("radio", { name: "System" });
    const light = themes.getByRole("radio", { name: "Light" });
    const dark = themes.getByRole("radio", { name: "Dark" });
    const scheme = () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);

    await settings.click();

    assert.ok(await system.isChecked());
    assert.equal(await scheme(), "dark");

    await system.press("ArrowRight");

    assert.ok(await light.isChecked());
    assert.equal(await scheme(), "light");

    await page.reload();
    await settings.click();

    assert.ok(await light.isChecked());
    assert.equal(await scheme(), "light");

    await page.setViewportSize({ width: 375, height: 800 });
    const positions = await themes.getByRole("radio").evaluateAll((radios) =>
        Object.fromEntries(radios.map((radio) => {
            const { x, y } = radio.getBoundingClientRect();

            return [radio.value, { x, y }];
        }))
    );

    assert.equal(positions.system.y, positions.light.y);
    assert.equal(positions.light.y, positions.dark.y);
    assert.ok(positions.system.x < positions.light.x && positions.light.x < positions.dark.x);

    await page.emulateMedia({ colorScheme: "light" });
    await dark.check();

    assert.equal(await scheme(), "dark");

    await system.check();

    assert.equal(await scheme(), "light");

    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator('html[data-theme="dark"]').waitFor();

    assert.ok(await system.isChecked());
    assert.equal(await scheme(), "dark");
});

test("desktop resize and single breadcrumb trail survive reload", async (t) => {
    const { page } = await workspace(t);
    const divider = page.getByRole("separator", {name: "Resize sidebar"});
    const aside = page.locator("aside");

    const width = (await aside.boundingBox()).width;
    const {x, y} = await divider.boundingBox();

    await page.mouse.move(x + 4, y + 40);
    await page.mouse.down();
    await page.mouse.move(x + 84, y + 40);
    await page.mouse.up();

    assert.equal((await aside.boundingBox()).width, width + 80);

    await exactButton(page, "New folder").click();
    await page.getByLabel("Folder name").fill("One/Two/Three");
    await exactButton(page, "Create folder").click();
    await page.getByRole("heading", {name: "Three"}).waitFor();

    await page.reload();

    const nav = page.getByRole("navigation", {name:"Folder path"});
    await nav.getByRole("heading", {name: "Three"}).waitFor();

    assert.equal(await page.locator("main nav").count(), 1);
    assert.equal((await aside.boundingBox()).width, width + 80);

    await divider.press("ArrowLeft");
    assert.equal((await aside.boundingBox()).width, width + 64);

    await divider.dblclick();
    assert.equal((await aside.boundingBox()).width, width);

    await exactButton(nav, "One").click();
    await page.getByRole("heading", {name:"One"}).waitFor();
});

test("folder drag moves nested contents and keeps the active path and note", async (t) => {
    const { page } = await workspace(t);
    const tree = page.getByRole("tree");
    const item = name => tree.getByRole("treeitem", {name,exact:true});
    const nav = page.getByRole("navigation", {name:"Folder path"});

    for (const path of ["Archive", "Work/Empty"]) {
        await exactButton(page, "New folder").click();
        await page.getByLabel("Folder name").fill(path);
        await exactButton(page, "Create folder").click();
        await nav.getByRole("heading", {name: path.split("/").pop()}).waitFor();

        await exactButton(page, "Workspace root").click();
    }

    const row = name => exactButton(page.locator(".file-list"), name);

    await row("Work").dragTo(row("Archive"));
    await row("Work").waitFor({state:"hidden"});
    await row("Archive").click();
    await row("Work").click();
    await row("Empty").waitFor();

    await item("Work").dragTo(item("Empty"));
    await row("Empty").waitFor();

    await item("Work").dragTo(exactButton(page, "VaultLink"));
    await exactButton(nav, "Archive").waitFor({state: "hidden"});

    await exactButton(page, "Undo file action").click();

    await exactButton(nav, "Archive").waitFor();
    await nav.getByRole("heading", {name: "Work"}).waitFor();
    await row("Empty").waitFor();

    await item("Work").dragTo(exactButton(page, "VaultLink"));
    await exactButton(nav, "Archive").waitFor({state: "hidden"});

    await createNote(page,"Draft");
    await page.keyboard.insertText("Still writing");
    await item("Work").dragTo(item("Archive"));
    await exactButton(nav,"Archive").waitFor();

    await page.reload();
    await page.getByLabel("Note body").getByText("Still writing").waitFor();

    await exactButton(nav,"Work").click();
    await row("Empty").waitFor();
});

test("suggested names skip occupied folders and portable filename aliases", async (t) => {
    const { page } = await workspace(t);
    const item = name => page.getByRole("treeitem", { name, exact: true });

    await exactButton(page, "New folder").click();
    await page.getByLabel("Folder name").fill("Untitled.md");
    await exactButton(page, "Create folder").click();
    await page.getByRole("heading", { name: "Untitled.md", exact: true }).waitFor();
    await exactButton(page, "Workspace root").click();
    await importFiles(page, [
        ["UNTITLED 2.md", "taken"],
        ["Straße.md", "original"],
        ["Strasse copy.md", "existing"]
    ]);
    await item("Strasse copy").waitFor();

    await exactButton(page, "New note").click();

    assert.equal(await page.getByLabel("Note name").inputValue(), "Untitled 3");

    await exactButton(page.getByRole("dialog"), "Cancel").click();
    await item("Straße").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Duplicate" }).click();
    await item("Straße copy 2").click();

    await page.getByLabel("Note body").getByText("original").waitFor();
});

test("file and folder menus act on the selected item, including keyboard and touch triggers", async (t) => {
    const {page} = await workspace(t);

    await importFiles(page,[["Alpha.md","Contents"],["Beta.md","Keep"]]);

    const menu = page.getByRole("menu");
    const option = name => menu.getByRole("menuitem", {name,exact:true});
    const item = name => page.getByRole("treeitem",{name,exact:true});

    await item("Alpha").click({button:"right"});
    await option("Duplicate").click();

    await item("Alpha copy").press("Shift+F10");
    await option("Rename").click();
    await page.getByLabel("File path").fill("Renamed");
    await exactButton(page.getByRole("dialog"),"Save").click();

    await exactButton(page,"Actions for Renamed").click();
    await option("Star file").click();
    await exactButton(page.locator('[aria-label="Starred files"]'),"Renamed").waitFor();

    await item("Beta").click();
    await item("Renamed").click({button:"right"});
    await option("Delete file").click();
    await exactButton(page.getByRole("dialog"),"Delete file").click();
    await item("Renamed").waitFor({state:"hidden"});
    await page.getByLabel("Note body").getByText("Keep").waitFor();

    await exactButton(page, "VaultLink").click({ button: "right" });

    assert.equal(await menu.getAttribute("aria-label"), "Workspace root");

    await option("New folder").click();
    await page.getByLabel("Folder name").fill("Shelf");
    await exactButton(page,"Create folder").click();

    await item("Shelf").click({button:"right"});
    await option("New note").click();
    await page.getByLabel("Note name").fill("Book");
    await exactButton(page,"Create note").click();
    await page.getByRole("heading", { name: "Book" }).waitFor();
    await exactButton(page.locator(".breadcrumbs"),"Shelf").waitFor();
});

test("inline images, quotes, rules and links reveal source and leave code literal", async (t) => {
    const {page} = await workspace(t);

    const text = [
        "> Quoted text", "", "---", "", "[Example](https://example.org/) and https://example.com",
        "", "![Sample](<Photo%20one.png>)", "", "![[Photo one.png]]", "",
        "```md","> unchanged","---","![[Photo one.png]]","```"
    ].join("\n");

    await importFiles(page,[["Readme.md",text],["Photo one.png", await readFile(new URL("icon-192.png",root))]]);
    await page.getByRole("treeitem",{name:"Readme"}).click();

    const body = page.getByLabel("Note body");
    await body.locator(".md-blockquote").getByText("Quoted text").first().waitFor();

    const rule = body.getByRole("separator");
    await rule.waitFor();

    const link = body.getByRole("link",{name:"Example",exact:true});

    assert.equal(await link.getAttribute("href"),"https://example.org/");
    assert.equal(await link.getAttribute("rel"),"noopener noreferrer");
    assert.equal(await body.getByRole("link").count(),2);

    await body.getByAltText("Sample").evaluate(img => img.decode());
    await body.getByAltText("Photo one.png").evaluate(img => img.decode());

    assert.equal(await body.locator(".md-fence img, .md-fence hr").count(),0);

    await link.click({modifiers: ["Alt"]});
    await link.waitFor({state: "hidden"});

    assert.match(await body.innerText(), /\[Example\]\(https:\/\/example\.org\/\)/u);

    await body.blur();
    await link.waitFor();

    await body.getByAltText("Sample").click();
    await body.getByText("![Sample](<Photo%20one.png>)").waitFor();

    await body.blur();
    await rule.click();
    await rule.waitFor({state:"hidden"});
    await body.blur();
    await rule.waitFor();

    await body.locator(".md-blockquote").first().click();
    assert.match(await body.locator(".cm-line").first().innerText(), /^> Quoted text/u);
});

test("wiki autocomplete fills a link and stays out of code", async (t) => {
    const {page} = await workspace(t);

    await importFiles(page,[["Destination.md","Welcome"]]);
    await createNote(page,"Start");
    await page.keyboard.type("[[Des");

    const choice = page.getByRole("option").filter({hasText:"Destination"});
    await choice.waitFor();

    // CodeMirror ignores Enter during the first 75 ms after opening completions.
    await delay(100);
    await page.keyboard.press("Enter");

    const body = page.getByLabel("Note body");
    const link = body.getByRole("link",{name:"Destination"});

    await link.waitFor();
    await page.keyboard.insertText("\n\n```js\n[[Des");
    await delay(250);

    assert.equal(await choice.count(),0);

    await link.click();
    await page.getByRole("heading", {name:"Destination"}).waitFor();
});

test("cell edits preserve a table with empty, short and pipe-containing cells", async (t) => {
    const { page } = await workspace(t);

    await importFiles(page, [["Grid.md", "Name | Qty | Note\n---|---|---\nA || C\nB | 2\n| **Item** |"]]);
    await page.getByRole("treeitem", {name: "Grid"}).click();

    const table = page.getByRole("table");
    const input = table.getByRole("textbox", {name: "Edit table cell"});

    await table.getByRole("columnheader", {name: "Name"}).click();
    await input.fill("");
    await input.press("Tab");
    await input.fill("Ignore");
    await input.press("Escape");

    assert.deepEqual(await table.locator("th").allTextContents(), ["", "Qty", "Note"]);

    const rows = table.locator("tbody tr");
    const row = i => rows.nth(i).locator("td");

    await row(0).nth(1).click();
    await input.fill("A | B");
    await input.press("Enter");

    await row(1).last().click();
    await input.fill("Third");
    await input.press("Shift+Tab");

    assert.equal(await input.inputValue(), "2");

    await input.press("Enter");

    await row(2).last().click();
    await input.fill("New");
    await input.press("Enter");

    await row(2).first().click();
    await input.fill("");
    await input.press("Enter");

    await exactButton(page, "VaultLink").click();
    await page.getByRole("treeitem", {name: "Grid"}).click();
    await table.waitFor();

    assert.deepEqual(await row(0).allTextContents(), ["A", "A | B", "C"]);
    assert.deepEqual(await row(1).allTextContents(), ["B", "2", "Third"]);
    assert.deepEqual(await row(2).allTextContents(), ["", "", "New"]);
});

test("pasted Markdown tables render immediately and allow typing below", async (t) => {
    const { page } = await workspace(t);

    await createNote(page, "Paste");

    const body = page.getByLabel("Note body");

    await body.evaluate(element => {
        const data = new DataTransfer();
        data.setData("text/plain", "| First | Second |\n| --- | --- |\n| A | B |");
        element.dispatchEvent(new ClipboardEvent("paste", {
            clipboardData: data, bubbles: true, cancelable: true
        }));
    });

    const table = body.getByRole("table");
    await table.waitFor();

    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("After the table");
    await body.locator(".cm-line").getByText("After the table").waitFor();

    assert.deepEqual(await table.locator("td").allTextContents(), ["A", "B"]);

    await table.getByText("B", {exact: true}).click();

    const input = table.getByRole("textbox");
    await input.fill("Edited");
    await input.press("Enter");

    assert.deepEqual(await table.locator("td").allTextContents(), ["A", "Edited"]);
});

async function downloadNote(page, name) {
    await page.getByRole("treeitem", { name, exact: true }).click({ button: "right" });

    const download = page.waitForEvent("download");

    await page.getByRole("menuitem", { name: "Download", exact: true }).click();

    return readFile(await (await download).path(), "utf8");
}

test("properties and saved folder tables edit the same Markdown pages", async t => {
    const { page } = await workspace(t);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));

    await importFiles(page, [
        ["Alpha.md", '---\nstatus: Planned # keep me\npoints: 12\ndue: 2026-01-02\nready: false\ntags: [one, two]\n---\nAlpha body'],
        ["Beta.md", "---\nstatus: Done\npoints: 3\n---\nBeta body"],
        ["Ignored.txt", "Not a page"]
    ]);

    await page.locator(".file-list .file-row").getByText("Alpha", {exact:true}).waitFor();
    await exactButton(page, "View as table").click();

    const grid = page.getByRole("table");
    const button = name => exactButton(page, name);
    const field = name => page.getByLabel(name, { exact: true });

    await exactButton(grid, "Sort by points").click();
    assert.deepEqual((await grid.getByRole("rowheader").allTextContents()).map(s => s.trim()), ["Beta", "Alpha"]);

    await field("points · Alpha").fill("8");
    await field("points · Alpha").press("Enter");
    await field("ready · Alpha").check();

    await button("Filter").click();
    await button("Add filter").click();
    await field("Filter column").selectOption("status");
    await field("Comparison").selectOption("==");
    await field("Filter value").fill("Planned");

    assert.equal(await grid.getByRole("rowheader").count(), 1);

    await button("Save view").click();
    await field("View name").fill("Plan");
    await button("Save .base file").click();
    await page.getByRole("heading", { name: "Plan", exact: true }).waitFor();

    await field("Search table").fill("Alph");
    await exactButton(grid, "Alpha").click();
    await page.getByLabel("Note body").getByText("Alpha body").waitFor();

    assert.equal(await field("points").inputValue(), "8");
    assert.ok(await field("ready").isChecked());

    await button("Add property").click();
    await field("Property name").fill("priority");
    await field("Property type").selectOption("select");
    await field("Choices").fill("High, Low");
    await button("Create property").click();
    await field("priority").selectOption("High");

    await button("Add to tags").click();
    await field("Add to tags").fill("three");
    await field("Add to tags").press("Enter");

    assert.equal(await button("Markdown source").count(), 0);
    assert.equal(await field("Note body").innerText(), "Alpha body");

    const source = await downloadNote(page, "Alpha");

    assert.match(source, /status: Planned # keep me/u);
    assert.match(source, /priority: High/u);
    assert.match(source, /three/u);

    await field("Note body").focus();
    await page.keyboard.insertText("Updated ");
    await button("Back to table").click();
    await exactButton(grid, "Alpha").waitFor();

    assert.equal(await field("Search table").inputValue(), "Alph");

    await page.reload();
    await exactButton(grid, "Alpha").waitFor();

    assert.equal(await grid.getByRole("rowheader").count(), 1);

    await button("Columns").click();
    await field("priority").check();
    await button("Save changes").click();
    await button("Save changes").waitFor({state:"hidden"});
    await field("priority · Alpha").waitFor();

    await page.reload();
    await field("priority · Alpha").waitFor();

    assert.equal(await field("priority · Alpha").inputValue(), "High");

    await exactButton(grid, "Alpha").click();
    await field("Note body").getByText("Updated Alpha body").waitFor();

    assert.deepEqual(errors, []);
});

test("a new folder table can create typed columns and rows on mobile", async t => {
    const {page} = await workspace(t, undefined, {viewport: {width:390, height:844}});
    const button = name => exactButton(page, name);

    await button("View as table").click();
    await button("New column").click();
    await page.getByLabel("Property name").fill("deadline");
    await page.getByLabel("Property type").selectOption("date");
    await button("Create column").click();

    await button("New row").click();
    await page.getByLabel("Row name").fill("Book trip");
    await button("Create row").click();
    await page.getByLabel("deadline", {exact:true}).fill("2026-08-12");
    await button("Back to table").click();

    const date = page.getByLabel("deadline · Book trip");
    await date.waitFor();

    await until(async () => await date.inputValue() === "2026-08-12");
    await button("View as files").click();
    await page.locator(".file-row").getByText("Book trip").waitFor();
});

test("bulk file selection supports range, ZIP, starring, moves, deletion and undo", async t => {
    const {page} = await workspace(t);
    page.setDefaultTimeout(3000);

    await exactButton(page, "New folder").click();
    await page.getByLabel("Folder name").fill("Archive");
    await exactButton(page, "Create folder").click();
    await exactButton(page, "Workspace root").click();
    await importFiles(page, [["One.md","First"],["Two.md","Second"],["Three.md","Third"]]);

    const row = name => page.locator(".file-list .file-row").filter({hasText:name});

    await row("One").click({modifiers:["Meta"]});
    await row("Two").click({modifiers:["Shift"]});
    await page.getByText("3 selected").waitFor();

    await row("Three").click({modifiers:["Meta"]});
    await page.getByText("2 selected").waitFor();

    const download = page.waitForEvent("download");

    await exactButton(page,"Download selected files").click();

    const {unzipSync} = await import("fflate");
    const archive = unzipSync(await readFile(await (await download).path()));

    assert.equal(new TextDecoder().decode(archive["Two.md"]), "Second");
    assert.deepEqual(Object.keys(archive).sort(), ["One.md", "Two.md"]);

    await exactButton(page,"Star selected files").click();
    await page.locator(".file-list .starred").nth(1).waitFor();

    assert.equal(await page.locator(".file-list .starred").count(), 2);

    const undo = exactButton(page,"Undo file action");
    await undo.click();
    await page.locator(".file-list .starred").first().waitFor({state:"hidden"});

    await page.getByLabel("Select One.md").click();
    await page.getByLabel("Select Two.md").click();
    await row("Two").dragTo(row("Archive"));
    await row("One").waitFor({state:"hidden"});
    await row("Two").waitFor({state:"hidden"});

    await undo.click();
    await row("One").waitFor();
    await row("Two").waitFor();

    await page.keyboard.press("Escape");
    await page.getByLabel("Select Three.md").click();
    await exactButton(page,"Select all").click();

    await exactButton(page,"Delete selected files").click();
    await exactButton(page.getByRole("dialog"),"Delete files").click();
    await row("Three").waitFor({state:"hidden"});

    await undo.click();
    await row("Two").click();
    await page.getByLabel("Note body").getByText("Second").waitFor();
});

test("Quick Look previews notes, images and PDFs with keyboard navigation", async t => {
    const {page} = await workspace(t);

    await importFiles(page,[["A.md","**Draft preview**\n\n- [ ] review"],["B.png",await readFile(new URL("icon-192.png",root))],["C.pdf","%PDF-1.5"]]);

    const row = page.locator(".file-list .file-row").filter({ has: page.getByText("A", { exact: true }) });

    await row.press("Space");

    const dialog = page.getByRole("dialog",{name:"Quick Look"});
    await dialog.getByText("Draft preview",{exact:true}).waitFor();

    assert.ok(await dialog.getByRole("checkbox").isDisabled());

    await page.keyboard.press("ArrowRight");
    await dialog.getByRole("img").evaluate(img => img.decode());
    await page.keyboard.press("ArrowRight");
    await dialog.locator("iframe").waitFor();

    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Escape");
    await dialog.waitFor({state:"hidden"});
    await row.waitFor();

    assert.equal(new URL(page.url()).hash,"");
});

test("backlinks open referencing notes and unresolved links create a destination", async t => {
    const {page} = await workspace(t);

    await importFiles(page,[["Guide.md","[[New page]]"],["Other.md","[Guide](Guide.md)"],["Literal.md","\u0060[[Guide]]\u0060"]]);
    await page.getByRole("treeitem",{name:"Guide"}).click();

    const backlinks = page.getByRole("region",{name:"Backlinks"});
    await exactButton(backlinks,"Other").waitFor();

    assert.equal(await backlinks.getByRole("button").count(),1);

    await page.getByTitle("Create note New page").click();
    await page.getByRole("heading",{name:"New page"}).waitFor();

    await exactButton(backlinks,"Guide").click();
    await page.getByRole("link",{name:"New page"}).waitFor();
});

test("selection formatting and folding respect heading boundaries", async t => {
    const {page} = await workspace(t);

    await importFiles(page,[["Draft.md","Intro\n\n## First\n\nHidden\n\n### Child\n\nNested\n\n## Second\n\nStill here"]]);
    await page.getByRole("treeitem",{name:"Draft"}).click();

    const body = page.getByLabel("Note body");
    await exactButton(body,"Collapse heading").first().click();
    await body.getByText("Hidden",{exact:true}).waitFor({state:"hidden"});
    await body.getByText("Still here").waitFor();

    await exactButton(body,"Expand heading").click();
    await body.getByText("Hidden",{exact:true}).waitFor();

    await body.getByText("Intro",{exact:true}).dblclick();
    await exactButton(page,"Selection Bold").click();
    await body.blur();
    await exactButton(page,"Find in note").click();

    assert.match(await body.innerText(),/\*\*Intro\*\*/u);
});

async function pasteText(locator, text) {
    await locator.evaluate((target, content) => {
        const data = new DataTransfer();
        data.setData("text/plain",content);
        target.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));
    }, text);
}

test("spreadsheet paste and table structure controls change Markdown", async t => {
    const {page} = await workspace(t);
    page.setDefaultTimeout(3000);

    await createNote(page,"Sheet");

    const body = page.getByLabel("Note body");
    await pasteText(body,"Name\tAmount\nItem\t50");

    const grid = body.getByRole("table");
    await grid.getByText("50",{exact:true}).click();
    await exactButton(body,"Align column right").click();

    assert.equal(await grid.locator("td").last().evaluate(td=>td.style.textAlign),"right");

    await exactButton(body,"Add row below").click();
    await exactButton(body,"Add column to the right").click();

    assert.equal(await grid.locator("td").count(),6);

    await grid.getByText("50",{exact:true}).click();
    await pasteText(grid.getByRole("textbox"),"19\tMy | label\n20\tDone");

    assert.deepEqual(await grid.locator("td").allTextContents(),["Item","19","My | label","","20","Done"]);

    const first = grid.locator("th").first();
    const width = (await first.boundingBox()).width;

    await exactButton(grid,"Resize column 1").press("ArrowRight");
    assert.ok((await first.boundingBox()).width>width);

    await grid.getByText("Done").click();
    await exactButton(body,"Remove row").click();
    await exactButton(body,"Remove column").click();
    await page.getByText("Saved on this device",{exact:true}).waitFor();

    assert.deepEqual(await grid.locator("td").allTextContents(),["Item","19"]);

    await page.reload();
    await grid.waitFor();

    assert.deepEqual(await grid.locator("td").allTextContents(),["Item","19"]);
});

test("the editor layout preview follows all three sliders and resets", async (t) => {
    const { page } = await workspace(t);
    const preview = page.getByRole("document", { name: "Editor preview" });
    const width = page.getByRole("slider", { name: /Line width/u });

    function layout() {
        return preview.evaluate((el) => {
            const style = getComputedStyle(el);

            return {
                size: style.fontSize,
                leading: parseFloat(style.lineHeight) / parseFloat(style.fontSize),
                width: el.clientWidth
            };
        });
    }

    await exactButton(page, "Workspace settings").click();
    await page.getByText("Editor layout", { exact: true }).click();
    const initial = await layout();

    await page.getByText("80ch", { exact: true }).waitFor();

    await page.getByRole("slider", { name: /Font size/u }).press("End");
    await page.getByRole("slider", { name: /Line spacing/u }).press("End");
    await width.press("Home");
    const narrow = await layout();

    assert.equal(narrow.size, "24px");
    assert.ok(Math.abs(narrow.leading - 2.2) < 0.01);
    assert.ok(narrow.width < initial.width);

    await width.press("End");

    assert.ok((await layout()).width > initial.width);

    await exactButton(page, "Reset layout").click();

    assert.deepEqual(await layout(), initial);
});

test("saved pixel widths migrate to ch and the text column scales with the editor font", async (t) => {
    const { page } = await workspace(t, undefined, {
        viewport: { width: 1600, height: 900 }
    });
    const spacing = page.getByRole("slider", { name: /Line spacing/u });

    async function textWidth(size) {
        const dimensions = await page.getByLabel("Note body").evaluate(async (el) => {
            const column = el.closest(".document-column");
            const ruler = document.createElement("span");
            ruler.style.cssText = "position: absolute; visibility: hidden; width: 70ch";
            column.append(ruler);

            await document.fonts.ready;
            const fontSize = getComputedStyle(column).fontSize;
            const expected = ruler.getBoundingClientRect().width;
            const width = el.getBoundingClientRect().width;

            ruler.remove();

            return { fontSize, expected, width };
        });

        assert.equal(dimensions.fontSize, size);
        assert.ok(Math.abs(dimensions.width - dimensions.expected) < 2);

        return dimensions.width;
    }

    await createNote(page, "Line width");
    await page.evaluate(() => {
        localStorage.setItem(
            "vaultlink-reading",
            JSON.stringify({ size: 16, leading: 1.5, width: 830 })
        );
    });

    await page.reload();
    const initial = await textWidth("16px");

    await exactButton(page, "Workspace settings").click();
    await page.getByText("Editor layout", { exact: true }).click();

    await page.getByText("70ch", { exact: true }).waitFor();
    assert.equal(await spacing.inputValue(), "1.5");

    await page.getByRole("slider", { name: /Font size/u }).press("End");
    await exactButton(page, "Close dialog").click();
    await page.reload();
    const enlarged = await textWidth("24px");

    assert.ok(enlarged > initial);
    assert.equal((await page.locator(".editor-foot").boundingBox()).width, enlarged);

    await page.setViewportSize({ width: 320, height: 780 });

    assert.ok(
        await page.locator(".main-scroll").evaluate((el) => el.scrollWidth <= el.clientWidth)
    );
});

test("inline image size and editor preferences persist, previews and sync activity open", async t => {
    const {page} = await workspace(t);
    page.setDefaultTimeout(3000);

    await importFiles(page,[["Draft.md","![Map](photo.png)"],["photo.png",await readFile(new URL("icon-192.png",root))]]);
    await page.getByRole("treeitem",{name:"Draft"}).click();

    const body = page.getByLabel("Note body");
    const img = body.getByAltText("Map");

    await img.evaluate(image=>image.decode());
    await exactButton(body,"Resize image").press("ArrowLeft");
    await body.locator('img[width="168"]').waitFor();

    await exactButton(body,"View full image").click();
    await page.getByRole("dialog",{name:"Image preview"}).getByAltText("Map").waitFor();

    await page.keyboard.press("Escape");

    await exactButton(page,"Workspace settings").click();
    await page.getByText("Editor layout",{exact:true}).click();
    await page.getByRole("slider",{name:/Font size/u}).press("ArrowRight");
    await exactButton(page,"Close dialog").click();

    await page.reload();
    await body.locator('img[width="168"]').waitFor();

    assert.equal(await body.evaluate(el=>getComputedStyle(el).fontSize),"17px");

    await page.locator(".sync-pill").click();
    await exactButton(page,"Manage sync").click();
    await page.getByRole("radiogroup", { name: "Appearance" }).waitFor();
});

test("saved .base tables and cell edits sync between workspaces", async t => {
    const server = await syncServer(t);
    await server.publish(crypto.randomUUID(), "Note.md", "---\nstatus: Planned\n---\nBody");

    const {page:first} = await workspace(t);
    const {page:second} = await workspace(t);

    await server.connect(first);
    await exactButton(first,"View as table").click();
    await first.getByLabel("status · Note").waitFor();

    await exactButton(first,"Save view").click();
    await first.getByLabel("View name").fill("Tasks");
    await exactButton(first,"Save .base file").click();
    await until(async () => (await server.snapshot()).documents.some(doc=>doc.path==="Tasks.base"));

    await server.connect(second);
    await second.locator(".file-row").getByText("Tasks", {exact:true}).click();

    const cell = second.getByLabel("status · Note");
    await cell.fill("Finished");
    await cell.press("Enter");
    await until(async () => await first.getByLabel("status · Note").inputValue() === "Finished");

    await exactButton(first.getByRole("table"),"Note").click();
    await first.getByLabel("Note body").getByText("Body").waitFor();

    assert.equal(await first.getByLabel("status", {exact:true}).inputValue(), "Finished");
});

test("sync activity tracks an outstanding upload and undo restores a synced deletion", async t => {
    const server = await syncServer(t);
    const id = crypto.randomUUID();

    await server.publish(id,"Report.md","Original");

    const {page} = await workspace(t,undefined,{serviceWorkers:"block"});

    await server.connect(page);
    await page.getByRole("treeitem",{name:"Report"}).click();
    await page.getByText(syncedLabel,{exact:true}).waitFor();

    const dialog = page.getByRole("dialog");

    await page.locator(".sync-pill").click();
    await dialog.getByText("No pending transfers.").waitFor();

    await exactButton(dialog,"Close dialog").click();

    const held = Promise.withResolvers();
    const release = Promise.withResolvers();

    await page.route(server.url+"/vaults/default/documents/"+id,async route=>{
        if(route.request().method()==="PUT"){held.resolve(); await release.promise;}

        await route.continue();
    });

    await page.getByLabel("Note body").focus();
    await page.keyboard.insertText("Updated ");

    try {
        await held.promise;
        await page.locator(".sync-pill").click();
        await dialog.getByText(/Pending uploads/u).waitFor();
        await dialog.locator(".transfer").getByText("Report.md").waitFor();
    } finally { release.resolve(); }

    await dialog.getByText("No pending transfers.").waitFor();
    await exactButton(dialog,"Close dialog").click();
    await exactButton(page,"Delete file").click();
    await exactButton(dialog,"Delete file").click();
    await until(async()=> (await server.snapshot()).documents.length===0);
    await page.locator(".sync-pill").filter({hasText:"Up to date"}).waitFor();

    await exactButton(page,"Undo file action").click();
    await until(async()=> (await server.snapshot()).documents.some(doc=>doc.path==="Report.md"));

    await page.getByRole("treeitem",{name:"Report"}).click();
    await page.getByLabel("Note body").getByText("Updated Original").waitFor();
});

test("the property editor preserves body drafts and allows malformed YAML to be repaired", async t => {
    const {page} = await workspace(t);
    const button = name => exactButton(page, name);
    const body = page.getByLabel("Note body");

    await createNote(page,"New page");
    await page.keyboard.insertText("Original body");

    await button("Add property").click();
    await page.getByLabel("Property name").fill("owner");
    await button("Create property").click();
    await page.getByLabel("owner", {exact:true}).fill("Jane");

    await body.click();
    await body.press("End");
    await page.keyboard.insertText(" updated");

    assert.match(await downloadNote(page, "New page"), /owner: Jane/u);

    await button("Remove owner").click();
    await button("Remove property").click();

    assert.equal(await downloadNote(page, "New page"), "Original body updated");
    assert.equal(await body.innerText(), "Original body updated");

    await body.press("ControlOrMeta+a");
    await page.keyboard.insertText("---\ninvalid: [\n---\nText");
    await page.getByRole("alert").waitFor();

    await page.reload();
    await page.getByRole("alert").waitFor();

    assert.equal(await button("Add property").count(),0);
    assert.match(await body.innerText(), /invalid:/u);

    await body.press("ControlOrMeta+a");
    await page.keyboard.insertText("---\nowner: Jane\n---\nText");
    await button("Show properties").click();

    assert.equal(await page.getByLabel("owner", { exact: true }).inputValue(), "Jane");
    assert.equal(await body.innerText(), "Text");
    assert.equal(await button("Markdown source").count(), 0);
});

test("drag handles resize wiki images and columns, and formatting stays visible on mobile", async t => {
    const {page} = await workspace(t,undefined,{viewport:{width:375,height:800},colorScheme:"dark"});
    const text = "![[Sample.png]]\n\n| First | Second |\n| --- | --- |\n| Hi | Bye |\n\n" + "A long note\n".repeat(100);

    await importFiles(page,[["Draft.md",text],["Sample.png",await readFile(new URL("icon-192.png",root))]]);
    await page.getByRole("treeitem",{name:"Draft"}).waitFor({state:"hidden"});
    await page.locator(".file-list .file-row").filter({hasText:"Draft"}).click();

    const body = page.getByLabel("Note body");
    await body.getByRole("img").evaluate(image=>image.decode());

    async function resize(name, distance) {
        const handle = exactButton(body,name);
        await handle.scrollIntoViewIfNeeded();

        const {x,y,width,height} = await handle.boundingBox();

        await page.mouse.move(x+width/2,y+height/2);
        await page.mouse.down();
        await page.mouse.move(x+width/2+distance,y+height/2,{steps:5});
        await page.mouse.up();
    }

    await resize("Resize image",-42);
    await body.locator('img[width="150"]').waitFor();

    const first = body.locator("th").first();
    const before = (await first.boundingBox()).width;

    await resize("Resize column 1",32);
    assert.ok((await first.boundingBox()).width >= before+30);

    await page.locator(".main-scroll").evaluate(el=>el.scrollTop = 1000);

    await page.waitForFunction(()=>{
        const scroll=document.querySelector(".main-scroll");
        return Math.abs(scroll.getBoundingClientRect().top-document.querySelector(".formatbar").getBoundingClientRect().top)<2;
    });

    assert.ok(await page.locator(".main-scroll").evaluate(el=>el.scrollWidth<=el.clientWidth));

    await page.getByText("Saved on this device",{exact:true}).waitFor();
    await page.reload();
    await body.locator('img[width="150"]').waitFor();

    assert.ok((await first.boundingBox()).width >= before+30);
});
