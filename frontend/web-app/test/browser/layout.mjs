import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import {
    root,
    exactButton,
    workspace,
    createNote,
    importFiles
} from "./fixtures.mjs";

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
        await page
            .getByRole("heading", { name: "History", exact: true })
            .waitFor();
    }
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
    await exactButton(page, "VaultLink").click();
    await page.goto(bookmark);
    await page
        .getByRole("heading", { name: "Bookmarked", exact: true })
        .waitFor();
});

test("appearance follows the system by default and remembers a manual theme", async (t) => {
    const { page } = await workspace(t, undefined, { colorScheme: "dark" });
    const settings = exactButton(page, "Workspace settings");
    const themes = page.getByRole("radiogroup", { name: "Appearance" });
    const system = themes.getByRole("radio", { name: "System" });
    const light = themes.getByRole("radio", { name: "Light" });
    const dark = themes.getByRole("radio", { name: "Dark" });
    const scheme = () =>
        page.evaluate(
            () => getComputedStyle(document.documentElement).colorScheme
        );

    await settings.click();

    assert.ok(await system.isChecked());
    assert.equal(await scheme(), "dark");

    await system.press("ArrowRight");

    assert.ok(await light.isChecked());
    assert.equal(await scheme(), "light");

    await page.reload();
    await settings.click();

    assert.ok(await light.isChecked());
    assert.equal(await scheme(), "light");

    await page.setViewportSize({ width: 375, height: 800 });
    const positions = await themes.getByRole("radio").evaluateAll((radios) =>
        Object.fromEntries(
            radios.map((radio) => {
                const { x, y } = radio.getBoundingClientRect();

                return [radio.value, { x, y }];
            })
        )
    );

    assert.equal(positions.system.y, positions.light.y);
    assert.equal(positions.light.y, positions.dark.y);
    assert.ok(
        positions.system.x < positions.light.x &&
            positions.light.x < positions.dark.x
    );

    await page.emulateMedia({ colorScheme: "light" });
    await dark.check();

    assert.equal(await scheme(), "dark");

    await system.check();

    assert.equal(await scheme(), "light");

    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator('html[data-theme="dark"]').waitFor();

    assert.ok(await system.isChecked());
    assert.equal(await scheme(), "dark");
});

test("desktop resize and single breadcrumb trail survive reload", async (t) => {
    const { page } = await workspace(t);
    const divider = page.getByRole("separator", { name: "Resize sidebar" });
    const aside = page.locator("aside");

    const width = (await aside.boundingBox()).width;
    const { x, y } = await divider.boundingBox();

    await page.mouse.move(x + 4, y + 40);
    await page.mouse.down();
    await page.mouse.move(x + 84, y + 40);
    await page.mouse.up();

    assert.equal((await aside.boundingBox()).width, width + 80);

    await exactButton(page, "New folder").click();
    await page.getByLabel("Folder name").fill("One/Two/Three");
    await exactButton(page, "Create folder").click();
    await page.getByRole("heading", { name: "Three" }).waitFor();

    await page.reload();

    const nav = page.getByRole("navigation", { name: "Folder path" });
    await nav.getByRole("heading", { name: "Three" }).waitFor();

    assert.equal(await page.locator("main nav").count(), 1);
    assert.equal((await aside.boundingBox()).width, width + 80);

    await divider.press("ArrowLeft");
    assert.equal((await aside.boundingBox()).width, width + 64);

    await divider.dblclick();
    assert.equal((await aside.boundingBox()).width, width);

    await exactButton(nav, "One").click();
    await page.getByRole("heading", { name: "One" }).waitFor();
});

test("the editor layout preview follows all three sliders and resets", async (t) => {
    const { page } = await workspace(t);
    const preview = page.getByRole("document", { name: "Editor preview" });
    const width = page.getByRole("slider", { name: /Line width/u });

    function layout() {
        return preview.evaluate((el) => {
            const style = getComputedStyle(el);

            return {
                size: style.fontSize,
                leading:
                    parseFloat(style.lineHeight) / parseFloat(style.fontSize),
                width: el.clientWidth
            };
        });
    }

    await exactButton(page, "Workspace settings").click();
    await page.getByText("Editor layout", { exact: true }).click();
    const initial = await layout();

    await page.getByText("80ch", { exact: true }).waitFor();

    await page.getByRole("slider", { name: /Font size/u }).press("End");
    await page.getByRole("slider", { name: /Line spacing/u }).press("End");
    await width.press("Home");
    const narrow = await layout();

    assert.equal(narrow.size, "24px");
    assert.ok(Math.abs(narrow.leading - 2.2) < 0.01);
    assert.ok(narrow.width < initial.width);

    await width.press("End");

    assert.ok((await layout()).width > initial.width);

    await exactButton(page, "Reset layout").click();

    assert.deepEqual(await layout(), initial);
});

