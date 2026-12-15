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
    await page.getByRole("main").getByRole("heading", {name: "Files", exact: true}).waitFor();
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
    const headers = {
        Authorization: "Bearer " + token,
        "Device-Id": "fixture",
        "Content-Type": "application/json"
    };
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
        const response = await fetch(url + "/vaults/default/documents/" + id, {
            method: "PUT",
            headers,
            body: JSON.stringify({
                requestId: crypto.randomUUID(),
                baseStateTag: state.stateTag,
                parentVersionId:
                    state.documents.find((doc) => doc.documentId === id)
                        ?.version ?? null,
                path,
                content: {
                    type: "Snapshot",
                    value: Buffer.from(text).toString("base64")
                }
            })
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
        const preceding = document.createRange();
        preceding.selectNodeContents(el.closest(".cm-line"));
        preceding.setEndBefore(el);
        return preceding.toString();
    });
    assert.equal(await beforeCaret(), "Se");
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
    const history = async () => (await fetch(url + "/history", { headers: server.headers })).json();
    const previous = await history();
    const oldest = previous.at(-1).vaultUpdateId;
    const { page } = await workspace(t);
    await server.connect(page, token);
    await page.locator(".recent-nav").getByRole("button", { name: "Draft", exact: true }).click();
    await page.getByText(/Last edited by browser-test/u).waitFor();
    await page.getByRole("heading", { name: "Draft", exact: true }).click();
    await page.getByLabel("File path").fill("Renamed");
    await page.getByLabel("File path").press("Enter");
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
    assert.equal((await (await fetch(url + "/history", { headers: server.headers })).json()).length, 3);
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
    await page.getByText(/Last synced edit by browser-test/u).waitFor();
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
    const before = (await server.snapshot()).documents.find(
        (doc) => doc.path === "Empty.md"
    );
    const path = page.getByRole("textbox", { name: "File path" });
    await page.getByRole("heading", { name: "Empty", exact: true }).click();
    assert.equal(await path.inputValue(), "Empty");
    await path.fill("Folder/Renamed");
    await path.press("Enter");
    const renamed = await until(async () =>
        (await server.snapshot()).documents.find(
            (doc) => doc.path === "Folder/Renamed.md"
        )
    );
    assert.equal(renamed.documentId, before.documentId);
    await page.getByRole("button", { name: "Workspace settings" }).click();
    await page.getByRole("button", { name: "Pause sync" }).click();
    await page.getByText("Local only", { exact: true }).waitFor();
    await typeNote(page, "edited while paused");
    await page.getByRole("heading", { name: "Renamed", exact: true }).click();
    assert.equal(await path.inputValue(), "Folder/Renamed");
    await path.fill("After restart");
    await path.press("Tab");
    await page
        .getByRole("heading", { name: "After restart", exact: true })
        .getByRole("button")
        .waitFor();
    await page.reload();
    await page
        .getByLabel("Note body")
        .getByText("edited while paused")
        .waitFor();
    await page.getByRole("button", { name: "Workspace settings" }).click();
    assert.equal(
        await page.getByLabel("Server URL").getAttribute("readonly"),
        ""
    );
    await page.getByRole("button", { name: "Connect vault" }).click();
    const afterRestart = await until(async () =>
        (await server.snapshot()).documents.find(
            (doc) => doc.path === "After restart.md"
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
    await page.getByRole("button", { name: "Cancel" }).click();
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
        const request = indexedDB.open("vaultlink-web-v1");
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
        await page.locator(".doc-meta").innerText(),
        /Journal\/Media/u
    );
    const title = page.getByRole("heading", {
        name: "receipt",
        exact: true
    });
    const path = page.getByRole("textbox", { name: "File path" });
    await title.click();
    assert.equal(await path.inputValue(), "Journal/Media/receipt");
    assert.doesNotMatch(await page.locator("body").innerText(), /\.bin\b/iu);
    await path.fill("Journal/Media/duplicate");
    await path.press("Enter");
    await page.getByRole("alert").filter({ hasText: "conflicts" }).waitFor();
    await path.press("Escape");
    await title.getByRole("button").press("Enter");
    await page.keyboard.insertText("invoice.v2");
    assert.equal(await path.inputValue(), "Journal/Media/invoice.v2");
    await path.press("Enter");
    await page
        .getByRole("heading", { name: "invoice.v2", exact: true })
        .waitFor();
    const downloaded = page.waitForEvent("download");
    await page
        .getByRole("button", { name: "Download file", exact: true })
        .click();
    assert.equal((await downloaded).suggestedFilename(), "invoice.v2.BIN");
    await page.getByRole("button", { name: "Go back" }).click();
    await page
        .locator(".linked")
        .getByRole("button", { name: "invoice.v2" })
        .waitFor();
});

test("the file browser and link picker can reach files beyond the first page", async (t) => {
    const { page } = await workspace(t);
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
    const tree = page.getByRole("tree");
    assert.equal(await tree.getByRole("treeitem").count(), 100);
    await page.getByRole("button", { name: "Show more in tree" }).click();
    await tree.getByRole("treeitem", { name: "attachment-104" }).waitFor();
    assert.equal(await tree.getByRole("treeitem").count(), 106);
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
    await page.getByRole("treeitem", { name: "Files", exact: true }).click();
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
    await main.getByRole("heading", { name: "Files", exact: true }).waitFor();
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
    await page.getByRole("button", { name: "Go back" }).click();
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
    await main.getByRole("button", { name: "Move map", exact: true }).click();
    await dialog.getByLabel("Destination folder").selectOption("");
    await dialog
        .getByRole("button", { name: "Move file", exact: true })
        .click();
    await main
        .getByRole("navigation", { name: "Folder path" })
        .getByRole("button", { name: "Files", exact: true })
        .click();
    await main.getByRole("button", { name: "Move map", exact: true }).click();
    await dialog.getByLabel("Destination folder").selectOption("Trips");
    await dialog
        .getByRole("button", { name: "Move file", exact: true })
        .click();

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
    assert.equal(await item("Outline").getAttribute("aria-level"), "4");
    await item("Files").click();
    await main.getByRole("heading", { name: "Files", exact: true }).waitFor();
    await projects.getByTitle("Collapse folder").click();
    assert.equal(await projects.getAttribute("aria-expanded"), "false");
    assert.equal(await library.count(), 0);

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

const exactButton = (container, name) => container.getByRole("button", { name, exact: true });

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
        await exactButton(page.locator(".doc-meta"), "notes").waitFor();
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
    await exactButton(page.locator(".doc-meta"), "Old").click();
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

test("workspace search opens empty folders, but link search only offers files", async (t) => {
    const { page } = await workspace(t);
    await exactButton(page, "New folder").click();
    await page.getByLabel("Folder name").fill("Projects/Empty");
    await exactButton(page, "Create folder").click();
    const main = page.getByRole("main");
    await main.getByRole("heading", { name: "Empty", exact: true }).waitFor();
    await exactButton(main, "Files").click();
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
    await page.evaluate(() => window.releaseTimer(120));
    await page.getByText("Saved on this device · Sync pending", { exact: true }).waitFor();
    assert.equal(await pill.innerText(), "Sync pending");
    await page.evaluate(() => window.releaseTimer(350));
    await page.getByText(syncedLabel, { exact: true }).waitFor();
    assert.equal(await pill.innerText(), "Up to date");
});
