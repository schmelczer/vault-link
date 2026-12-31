import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import {
    root,
    exactButton,
    workspace,
    createNote,
    typeNote,
    importFiles
} from "./fixtures.mjs";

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
    await page
        .getByRole("dialog")
        .getByText("Empty", { exact: true })
        .waitFor();

    await input.press("Enter");
    await main.getByRole("heading", { name: "Empty", exact: true }).waitFor();

    assert.match(page.url(), /#folder=Projects%2FEmpty$/u);
});

test("image thumbnails load in file lists, tree, recent files and search", async (t) => {
    const { page } = await workspace(t);

    await importFiles(page, [
        ["Photo.png", await readFile(new URL("icon-192.png", root))]
    ]);

    for (const scope of ["main", "[role=tree]", ".recent-nav"]) {
        await page
            .locator(scope + " .thumbnail img")
            .evaluate((img) => img.decode());
    }

    await page.locator(".searchbox").click();
    await page.locator("dialog .thumbnail img").evaluate((img) => img.decode());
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

        const fits = await page
            .locator(".main-scroll")
            .evaluate(
                (el) =>
                    el.scrollHeight <= el.clientHeight &&
                    el.scrollWidth <= el.clientWidth
            );
        const box = await photo.boundingBox();
        const frame = await page.locator(".preview").boundingBox();

        assert.ok(fits, `Photo overflowed at ${size.width} × ${size.height}`);
        assert.ok(Math.abs(box.width - box.height * 0.75) <= 1);
        assert.ok(
            box.width >= frame.width * 0.85 || box.height >= frame.height * 0.85
        );
    }

    await exactButton(page, "Download file").waitFor();
    await photo.click();

    const dialog = page.getByRole("dialog", { name: "Image preview" });
    await dialog.getByRole("img").evaluate((img) => img.decode());

    assert.ok(
        await dialog.evaluate((el) => el.scrollHeight <= el.clientHeight)
    );
});

test("the PDF frame fills the remaining workspace on desktop and mobile", async (t) => {
    const { page } = await workspace(t);
    const title = "A very long title ".repeat(5).trim();

    await importFiles(page, [[title + ".pdf", "%PDF-1.4\n%%EOF"]]);
    await page.getByRole("treeitem", { name: title }).click();

    const frame = page.locator(".pdf-viewer");
    await frame.waitFor();

    for (const size of [
        { width: 1440, height: 900 },
        { width: 375, height: 812 }
    ]) {
        await page.setViewportSize(size);

        const area = await page.locator(".main-scroll").boundingBox();
        const box = await frame.boundingBox();

        assert.ok(Math.abs(box.width - area.width) <= 1);
        assert.ok(box.height >= area.height * 0.8);
        assert.ok(Math.abs(box.y + box.height - size.height) <= 1);
    }

    await exactButton(page, "Download file").waitFor();
});

test("Quick Look previews notes, images and PDFs with keyboard navigation", async (t) => {
    const { page } = await workspace(t);

    await importFiles(page, [
        ["A.md", "**Draft preview**\n\n- [ ] review"],
        ["B.png", await readFile(new URL("icon-192.png", root))],
        ["C.pdf", "%PDF-1.5"]
    ]);

    const row = page
        .locator(".file-list .file-row")
        .filter({ has: page.getByText("A", { exact: true }) });

    await row.press("Space");

    const dialog = page.getByRole("dialog", { name: "Quick Look" });
    await dialog.getByText("Draft preview", { exact: true }).waitFor();

    assert.ok(await dialog.getByRole("checkbox").isDisabled());

    await page.keyboard.press("ArrowRight");
    await dialog.getByRole("img").evaluate((img) => img.decode());
    await page.keyboard.press("ArrowRight");
    await dialog.locator("iframe").waitFor();

    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await row.waitFor();

    assert.equal(new URL(page.url()).hash, "");
});

test("backlinks open referencing notes and unresolved links create a destination", async (t) => {
    const { page } = await workspace(t);

    await importFiles(page, [
        ["Guide.md", "[[New page]]"],
        ["Other.md", "[Guide](Guide.md)"],
        ["Literal.md", "\u0060[[Guide]]\u0060"]
    ]);
    await page.getByRole("treeitem", { name: "Guide" }).click();

    const backlinks = page.getByRole("region", { name: "Backlinks" });
    await exactButton(backlinks, "Other").waitFor();

    assert.equal(await backlinks.getByRole("button").count(), 1);

    await page.getByTitle("Create note New page").click();
    await page.getByRole("heading", { name: "New page" }).waitFor();

    await exactButton(backlinks, "Guide").click();
    await page.getByRole("link", { name: "New page" }).waitFor();
});
