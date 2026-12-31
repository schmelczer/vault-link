import assert from "node:assert/strict";
import { after, before } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, webkit } from "playwright";

let browser;
export const root = new URL("../../dist/", import.meta.url);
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

export const exactButton = (container, name) =>
    container.getByRole("button", { name, exact: true });

export async function workspace(
    t,
    unavailable = () => false,
    contextOptions = {}
) {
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

export async function createNote(page, name) {
    await page.getByRole("button", { name: "New note", exact: true }).click();
    await page.getByLabel("Note name").fill(name);
    await page
        .getByRole("button", { name: "Create note", exact: true })
        .click();
    await page.getByRole("heading", { name, exact: true }).waitFor();
    await page.getByLabel("Note body").waitFor();
}

export const syncedLabel = "Saved on this device and synced to the server";

export async function typeNote(
    page,
    text,
    savedLabel = "Saved on this device"
) {
    await page.getByLabel("Note body").focus();
    await page.keyboard.insertText(text);
    await page.getByText(savedLabel, { exact: true }).waitFor();
}

// Headless Chromium and WebKit report every page as focused, even after
// bringToFront(). Keep the real cross-tab messaging, locks and storage.
export async function tabFocus(page, focused) {
    await page.evaluate((active) => {
        Object.defineProperty(document, "hasFocus", {
            configurable: true,
            value: () => active
        });

        window.dispatchEvent(new Event(active ? "focus" : "blur"));
    }, focused);
}

export async function syncServer(t, additionalUsers = []) {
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
                "- name: " + name,
                "  token: " + token
            ])
        ].join("\n")
    );

    const executable = new URL(
        "../../../../sync-server/target/debug/sync_server",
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
                state.documents.find((doc) => doc.documentId === id)?.version ??
                null,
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

export async function until(read) {
    for (let i = 0; i < 150; i++) {
        const value = await read();
        if (value) return value;

        await delay(60);
    }

    assert.fail("Timed out waiting for the server to converge");
}

export async function importFiles(page, files) {
    await page
        .locator('input[type="file"]:not([webkitdirectory])')
        .setInputFiles(
            files.map(([name, body]) => ({
                name,
                mimeType: "application/octet-stream",
                buffer: Buffer.from(body)
            }))
        );
}

export async function downloadNote(page, name) {
    await page
        .getByRole("treeitem", { name, exact: true })
        .click({ button: "right" });

    const download = page.waitForEvent("download");

    await page.getByRole("menuitem", { name: "Download", exact: true }).click();

    return readFile(await (await download).path(), "utf8");
}

export async function pasteText(locator, text) {
    await locator.evaluate((target, content) => {
        const data = new DataTransfer();
        data.setData("text/plain", content);
        target.dispatchEvent(
            new ClipboardEvent("paste", {
                clipboardData: data,
                bubbles: true,
                cancelable: true
            })
        );
    }, text);
}

async function listen(server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    return server.address().port;
}
