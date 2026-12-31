import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { workspace, syncServer, until } from "./fixtures.mjs";

test("the editor shows other users and devices selecting the same note", async (t) => {
    const token = crypto.randomUUID();
    const server = await syncServer(t, [{ name: "Taylor", token }]);

    await server.publish(
        crypto.randomUUID(),
        "Shared.md",
        "First\r\nSecond line"
    );
    await server.publish(crypto.randomUUID(), "Other.md", "Another note");

    const { page: reader } = await workspace(t);
    const { page: laptop } = await workspace(t);
    const { page: guest } = await workspace(t);

    const open = (page, name) =>
        page
            .locator(".recent-nav")
            .getByRole("button", { name, exact: true })
            .click();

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

    assert.notEqual(
        await readerCaret.getAttribute("aria-label"),
        await sameUser.getAttribute("aria-label")
    );

    await body.press("ArrowRight");
    await reader.locator(".remote-selection").waitFor({ state: "detached" });

    const beforeCaret = () =>
        sameUser.evaluate((el) => {
            // CodeMirror can replace the caret between Playwright locating it and
            // this callback running. Retry with the current widget on the next poll.
            const line = el.closest(".cm-line");
            if (!el.isConnected || !line) return null;

            const preceding = document.createRange();
            preceding.selectNodeContents(line);
            preceding.setEndBefore(el);

            return preceding.toString();
        });

    await until(async () => (await beforeCaret()) === "Se");

    await laptop.keyboard.insertText("-");
    await until(async () => (await beforeCaret()) === "Se-");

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
    const history = async () =>
        (
            await fetch(url + "/history?page_size=256", {
                headers: server.headers
            })
        ).json();

    const previous = await history();
    const oldest = previous.at(-1).vaultUpdateId;

    const { page } = await workspace(t);

    await server.connect(page, token);
    await page
        .locator(".recent-nav")
        .getByRole("button", { name: "Draft", exact: true })
        .click();
    await page.getByText(/Last edited by browser-test/u).waitFor();

    await page.getByRole("heading", { name: "Draft", exact: true }).click();
    await page.getByLabel("File name").fill("Renamed");
    await page.getByLabel("File name").press("Enter");

    await until(
        async () =>
            (await server.snapshot()).documents[0]?.path === "Renamed.md"
    );

    await page.getByRole("button", { name: "File history" }).click();

    const versions = page
        .getByRole("list", { name: "File versions" })
        .getByRole("listitem");
    const diff = page.getByLabel("Compact diff", { exact: true });

    await versions
        .last()
        .getByRole("button", { name: /Show changes/u })
        .click();
    await diff.waitFor();

    assert.match(await diff.textContent(), /-First draft␍\n-Second line/u);
    assert.match(await diff.textContent(), /\+Edit 1\n/u);

    await page.getByRole("button", { name: "Load older versions" }).click();

    const restore = page.getByRole("button", {
        name: `Restore version ${oldest}`,
        exact: true
    });
    await restore.waitFor();

    assert.equal(await versions.count(), previous.length);

    await versions
        .last()
        .getByRole("button", { name: /Show changes/u })
        .click();
    await page.getByText("File created", { exact: true }).waitFor();
    await diff.waitFor();

    assert.match(await diff.textContent(), /\+First draft␍\n\+Second line/u);

    await restore.click();
    await versions.first().getByText("Taylor", { exact: true }).waitFor();

    await versions
        .first()
        .getByRole("button", { name: /Show changes/u })
        .click();
    await diff.waitFor();

    assert.match(await diff.textContent(), /-Edit 20/u);
    assert.match(await diff.textContent(), /\+First draft/u);

    await page.getByRole("button", { name: "Close dialog" }).click();
    await page
        .getByLabel("Note body")
        .getByText("First draft", { exact: true })
        .waitFor();
    await page.getByText(/Last edited by Taylor/u).waitFor();

    const [restored, ...older] = await history();

    assert.deepEqual(older, previous);
    assert.equal(restored.userId, "Taylor");
    assert.ok(restored.vaultUpdateId > previous[0].vaultUpdateId);

    const content = await fetch(
        url +
            `/versions/${restored.vaultUpdateId}/content?baseStateTag=${encodeURIComponent(restored.stateTag)}`,
        { headers: server.headers }
    );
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
    await page
        .locator(".recent-nav")
        .getByRole("button", { name: "Archive", exact: true })
        .click();
    await page.getByRole("button", { name: "File history" }).click();

    const url = `${server.url}/vaults/default/documents/${id}`;
    const restore = page.getByRole("button", {
        name: `Restore version ${first}`,
        exact: true
    });
    const contentUrl = `${url}/versions/${first}/content?*`;

    await page.route(contentUrl, (route) => route.abort(), { times: 1 });
    await page
        .getByRole("button", { name: /Show changes/u })
        .first()
        .click();
    await page.getByRole("button", { name: "Retry comparison" }).click();
    await page.getByText(/Binary content · 5 B → 2 B/u).waitFor();

    assert.match(
        await page.getByLabel("Compact diff").textContent(),
        /-00 ff 80 0d 0a\n\+01 02/u
    );

    await page.route(
        url,
        async (route) => {
            await server.publish(id, "Archive.bin", Buffer.from([3]));
            await route.continue();
        },
        { times: 1 }
    );

    await restore.click();
    await page
        .getByRole("alert")
        .filter({ hasText: "The file changed" })
        .waitFor();

    const history = await fetch(url + "/history?page_size=256", {
        headers: server.headers
    });

    assert.equal((await history.json()).length, 3);

    const held = Promise.withResolvers();
    const release = Promise.withResolvers();

    await page.route(
        url,
        async (route) => {
            held.resolve();
            await release.promise;
            await route.continue();
        },
        { times: 1 }
    );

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

    await page
        .getByRole("button", { name: "Download file", exact: true })
        .click();
    const download = await downloadEvent;

    assert.deepEqual(await readFile(await download.path()), original);
});
