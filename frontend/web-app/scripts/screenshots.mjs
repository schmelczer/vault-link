import { mkdir, writeFile } from "node:fs/promises";
import { test } from "node:test";
import {
    createNote,
    exactButton,
    syncedLabel,
    syncServer,
    typeNote,
    until,
    workspace
} from "../test/browser/fixtures.mjs";

const output = new URL("../../../docs/guide/screenshots/", import.meta.url);
const monday = `We caught the first ferry across the bay. By the time we reached the lighthouse, the fog had lifted and we could see the whole island.

## Along the coast

The path starts behind the **old boathouse**. Follow the blue markers to the dunes, then turn inland at the wooden bridge.

## Before the next trip

- [x] Save the route in [[Coastal walks]]
- [ ] Print the tide table
- [ ] Pack binoculars for the bird hide`;

test("capture the web app guide", async (t) => {
    const token = crypto.randomUUID();
    const server = await syncServer(t, [{ name: "Maya", token }]);
    const { page } = await workspace(t, undefined, {
        viewport: { width: 1040, height: 860 },
        deviceScaleFactor: 2,
        colorScheme: "light",
        reducedMotion: "reduce",
        locale: "en-GB",
        timezoneId: "UTC"
    });
    const dialog = page.getByRole("dialog");

    // Keep the recent file order and storage estimate independent of the host.
    await page.clock.setFixedTime(new Date("2026-06-08T16:30:00Z"));
    await page.evaluate(() => {
        navigator.storage.estimate = async () => ({});
    });

    await exactButton(page, "Workspace settings").click();
    await dialog.getByLabel("Server URL").fill("https://sync.example.com");
    await dialog.getByLabel("Vault name").fill("notes");
    await dialog.getByLabel("Access token").fill("example-token");
    await dialog.getByLabel("Access token").blur();
    const settings = await capture(page, dialog);
    await exactButton(dialog, "Close dialog").click();

    for (const [path, body] of [
        ["Journal/Sunday.md", "Arrived at the harbour."],
        ["Trips/Coastal walks.md", "Start at the old boathouse."],
        ["Reading/Field guides.md", "Birds of the coast"]
    ]) {
        await server.publish(crypto.randomUUID(), path, body);
    }

    await server.connect(page, token);

    await page.getByRole("treeitem", { name: "Journal" }).click();
    await createNote(page, "Monday");
    await typeNote(page, monday, syncedLabel);
    await page.getByLabel("Note body").blur();
    await exactButton(page, "Up to date").waitFor();
    const editor = await capture(page);

    await page.setViewportSize({ width: 430, height: 912 });
    const mobile = await capture(page);

    await exactButton(page, "Delete file").click();
    await exactButton(dialog, "Delete file").click();
    await until(async () => {
        const { documents } = await server.snapshot();

        return !documents.some((file) => file.path === "Journal/Monday.md");
    });

    // The deletion timestamp comes from the server, outside the browser clock.
    await page.route("**/trash?*", async (route) => {
        const response = await route.fetch();
        const trash = await response.json();
        trash.documents[0].deletedDate = "2026-06-08T16:35:00Z";

        await route.fulfill({ response, json: trash });
    });

    await exactButton(page, "Toggle navigation").click();
    await exactButton(page, "Recently deleted").click();
    await exactButton(dialog, "Restore Journal/Monday.md").click();
    await dialog.getByLabel("Restore to").fill("Journal/Monday recovered.md");
    await dialog.getByLabel("Restore to").blur();
    const restore = await capture(page, dialog);

    const screenshots = { settings, editor, mobile, restore };
    await mkdir(output, { recursive: true });

    for (const [name, image] of Object.entries(screenshots)) {
        await writeFile(new URL(name + ".png", output), image);
    }
});

async function capture(page, target = page) {
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.fonts.ready);

    return target.screenshot({ animations: "disabled", caret: "hide" });
}
