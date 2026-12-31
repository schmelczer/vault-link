import assert from "node:assert/strict";
import { test } from "node:test";
import {
    exactButton,
    workspace,
    createNote,
    syncServer,
    until,
    importFiles,
    downloadNote,
    pasteText
} from "./fixtures.mjs";

test("cell edits preserve a table with empty, short and pipe-containing cells", async (t) => {
    const { page } = await workspace(t);

    await importFiles(page, [
        [
            "Grid.md",
            "Name | Qty | Note\n---|---|---\nA || C\nB | 2\n| **Item** |"
        ]
    ]);
    await page.getByRole("treeitem", { name: "Grid" }).click();

    const table = page.getByRole("table");
    const input = table.getByRole("textbox", { name: "Edit table cell" });

    await table.getByRole("columnheader", { name: "Name" }).click();
    await input.fill("");
    await input.press("Tab");
    await input.fill("Ignore");
    await input.press("Escape");

    assert.deepEqual(await table.locator("th").allTextContents(), [
        "",
        "Qty",
        "Note"
    ]);

    const rows = table.locator("tbody tr");
    const row = (i) => rows.nth(i).locator("td");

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
    await page.getByRole("treeitem", { name: "Grid" }).click();
    await table.waitFor();

    assert.deepEqual(await row(0).allTextContents(), ["A", "A | B", "C"]);
    assert.deepEqual(await row(1).allTextContents(), ["B", "2", "Third"]);
    assert.deepEqual(await row(2).allTextContents(), ["", "", "New"]);
});

test("pasted Markdown tables render immediately and allow typing below", async (t) => {
    const { page } = await workspace(t);

    await createNote(page, "Paste");

    const body = page.getByLabel("Note body");

    await body.evaluate((element) => {
        const data = new DataTransfer();
        data.setData(
            "text/plain",
            "| First | Second |\n| --- | --- |\n| A | B |"
        );
        element.dispatchEvent(
            new ClipboardEvent("paste", {
                clipboardData: data,
                bubbles: true,
                cancelable: true
            })
        );
    });

    const table = body.getByRole("table");
    await table.waitFor();

    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("After the table");
    await body.locator(".cm-line").getByText("After the table").waitFor();

    assert.deepEqual(await table.locator("td").allTextContents(), ["A", "B"]);

    await table.getByText("B", { exact: true }).click();

    const input = table.getByRole("textbox");
    await input.fill("Edited");
    await input.press("Enter");

    assert.deepEqual(await table.locator("td").allTextContents(), [
        "A",
        "Edited"
    ]);
});

test("properties and saved folder tables edit the same Markdown pages", async (t) => {
    const { page } = await workspace(t);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));

    await importFiles(page, [
        [
            "Alpha.md",
            "---\nstatus: Planned # keep me\npoints: 12\ndue: 2026-01-02\nready: false\ntags: [one, two]\n---\nAlpha body"
        ],
        ["Beta.md", "---\nstatus: Done\npoints: 3\n---\nBeta body"],
        ["Ignored.txt", "Not a page"]
    ]);

    await page
        .locator(".file-list .file-row")
        .getByText("Alpha", { exact: true })
        .waitFor();
    await exactButton(page, "View as table").click();

    const grid = page.getByRole("table");
    const button = (name) => exactButton(page, name);
    const field = (name) => page.getByLabel(name, { exact: true });

    await exactButton(grid, "Sort by points").click();
    assert.deepEqual(
        (await grid.getByRole("rowheader").allTextContents()).map((s) =>
            s.trim()
        ),
        ["Beta", "Alpha"]
    );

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
    await button("Save changes").waitFor({ state: "hidden" });
    await field("priority · Alpha").waitFor();

    await page.reload();
    await field("priority · Alpha").waitFor();

    assert.equal(await field("priority · Alpha").inputValue(), "High");

    await exactButton(grid, "Alpha").click();
    await field("Note body").getByText("Updated Alpha body").waitFor();

    assert.deepEqual(errors, []);
});

