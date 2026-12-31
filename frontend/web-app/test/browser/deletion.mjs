import assert from "node:assert/strict";
import { test } from "node:test";
import { exactButton, workspace, syncServer, until } from "./fixtures.mjs";

test("recently deleted files restore to a free path without overwriting a replacement", async (t) => {
    const server = await syncServer(t);
    const { page } = await workspace(t);
    const dialog = page.getByRole("dialog");
    const original = crypto.randomUUID();

    await server.publish(original, "Draft.md", "original bytes");
    await server.connect(page);
    await exactButton(page.locator(".recent-nav"), "Draft").click();
    await exactButton(page, "Delete file").click();
    await exactButton(dialog, "Delete file").click();
    await until(async () => !(await server.snapshot()).documents.length);

    await server.publish(crypto.randomUUID(), "Draft.md", "replacement");
    await exactButton(page.locator(".recent-nav"), "Draft").waitFor();
    await exactButton(page, "Recently deleted").click();

    await dialog.getByText("1 file · 14 B").waitFor();
    await dialog.getByText(/Deleted by browser-test/u).waitFor();
    await exactButton(dialog, "Restore Draft.md").click();
    assert.equal(
        await dialog.getByLabel("Restore to").inputValue(),
        "Draft.md"
    );

    await exactButton(dialog, "Restore file").click();
    await dialog.getByRole("alert").filter({ hasText: "conflicts" }).waitFor();
    await dialog.getByLabel("Restore to").fill("Recovered.md");
    await exactButton(dialog, "Restore file").click();

    await dialog.getByText("No recently deleted files.").waitFor();
    await exactButton(dialog, "Close dialog").click();
    await exactButton(page.locator(".recent-nav"), "Recovered").click();
    await page.getByLabel("Note body").getByText("original bytes").waitFor();

    const { documents } = await server.snapshot();
    assert.deepEqual(documents.map((doc) => doc.path).sort(), [
        "Draft.md",
        "Recovered.md"
    ]);
    assert.ok(documents.every((doc) => doc.documentId !== original));
});

test("a large folder deletion syncs after the usual folder confirmation", async (t) => {
    const server = await syncServer(t);
    const { page } = await workspace(t);
    const dialog = page.getByRole("dialog");

    for (let i = 0; i < 20; i++) {
        await server.publish(crypto.randomUUID(), "Batch/" + i + ".md", "note");
    }

    await server.connect(page);
    await page.locator(".recent-nav").getByRole("button").first().click();
    await exactButton(page.locator(".breadcrumbs"), "Batch").click();

    await exactButton(page, "Delete folder").click();
    await exactButton(dialog, "Delete folder").click();

    await until(async () => !(await server.snapshot()).documents.length);
    await exactButton(page, "Up to date").waitFor();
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
    await dialog
        .getByRole("alert")
        .filter({ hasText: "file changed" })
        .waitFor();

    await exactButton(dialog, "Cancel").click();
    await exactButton(page.locator(".breadcrumbs"), "Old").click();
    await exactButton(page, "Delete folder").click();
    await server.publish(crypto.randomUUID(), "Old/B.md", "new note");
    await page
        .locator(".file-list strong")
        .filter({ hasText: /^B$/u })
        .waitFor();

    await exactButton(dialog, "Delete folder").click();
    await dialog
        .getByRole("alert")
        .filter({ hasText: "folder changed" })
        .waitFor();

    await exactButton(dialog, "Cancel").click();
    assert.deepEqual(
        (await server.snapshot()).documents.map((doc) => doc.path).sort(),
        ["Old/A.md", "Old/B.md"]
    );

    await exactButton(page.locator(".recent-nav"), "A").click();
    await exactButton(page, "Delete file").click();
    await exactButton(dialog, "Delete file").click();
    await until(async () => (await server.snapshot()).documents.length === 1);

    assert.equal((await server.snapshot()).documents[0].path, "Old/B.md");
});
