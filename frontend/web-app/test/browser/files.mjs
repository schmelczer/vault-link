import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    exactButton,
    workspace,
    createNote,
    typeNote,
    syncServer,
    importFiles
} from "./fixtures.mjs";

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

        observer.observe(document.body, {
            subtree: true,
            childList: true,
            attributes: true
        });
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
    assert.ok(
        await page.evaluate(() =>
            window.importProgress.some(
                ([done, total]) => done === 100 && total === 105
            )
        )
    );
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

    await server.publish(
        crypto.randomUUID(),
        "Archive/Notes.md",
        "Older notes"
    );
    await server.connect(page, token);
    await projects.getByText("Last edited by Taylor").waitFor();

    assert.equal(await modified(projects), original);

    await page.getByLabel("Sort files").selectOption("recent");
    await server.publish(
        crypto.randomUUID(),
        "Projects/Drafts/Plan.md",
        "New plan"
    );
    await projects.getByText("Last edited by browser-test").waitFor();

    const latest = await modified(projects);

    assert.ok(Date.parse(latest) > Date.parse(original));
    assert.deepEqual(await list.locator("strong").allTextContents(), [
        "Projects",
        "Archive"
    ]);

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

test("undecodable Markdown can be downloaded intact and import retries skip duplicates", async (t) => {
    const { page } = await workspace(t);
    const bytes = Buffer.from([255, 254, 0, 1]);

    await importFiles(page, [
        ["Broken.md", bytes],
        ["Broken.md", "duplicate"],
        ["Other.md", "OK"]
    ]);
    await page
        .getByRole("status")
        .filter({ hasText: "already exists" })
        .waitFor();
    await page.getByRole("treeitem", { name: "Other", exact: true }).waitFor();

    await exactButton(page.locator(".recent-nav"), "Broken").click();
    await page.getByText(/invalid UTF-8/u).waitFor();

    const download = page.waitForEvent("download");
    await exactButton(page, "Download file").click();

    assert.deepEqual(await readFile(await (await download).path()), bytes);
});

test("suggested names skip occupied folders and portable filename aliases", async (t) => {
    const { page } = await workspace(t);
    const item = (name) => page.getByRole("treeitem", { name, exact: true });

    await exactButton(page, "New folder").click();
    await page.getByLabel("Folder name").fill("Untitled.md");
    await exactButton(page, "Create folder").click();
    await page
        .getByRole("heading", { name: "Untitled.md", exact: true })
        .waitFor();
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
    const { page } = await workspace(t);

    await importFiles(page, [
        ["Alpha.md", "Contents"],
        ["Beta.md", "Keep"]
    ]);

    const menu = page.getByRole("menu");
    const option = (name) => menu.getByRole("menuitem", { name, exact: true });
    const item = (name) => page.getByRole("treeitem", { name, exact: true });

    await item("Alpha").click({ button: "right" });
    await option("Duplicate").click();

    await item("Alpha copy").press("Shift+F10");
    await option("Rename").click();
    await page.getByLabel("File path").fill("Renamed");
    await exactButton(page.getByRole("dialog"), "Save").click();

    await exactButton(page, "Actions for Renamed").click();
    await option("Star file").click();
    await exactButton(
        page.locator('[aria-label="Starred files"]'),
        "Renamed"
    ).waitFor();

    await item("Beta").click();
    await item("Renamed").click({ button: "right" });
    await option("Delete file").click();
    await exactButton(page.getByRole("dialog"), "Delete file").click();
    await item("Renamed").waitFor({ state: "hidden" });
    await page.getByLabel("Note body").getByText("Keep").waitFor();

    await exactButton(page, "VaultLink").click({ button: "right" });

    assert.equal(await menu.getAttribute("aria-label"), "Workspace root");

    await option("New folder").click();
    await page.getByLabel("Folder name").fill("Shelf");
    await exactButton(page, "Create folder").click();

    await item("Shelf").click({ button: "right" });
    await option("New note").click();
    await page.getByLabel("Note name").fill("Book");
    await exactButton(page, "Create note").click();
    await page.getByRole("heading", { name: "Book" }).waitFor();
    await exactButton(page.locator(".breadcrumbs"), "Shelf").waitFor();
});

test("bulk file selection supports range, ZIP, starring, moves, deletion and undo", async (t) => {
    const { page } = await workspace(t);
    page.setDefaultTimeout(3000);

    await exactButton(page, "New folder").click();
    await page.getByLabel("Folder name").fill("Archive");
    await exactButton(page, "Create folder").click();
    await exactButton(page, "Workspace root").click();
    await importFiles(page, [
        ["One.md", "First"],
        ["Two.md", "Second"],
        ["Three.md", "Third"]
    ]);

    const row = (name) =>
        page.locator(".file-list .file-row").filter({ hasText: name });

    await row("One").click({ modifiers: ["Meta"] });
    await row("Two").click({ modifiers: ["Shift"] });
    await page.getByText("3 selected").waitFor();

    await row("Three").click({ modifiers: ["Meta"] });
    await page.getByText("2 selected").waitFor();

    const download = page.waitForEvent("download");

    await exactButton(page, "Download selected files").click();

    const { unzipSync } = await import("fflate");
    const archive = unzipSync(await readFile(await (await download).path()));

    assert.equal(new TextDecoder().decode(archive["Two.md"]), "Second");
    assert.deepEqual(Object.keys(archive).sort(), ["One.md", "Two.md"]);

    await exactButton(page, "Star selected files").click();
    await page.locator(".file-list .starred").nth(1).waitFor();

    assert.equal(await page.locator(".file-list .starred").count(), 2);

    const undo = exactButton(page, "Undo file action");
    await undo.click();
    await page
        .locator(".file-list .starred")
        .first()
        .waitFor({ state: "hidden" });

    await page.getByLabel("Select One.md").click();
    await page.getByLabel("Select Two.md").click();
    await row("Two").dragTo(row("Archive"));
    await row("One").waitFor({ state: "hidden" });
    await row("Two").waitFor({ state: "hidden" });

    await undo.click();
    await row("One").waitFor();
    await row("Two").waitFor();

    await page.keyboard.press("Escape");
    await page.getByLabel("Select Three.md").click();
    await exactButton(page, "Select all").click();

    await exactButton(page, "Delete selected files").click();
    await exactButton(page.getByRole("dialog"), "Delete files").click();
    await row("Three").waitFor({ state: "hidden" });

    await undo.click();
    await row("Two").click();
    await page.getByLabel("Note body").getByText("Second").waitFor();
});
