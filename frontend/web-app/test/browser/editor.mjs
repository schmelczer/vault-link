import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
    root,
    exactButton,
    workspace,
    createNote,
    typeNote,
    importFiles
} from "./fixtures.mjs";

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
        assert.ok(
            await scroller.evaluate((el) => el.scrollHeight <= el.clientHeight)
        );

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
        element.dispatchEvent(
            new ClipboardEvent("paste", {
                clipboardData: data,
                bubbles: true,
                cancelable: true
            })
        );
    });

    assert.deepEqual(await body.locator(".cm-line").allTextContents(), [
        "A1",
        "2",
        "B"
    ]);

    await exactButton(page, "Heading").click();
    await page.getByText("Saved on this device", { exact: true }).waitFor();

    const download = page.waitForEvent("download");
    await exactButton(page, "Download").click();

    assert.equal(
        await readFile(await (await download).path(), "utf8"),
        "A1\r\n## 2\r\nB"
    );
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

    assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth));

    await exactButton(panel, "Replace all").click();
    await page.getByLabel("Note body").getByText("two One stone").waitFor();

    await panel.getByRole("textbox", { name: "Replace" }).press("Escape");
    await panel.waitFor({ state: "hidden" });
});

test("Markdown previews show code, wiki links and editable tables", async (t) => {
    const { page } = await workspace(t);

    const text = [
        "See [[Target]] and [[Target|reference]].",
        "",
        "```js",
        "const message = '[[Target]]'",
        "```",
        "",
        "| Tool | Price | Note |",
        "|---|---:|:---:|",
        "| **Item** | [£12](https://example.org/) | [[Target]] |",
        "| a \\| b || `code` |",
        "",
        "End"
    ].join("\n");

    await importFiles(page, [
        ["Source.md", text],
        ["Target.md", "Hello"]
    ]);

    const tree = page.getByRole("tree");
    await tree.getByRole("treeitem", { name: "Source" }).click();

    const body = page.getByLabel("Note body");
    const table = body.getByRole("table");

    await table.getByRole("columnheader", { name: "Price" }).waitFor();
    assert.equal(await table.locator("strong").innerText(), "Item");

    const price = table.getByRole("link", { name: "£12" });

    assert.equal(await price.getAttribute("href"), "https://example.org/");
    assert.equal(
        await price.evaluate(
            (a) => getComputedStyle(a.parentElement).textAlign
        ),
        "right"
    );
    assert.deepEqual(
        await table.locator("tr").last().locator("td").allTextContents(),
        ["a | b", "", "code"]
    );

    await body.locator(".code-keyword").getByText("const").waitFor();

    assert.equal(await body.locator(".md-fence a").count(), 0);
    assert.equal(await body.getByRole("link", { name: "Target" }).count(), 2);

    await page.setViewportSize({ width: 320, height: 780 });

    assert.ok(
        await page
            .locator(".main-scroll")
            .evaluate((el) => el.scrollWidth <= el.clientWidth)
    );
    assert.ok(
        await page
            .locator(".md-table")
            .evaluate((el) => el.scrollWidth > el.clientWidth)
    );

    await table.getByText("Item").click();

    const cell = table.getByRole("textbox", { name: "Edit table cell" });
    assert.equal(await cell.inputValue(), "Item");

    await cell.pressSequentially("Edited Item");
    await cell.press("Tab");

    assert.equal(await cell.inputValue(), "£12");

    await cell.fill("£14");
    await cell.press("Enter");
    await table.locator("strong").getByText("Edited Item").waitFor();
    await table.getByRole("link", { name: "£14" }).waitFor();

    await body.getByRole("link", { name: "reference" }).click();
    await page.getByRole("heading", { name: "Target" }).waitFor();
    await page.getByLabel("Note body").getByText("Hello").waitFor();
});

test("inline images, quotes, rules and links reveal source and leave code literal", async (t) => {
    const { page } = await workspace(t);

    const text = [
        "> Quoted text",
        "",
        "---",
        "",
        "[Example](https://example.org/) and https://example.com",
        "",
        "![Sample](<Photo%20one.png>)",
        "",
        "![[Photo one.png]]",
        "",
        "```md",
        "> unchanged",
        "---",
        "![[Photo one.png]]",
        "```"
    ].join("\n");

    await importFiles(page, [
        ["Readme.md", text],
        ["Photo one.png", await readFile(new URL("icon-192.png", root))]
    ]);
    await page.getByRole("treeitem", { name: "Readme" }).click();

    const body = page.getByLabel("Note body");
    await body
        .locator(".md-blockquote")
        .getByText("Quoted text")
        .first()
        .waitFor();

    const rule = body.getByRole("separator");
    await rule.waitFor();

    const link = body.getByRole("link", { name: "Example", exact: true });

    assert.equal(await link.getAttribute("href"), "https://example.org/");
    assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
    assert.equal(await body.getByRole("link").count(), 2);

    await body.getByAltText("Sample").evaluate((img) => img.decode());
    await body.getByAltText("Photo one.png").evaluate((img) => img.decode());

    assert.equal(await body.locator(".md-fence img, .md-fence hr").count(), 0);

    await link.click({ modifiers: ["Alt"] });
    await link.waitFor({ state: "hidden" });

    assert.match(
        await body.innerText(),
        /\[Example\]\(https:\/\/example\.org\/\)/u
    );

    await body.blur();
    await link.waitFor();

    await body.getByAltText("Sample").click();
    await body.getByText("![Sample](<Photo%20one.png>)").waitFor();

    await body.blur();
    await rule.click();
    await rule.waitFor({ state: "hidden" });
    await body.blur();
    await rule.waitFor();

    await body.locator(".md-blockquote").first().click();
    assert.match(
        await body.locator(".cm-line").first().innerText(),
        /^> Quoted text/u
    );
});

test("wiki autocomplete fills a link and stays out of code", async (t) => {
    const { page } = await workspace(t);

    await importFiles(page, [["Destination.md", "Welcome"]]);
    await createNote(page, "Start");
    await page.keyboard.type("[[Des");

    const choice = page.getByRole("option").filter({ hasText: "Destination" });
    await choice.waitFor();

    // CodeMirror ignores Enter during the first 75 ms after opening completions.
    await delay(100);
    await page.keyboard.press("Enter");

    const body = page.getByLabel("Note body");
    const link = body.getByRole("link", { name: "Destination" });

    await link.waitFor();
    await page.keyboard.insertText("\n\n```js\n[[Des");
    await delay(250);

    assert.equal(await choice.count(), 0);

    await link.click();
    await page.getByRole("heading", { name: "Destination" }).waitFor();
});

test("selection formatting and folding respect heading boundaries", async (t) => {
    const { page } = await workspace(t);

    await importFiles(page, [
        [
            "Draft.md",
            "Intro\n\n## First\n\nHidden\n\n### Child\n\nNested\n\n## Second\n\nStill here"
        ]
    ]);
    await page.getByRole("treeitem", { name: "Draft" }).click();

    const body = page.getByLabel("Note body");
    await exactButton(body, "Collapse heading").first().click();
    await body
        .getByText("Hidden", { exact: true })
        .waitFor({ state: "hidden" });
    await body.getByText("Still here").waitFor();

    await exactButton(body, "Expand heading").click();
    await body.getByText("Hidden", { exact: true }).waitFor();

    await body.getByText("Intro", { exact: true }).dblclick();
    await exactButton(page, "Selection Bold").click();
    await body.blur();
    await exactButton(page, "Find in note").click();

    assert.match(await body.innerText(), /\*\*Intro\*\*/u);
});