test("saved widths use ch and the text column scales with the editor font", async (t) => {
    const { page } = await workspace(t, undefined, {
        viewport: { width: 1600, height: 900 }
    });
    const spacing = page.getByRole("slider", { name: /Line spacing/u });

    async function textWidth(size) {
        const dimensions = await page
            .getByLabel("Note body")
            .evaluate(async (el) => {
                const column = el.closest(".document-column");
                const ruler = document.createElement("span");
                ruler.style.cssText =
                    "position: absolute; visibility: hidden; width: 70ch";
                column.append(ruler);

                await document.fonts.ready;
                const fontSize = getComputedStyle(column).fontSize;
                const expected = ruler.getBoundingClientRect().width;
                const width = el.getBoundingClientRect().width;

                ruler.remove();

                return { fontSize, expected, width };
            });

        assert.equal(dimensions.fontSize, size);
        assert.ok(Math.abs(dimensions.width - dimensions.expected) < 2);

        return dimensions.width;
    }

    await createNote(page, "Line width");
    await page.evaluate(() => {
        localStorage.setItem(
            "vaultlink-reading",
            JSON.stringify({ size: 16, leading: 1.5, width: 70 })
        );
    });

    await page.reload();
    const initial = await textWidth("16px");

    await exactButton(page, "Workspace settings").click();
    await page.getByText("Editor layout", { exact: true }).click();

    await page.getByText("70ch", { exact: true }).waitFor();
    assert.equal(await spacing.inputValue(), "1.5");

    await page.getByRole("slider", { name: /Font size/u }).press("End");
    await exactButton(page, "Close dialog").click();
    await page.reload();
    const enlarged = await textWidth("24px");

    assert.ok(enlarged > initial);
    assert.equal(
        (await page.locator(".editor-foot").boundingBox()).width,
        enlarged
    );

    await page.setViewportSize({ width: 320, height: 780 });

    assert.ok(
        await page
            .locator(".main-scroll")
            .evaluate((el) => el.scrollWidth <= el.clientWidth)
    );
});

test("inline image size and editor preferences persist, previews and sync activity open", async (t) => {
    const { page } = await workspace(t);
    page.setDefaultTimeout(3000);

    await importFiles(page, [
        ["Draft.md", "![Map](photo.png)"],
        ["photo.png", await readFile(new URL("icon-192.png", root))]
    ]);
    await page.getByRole("treeitem", { name: "Draft" }).click();

    const body = page.getByLabel("Note body");
    const img = body.getByAltText("Map");

    await img.evaluate((image) => image.decode());
    await exactButton(body, "Resize image").press("ArrowLeft");
    await body.locator('img[width="168"]').waitFor();

    await exactButton(body, "View full image").click();
    await page
        .getByRole("dialog", { name: "Image preview" })
        .getByAltText("Map")
        .waitFor();

    await page.keyboard.press("Escape");

    await exactButton(page, "Workspace settings").click();
    await page.getByText("Editor layout", { exact: true }).click();
    await page.getByRole("slider", { name: /Font size/u }).press("ArrowRight");
    await exactButton(page, "Close dialog").click();

    await page.reload();
    await body.locator('img[width="168"]').waitFor();

    assert.equal(
        await body.evaluate((el) => getComputedStyle(el).fontSize),
        "17px"
    );

    await page.locator(".sync-pill").click();
    await exactButton(page, "Manage sync").click();
    await page.getByRole("radiogroup", { name: "Appearance" }).waitFor();
});

test("drag handles resize wiki images and columns, and formatting stays visible on mobile", async (t) => {
    const { page } = await workspace(t, undefined, {
        viewport: { width: 375, height: 800 },
        colorScheme: "dark"
    });
    const text =
        "![[Sample.png]]\n\n| First | Second |\n| --- | --- |\n| Hi | Bye |\n\n" +
        "A long note\n".repeat(100);

    await importFiles(page, [
        ["Draft.md", text],
        ["Sample.png", await readFile(new URL("icon-192.png", root))]
    ]);
    await page
        .getByRole("treeitem", { name: "Draft" })
        .waitFor({ state: "hidden" });
    await page
        .locator(".file-list .file-row")
        .filter({ hasText: "Draft" })
        .click();

    const body = page.getByLabel("Note body");
    await body.getByRole("img").evaluate((image) => image.decode());

    async function resize(name, distance) {
        const handle = exactButton(body, name);
        await handle.scrollIntoViewIfNeeded();

        const { x, y, width, height } = await handle.boundingBox();

        await page.mouse.move(x + width / 2, y + height / 2);
        await page.mouse.down();
        await page.mouse.move(x + width / 2 + distance, y + height / 2, {
            steps: 5
        });
        await page.mouse.up();
    }

    await resize("Resize image", -42);
    await body.locator('img[width="150"]').waitFor();

    const first = body.locator("th").first();
    const before = (await first.boundingBox()).width;

    await resize("Resize column 1", 32);
    assert.ok((await first.boundingBox()).width >= before + 30);

    await page.locator(".main-scroll").evaluate((el) => (el.scrollTop = 1000));

    await page.waitForFunction(() => {
        const scroll = document.querySelector(".main-scroll");
        return (
            Math.abs(
                scroll.getBoundingClientRect().top -
                    document.querySelector(".formatbar").getBoundingClientRect()
                        .top
            ) < 2
        );
    });

    assert.ok(
        await page
            .locator(".main-scroll")
            .evaluate((el) => el.scrollWidth <= el.clientWidth)
    );

    await page.getByText("Saved on this device", { exact: true }).waitFor();
    await page.reload();
    await body.locator('img[width="150"]').waitFor();

    assert.ok((await first.boundingBox()).width >= before + 30);
});