test("a new folder table can create typed columns and rows on mobile", async (t) => {
    const { page } = await workspace(t, undefined, {
        viewport: { width: 390, height: 844 }
    });
    const button = (name) => exactButton(page, name);

    await button("View as table").click();
    await button("New column").click();
    await page.getByLabel("Property name").fill("deadline");
    await page.getByLabel("Property type").selectOption("date");
    await button("Create column").click();

    await button("New row").click();
    await page.getByLabel("Row name").fill("Book trip");
    await button("Create row").click();
    await page.getByLabel("deadline", { exact: true }).fill("2026-08-12");
    await button("Back to table").click();

    const date = page.getByLabel("deadline · Book trip");
    await date.waitFor();

    await until(async () => (await date.inputValue()) === "2026-08-12");
    await button("View as files").click();
    await page.locator(".file-row").getByText("Book trip").waitFor();
});

test("spreadsheet paste and table structure controls change Markdown", async (t) => {
    const { page } = await workspace(t);
    page.setDefaultTimeout(3000);

    await createNote(page, "Sheet");

    const body = page.getByLabel("Note body");
    await pasteText(body, "Name\tAmount\nItem\t50");

    const grid = body.getByRole("table");
    await grid.getByText("50", { exact: true }).click();
    await exactButton(body, "Align column right").click();

    assert.equal(
        await grid
            .locator("td")
            .last()
            .evaluate((td) => td.style.textAlign),
        "right"
    );

    await exactButton(body, "Add row below").click();
    await exactButton(body, "Add column to the right").click();

    assert.equal(await grid.locator("td").count(), 6);

    await grid.getByText("50", { exact: true }).click();
    await pasteText(grid.getByRole("textbox"), "19\tMy | label\n20\tDone");

    assert.deepEqual(await grid.locator("td").allTextContents(), [
        "Item",
        "19",
        "My | label",
        "",
        "20",
        "Done"
    ]);

    const first = grid.locator("th").first();
    const width = (await first.boundingBox()).width;

    await exactButton(grid, "Resize column 1").press("ArrowRight");
    assert.ok((await first.boundingBox()).width > width);

    await grid.getByText("Done").click();
    await exactButton(body, "Remove row").click();
    await exactButton(body, "Remove column").click();
    await page.getByText("Saved on this device", { exact: true }).waitFor();

    assert.deepEqual(await grid.locator("td").allTextContents(), [
        "Item",
        "19"
    ]);

    await page.reload();
    await grid.waitFor();

    assert.deepEqual(await grid.locator("td").allTextContents(), [
        "Item",
        "19"
    ]);
});

test("saved .base tables and cell edits sync between workspaces", async (t) => {
    const server = await syncServer(t);
    await server.publish(
        crypto.randomUUID(),
        "Note.md",
        "---\nstatus: Planned\n---\nBody"
    );

    const { page: first } = await workspace(t);
    const { page: second } = await workspace(t);

    await server.connect(first);
    await exactButton(first, "View as table").click();
    await first.getByLabel("status · Note").waitFor();

    await exactButton(first, "Save view").click();
    await first.getByLabel("View name").fill("Tasks");
    await exactButton(first, "Save .base file").click();
    await until(async () =>
        (await server.snapshot()).documents.some(
            (doc) => doc.path === "Tasks.base"
        )
    );

    await server.connect(second);
    await second
        .locator(".file-row")
        .getByText("Tasks", { exact: true })
        .click();

    const cell = second.getByLabel("status · Note");
    await cell.fill("Finished");
    await cell.press("Enter");
    await until(
        async () =>
            (await first.getByLabel("status · Note").inputValue()) ===
            "Finished"
    );

    await exactButton(first.getByRole("table"), "Note").click();
    await first.getByLabel("Note body").getByText("Body").waitFor();

    assert.equal(
        await first.getByLabel("status", { exact: true }).inputValue(),
        "Finished"
    );
});

test("the property editor preserves body drafts and allows malformed YAML to be repaired", async (t) => {
    const { page } = await workspace(t);
    const button = (name) => exactButton(page, name);
    const body = page.getByLabel("Note body");

    await createNote(page, "New page");
    await page.keyboard.insertText("Original body");

    await button("Add property").click();
    await page.getByLabel("Property name").fill("owner");
    await button("Create property").click();
    await page.getByLabel("owner", { exact: true }).fill("Jane");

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

    assert.equal(await button("Add property").count(), 0);
    assert.match(await body.innerText(), /invalid:/u);

    await body.press("ControlOrMeta+a");
    await page.keyboard.insertText("---\nowner: Jane\n---\nText");
    await button("Show properties").click();

    assert.equal(
        await page.getByLabel("owner", { exact: true }).inputValue(),
        "Jane"
    );
    assert.equal(await body.innerText(), "Text");
    assert.equal(await button("Markdown source").count(), 0);
});
