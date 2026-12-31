import assert from "node:assert/strict";
import { test } from "node:test";
import {
    exactButton,
    workspace,
    createNote,
    syncedLabel,
    typeNote,
    syncServer,
    until,
    importFiles
} from "./fixtures.mjs";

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
    await page
        .getByText(
            "Connect this workspace to a sync server to see file history."
        )
        .waitFor();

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

        const restore = page
            .getByRole("button", { name: /^Restore version/u })
            .first();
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
    await page
        .getByText("Reconnect to the server to see file history.")
        .waitFor();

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
        assert.ok(
            await dialog.getByText(server.url, { exact: true }).isVisible()
        );
        assert.ok(
            await dialog.getByText("default", { exact: true }).isVisible()
        );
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
                "/content?baseStateTag=" +
                encodeURIComponent(snapshot.stateTag),
            { headers: server.headers }
        );

        const value = await response.text();
        return value.includes("extra") && value;
    });

    assert.ok(updated.includes("\n") && !updated.includes("\r"));
});

test("reconnecting after a case-only folder rename keeps linked files together on both devices", async (t) => {
    const server = await syncServer(t);
    const { page: first } = await workspace(t);
    const { page: second } = await workspace(t);

    await exactButton(first, "New folder").click();
    await first.getByLabel("Folder name").fill("Notes");
    await exactButton(first, "Create folder").click();
    await first.getByRole("heading", { name: "Notes", exact: true }).waitFor();

    await importFiles(first, [
        ["A.md", "[B](B.md)"],
        ["B.md", "linked"]
    ]);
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

    const paths = async () =>
        (await server.snapshot()).documents.map((doc) => doc.path).sort();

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
                queueMicrotask(() =>
                    document.execCommand("insertText", false, "draft")
                );
            }

            return request;
        };
    });

    await server.publish(id, "Overlap.md", "remote");
    await exactButton(page, "Discard draft").waitFor();

    assert.match(await body.innerText(), /draft/u);
    assert.equal(
        await page.locator(".sync-pill").innerText(),
        "Sync needs attention"
    );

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
    assert.match(
        await page.locator(".doc-info").innerText(),
        /Last edited by browser-test/u
    );

    await page.evaluate(() => window.releaseTimer(120));
    await page
        .getByText("Saved on this device · Sync pending", { exact: true })
        .waitFor();

    assert.equal(await pill.innerText(), "Sync pending");

    await page.evaluate(() => window.releaseTimer(350));
    await page.getByText(syncedLabel, { exact: true }).waitFor();

    assert.equal(await pill.innerText(), "Up to date");
});

test("sync activity tracks an outstanding upload and undo restores a synced deletion", async (t) => {
    const server = await syncServer(t);
    const id = crypto.randomUUID();

    await server.publish(id, "Report.md", "Original");

    const { page } = await workspace(t, undefined, { serviceWorkers: "block" });

    await server.connect(page);
    await page.getByRole("treeitem", { name: "Report" }).click();
    await page.getByText(syncedLabel, { exact: true }).waitFor();

    const dialog = page.getByRole("dialog");

    await page.locator(".sync-pill").click();
    await dialog.getByText("No pending transfers.").waitFor();
    await exactButton(dialog, "Check sync").click();
    const summary = dialog.locator("summary").filter({ hasText: "Report.md" });

    await summary.click();
    await dialog
        .getByText("Local bytes, server hash and checkpoint agree.")
        .waitFor();

    const filter = dialog.getByLabel("Filter sync diagnostics");

    await filter.fill("no match here");
    await dialog.getByText("No matching files.").waitFor();
    await filter.fill("checkpoint agree");
    await summary.waitFor();

    await exactButton(dialog, "Local recovery").click();
    await dialog.getByText("No local recovery copies yet.").waitFor();

    await exactButton(dialog, "Close dialog").click();

    const held = Promise.withResolvers();
    const release = Promise.withResolvers();

    await page.route(
        server.url + "/vaults/default/documents/" + id,
        async (route) => {
            if (route.request().method() === "PUT") {
                held.resolve();
                await release.promise;
            }

            await route.continue();
        }
    );

    await page.getByLabel("Note body").focus();
    await page.keyboard.insertText("Updated ");

    try {
        await held.promise;
        await page.locator(".sync-pill").click();
        await dialog.getByText(/Pending uploads/u).waitFor();
        await dialog.locator(".transfer").getByText("Report.md").waitFor();

        const progress = dialog.getByRole("progressbar", {
            name: "Uploading Report.md"
        });
        await progress.waitFor();

        assert.equal(await progress.getAttribute("max"), "16");
        await dialog.getByText(/16 B.*0 more files/u).waitFor();
    } finally {
        release.resolve();
    }

    await dialog.getByText("No pending transfers.").waitFor();

    assert.equal(await dialog.getByRole("progressbar").count(), 0);

    await exactButton(dialog, "Close dialog").click();
    await exactButton(page, "Delete file").click();
    await exactButton(dialog, "Delete file").click();
    await until(async () => (await server.snapshot()).documents.length === 0);
    await page
        .locator(".sync-pill")
        .filter({ hasText: "Up to date" })
        .waitFor();

    await exactButton(page, "Undo file action").click();
    await until(async () =>
        (await server.snapshot()).documents.some(
            (doc) => doc.path === "Report.md"
        )
    );

    await page.getByRole("treeitem", { name: "Report" }).click();
    await page.getByLabel("Note body").getByText("Updated Original").waitFor();
});

test("first-sync preview compares files without saving credentials or connecting", async (t) => {
    const { page } = await workspace(t);
    const server = await syncServer(t);
    const token = server.headers.Authorization.slice("Bearer ".length);

    await server.publish(crypto.randomUUID(), "Remote.md", "remote");
    await server.publish(crypto.randomUUID(), "Shared.md", "peer edit");
    await createNote(page, "Local");
    await createNote(page, "Shared");
    await typeNote(page, "local edit");

    await exactButton(page, "Workspace settings").click();
    await page.getByLabel("Server URL").fill(server.url);
    await page.getByLabel("Access token").fill("incorrect-token");
    await exactButton(page, "Preview first sync").click();
    await page
        .getByRole("alert")
        .filter({ hasText: "Check your token" })
        .waitFor();

    await page.getByLabel("Access token").fill(token);
    await exactButton(page, "Preview first sync").click();

    const preview = page.getByRole("region", { name: "First-sync preview" });
    await preview.getByText("Uploads (1)").click();
    await preview.getByText("Local.md").waitFor();
    await preview.getByText("Downloads (1)").click();
    await preview.getByText("Remote.md").waitFor();
    await preview.getByText("Text merges (1)").click();
    await preview.getByText("Shared.md").waitFor();

    assert.equal((await server.snapshot()).headEventId, 2);
    assert.equal(await page.getByLabel("Note body").innerText(), "local edit");

    await page.getByLabel("Vault name").fill("another");
    await preview.waitFor({ state: "hidden" });
    await exactButton(page, "Cancel").click();
    await exactButton(page, "Workspace settings").click();

    assert.equal(await page.getByLabel("Access token").inputValue(), "");
    assert.equal(await page.getByLabel("Vault name").inputValue(), "default");
});
