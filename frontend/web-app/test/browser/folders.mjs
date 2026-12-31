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
    assert.deepEqual(await trail.locator("button, h1").allTextContents(), [
        "Projects",
        "Library"
    ]);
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

test("the sidebar can expand and collapse all and drag an open file into another folder", async (t) => {
    const { page } = await workspace(t);

    await exactButton(page, "New folder").click();
    await page.getByLabel("Folder name").fill("A/Nested");
    await exactButton(page, "Create folder").click();

    const tree = page.getByRole("tree");
    const item = (name) => tree.getByRole("treeitem", { name, exact: true });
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

test("folder drag moves nested contents and keeps the active path and note", async (t) => {
    const { page } = await workspace(t);
    const tree = page.getByRole("tree");
    const item = (name) => tree.getByRole("treeitem", { name, exact: true });
    const nav = page.getByRole("navigation", { name: "Folder path" });

    for (const path of ["Archive", "Work/Empty"]) {
        await exactButton(page, "New folder").click();
        await page.getByLabel("Folder name").fill(path);
        await exactButton(page, "Create folder").click();
        await nav
            .getByRole("heading", { name: path.split("/").pop() })
            .waitFor();

        await exactButton(page, "Workspace root").click();
    }

    const row = (name) => exactButton(page.locator(".file-list"), name);

    await row("Work").dragTo(row("Archive"));
    await row("Work").waitFor({ state: "hidden" });
    await row("Archive").click();
    await row("Work").click();
    await row("Empty").waitFor();

    await item("Work").dragTo(item("Empty"));
    await row("Empty").waitFor();

    await item("Work").dragTo(exactButton(page, "VaultLink"));
    await exactButton(nav, "Archive").waitFor({ state: "hidden" });

    await exactButton(page, "Undo file action").click();

    await exactButton(nav, "Archive").waitFor();
    await nav.getByRole("heading", { name: "Work" }).waitFor();
    await row("Empty").waitFor();

    await item("Work").dragTo(exactButton(page, "VaultLink"));
    await exactButton(nav, "Archive").waitFor({ state: "hidden" });

    await createNote(page, "Draft");
    await page.keyboard.insertText("Still writing");
    await item("Work").dragTo(item("Archive"));
    await exactButton(nav, "Archive").waitFor();

    await page.reload();
    await page.getByLabel("Note body").getByText("Still writing").waitFor();

    await exactButton(nav, "Work").click();
    await row("Empty").waitFor();
});
