import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Vault } from "../src/storage";
import {
    pathForSegment,
    pathForTitle,
    titleOf,
    withoutExtension
} from "../src/files";

test("the rename dialog accepts a path and preserves the original extension", () => {
    const path = "Trips.2026/receipt.v1.JPEG";

    assert.equal(titleOf(path), "receipt.v1");
    assert.equal(withoutExtension(path), "Trips.2026/receipt.v1");
    assert.equal(
        pathForTitle(path, "Archive/receipt.v2"),
        "Archive/receipt.v2.JPEG"
    );
    assert.throws(() => pathForTitle(path, "Archive/"), /filename/u);
    assert.equal(titleOf(".env"), ".env");
    assert.equal(pathForTitle(".env", "Config/.local"), "Config/.local");
    assert.equal(pathForTitle("LICENSE", "Docs.v2/License"), "Docs.v2/License");
    assert.throws(
        () => pathForTitle("LICENSE", "License.txt"),
        /no extension/u
    );
});

test("inline edits change only the chosen folder or the filename without its extension", () => {
    const path = "Trips.2026/Trips.2026/receipt.v1.JPEG";

    assert.equal(
        pathForSegment(path, "receipt.v2"),
        "Trips.2026/Trips.2026/receipt.v2.JPEG"
    );
    assert.equal(
        pathForSegment(path, "Archive", "Trips.2026"),
        "Archive/Trips.2026/receipt.v1.JPEG"
    );
    assert.equal(
        pathForSegment(path, " Cafe\u0301 ", "Trips.2026/Trips.2026"),
        "Trips.2026/Café/receipt.v1.JPEG"
    );
    assert.equal(pathForSegment("Docs/.env", ".local"), "Docs/.local");
    assert.throws(
        () => pathForSegment("Docs/LICENSE", "License.txt"),
        /no extension/u
    );

    for (const draft of ["", "  ", "Archive/new", "Archive\\new"]) {
        assert.throws(() => pathForSegment(path, draft));
        assert.throws(() => pathForSegment(path, draft, "Trips.2026"));
    }
});

test("reserved and nonportable paths are rejected before a local write", async () => {
    const vault = await Vault.open(crypto.randomUUID());

    await assert.rejects(
        vault.create(".vaultlink/secret", new Blob()),
        /reserved/u
    );
    await assert.rejects(vault.create("con.txt", new Blob()), /portable/u);

    assert.deepEqual(vault.files, []);
});

test("batch imports validate all files before publishing a single change", async () => {
    const vault = await Vault.open(crypto.randomUUID());
    const batches: string[][] = [];

    vault.onChange = (changes): void => {
        batches.push(changes.map(({ path }) => path));
    };

    const first = { path: "Notes/A.md", blob: new Blob(["A"]) };
    const other = { path: "Notes/B.md", blob: new Blob(["BB"]) };

    await assert.rejects(
        vault.createBatch([first, { ...other, path: "notes/B.md" }]),
        /conflicts/u
    );
    assert.equal(vault.used, 0);
    assert.deepEqual(batches, []);

    await vault.createBatch([first, other]);

    assert.deepEqual(batches, [[first.path, other.path]]);
    assert.equal(vault.used, 3);
});
