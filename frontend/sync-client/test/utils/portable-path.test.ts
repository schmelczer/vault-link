import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import collisions from "../../../../sync-server/src/utils/portable_path/collisions.json" with { type: "json" };
import { testId } from "../values";
import { SyncError } from "../../src/errors/errors";
import {
    PathIndex,
    PortablePathIndex,
    validatePortablePaths,
    arePathAliases,
    pathsConflict,
    isInternalPath,
    normalizePath
} from "../../src/utils/portable-path";

const conflictId = testId("collision");

test("the live file index finds server collisions and releases empty prefixes", () => {
    const paths = new PortablePathIndex("file");

    for (const { left, right, conflict } of collisions) {
        paths.add(left);

        assert.deepEqual([...paths.candidates(right)], conflict ? [left] : []);

        paths.delete(left);

        assert.deepEqual([...paths.candidates(left)], []);
    }
});

test("validation and allocation agree with server PUTs in both orders", () => {
    for (const { left, right, conflict } of collisions) {
        for (const [first, second] of [
            [left, right],
            [right, left]
        ] as const) {
            assert.equal(pathsConflict(first, second), conflict);

            const allocated = new PathIndex([first]).allocate(
                second,
                conflictId
            );
            assert.equal(allocated !== second, conflict);

            validatePortablePaths([first, allocated]);

            if (conflict) {
                assert.throws(
                    () => {
                        validatePortablePaths([first, second]);
                    },
                    (error: unknown) =>
                        error instanceof SyncError &&
                        error.failure.action === "reviewConflict"
                );
            }
        }
    }
});

test("path normalization uses the protocol’s canonical combining classes", () => {
    const path = "a\u05C8\u0301.md";

    const normalized = normalizePath(path);

    assert.equal(normalized, "á\u05C8.md");
});

test("portable filenames normalize to NFC", () => {
    for (const text of [
        "A\u0315\u0300",
        "A\u0305\u0301",
        "\u1100\u1161\u11A8",
        "a\u0344"
    ]) {
        assert.equal(normalizePath(text), text.normalize("NFC"));
    }
});

test("a small deeply nested manifest fits within a bounded validation heap", () => {
    const source = pathToFileURL(
        resolve(__dirname, "../../src/utils/portable-path.ts")
    ).href;
    const result = spawnSync(
        process.execPath,
        [
            "--max-old-space-size=64",
            "--import",
            pathToFileURL(require.resolve("tsx")).href,
            "--input-type=module",
            "--eval",
            `
            import { validatePortablePaths } from ${JSON.stringify(source)};
            const directory = Array(20000).fill("a").join("/");
            validatePortablePaths([directory + "/one.md", directory + "/two.md"]);
        `
        ],
        { encoding: "utf8", timeout: 10000 }
    );

    assert.equal(result.status, 0, result.stderr || String(result.error));
});

test("conflict allocation renames the first colliding component deterministically", () => {
    const cases: { wanted: string; occupied: string[]; expected: string }[] = [
        {
            wanted: "Notes/a.md",
            occupied: ["Notes/b.md"],
            expected: "Notes/a.md"
        },
        {
            wanted: "Notes/a.md",
            occupied: ["notes/b.md"],
            expected: `Notes (conflict ${conflictId})/a.md`
        },
        {
            wanted: "Notes/a.md",
            occupied: ["Notes"],
            expected: `Notes (conflict ${conflictId})/a.md`
        },
        {
            wanted: "Notes",
            occupied: ["Notes/a.md"],
            expected: `Notes (conflict ${conflictId})`
        },
        {
            wanted: "note.md",
            occupied: ["note.md", `note (conflict ${conflictId}).md`],
            expected: `note (conflict ${conflictId}) (1).md`
        },
        {
            wanted: "Straße/a.md",
            occupied: ["STRASSE/b.md"],
            expected: `Straße (conflict ${conflictId})/a.md`
        },
        {
            wanted: "Maẞe.md",
            occupied: ["Maße.md"],
            expected: `Maẞe (conflict ${conflictId}).md`
        }
    ];

    for (const { wanted, occupied, expected } of cases) {
        const actual = new PathIndex(occupied).allocate(wanted, conflictId);

        assert.equal(actual, expected);
        assert.equal(
            new PathIndex(occupied.toReversed()).allocate(wanted, conflictId),
            actual
        );

        validatePortablePaths([...occupied, actual]);
    }
});

test("allocation accounts for canonically reordered disk spellings", () => {
    assert.equal(
        new PathIndex(["α\u0345\u0301/b.md"]).allocate("ΆΙ/a.md", conflictId),
        `ΆΙ (conflict ${conflictId})/a.md`
    );
});

test("shared directories remain distinct from aliases and file ancestors", () => {
    validatePortablePaths(["Notes/one.md", "Notes/two.md", "Other/one.md"]);

    for (const paths of [
        ["Notes/one.md", "notes/two.md"],
        ["Straße/one.md", "STRASSE/two.md"],
        ["Maße/one.md", "Maẞe/two.md"],
        ["Notes", "Notes/one.md"],
        ["Notes/one.md", "Notes"],
        ["Notes/one.md", "Notes/one.md"]
    ]) {
        assert.throws(
            () => {
                validatePortablePaths(paths);
            },
            (error: unknown) =>
                error instanceof SyncError &&
                error.failure.action === "reviewConflict"
        );
    }
});

for (const [left, right, aliases] of [
    ["café.md", "cafe\u0301.md", true],
    ["Notes/File.md", "notes/file.MD", true],
    ["Straße.md", "STRASSE.md", true],
    ["Maße.md", "Maẞe.md", true],
    ["σ.md", "ς.md", true],
    ["ΐ.md", "Ϊ\u0301.md", true],
    ["İ.md", "i.md", false],
    ["a.md", "b.md", false]
] as const) {
    test(`portable alias comparison: ${left} / ${right}`, () => {
        assert.equal(arePathAliases(left, right), aliases);
        assert.equal(arePathAliases(right, left), aliases);
    });
}

test("only the top-level internal directory is reserved, including aliases", () => {
    for (const path of [".vault-link-sync", ".VAULT-LINK-SYNC/state.json"]) {
        assert.equal(isInternalPath(path), true);
        assert.throws(() => {
            validatePortablePaths([path]);
        }, /Invalid portable path/u);

        const allocated = new PathIndex().allocate(path, conflictId);
        assert.equal(allocated, "_" + path);

        validatePortablePaths([allocated]);
    }

    for (const path of [
        "notes/.vault-link-sync/a.md",
        ".vault-link-sync-other/a.md"
    ]) {
        assert.equal(isInternalPath(path), false);

        validatePortablePaths([path]);
    }
});

test("invalid components are rejected and sanitized", () => {
    const cases = [
        ["", "_"],
        [".", "_"],
        ["..", "_"],
        ["AUX.md", "_AUX.md"],
        ["notes/CONIN$.log", "notes/_CONIN$.log"],
        ["lpt²/PRN .txt", "_lpt²/_PRN .txt"],
        ["com9.ext.txt", "_com9.ext.txt"],
        ["a//b.md", "a/_/b.md"],
        ["/a.md", "_/a.md"],
        ["a/../b.md", "a/_/b.md"],
        ["cafe\u0301.md", "café.md"]
    ];

    for (const [wanted, expected] of cases) {
        assert.ok(wanted !== undefined && expected !== undefined);
        assert.throws(() => {
            validatePortablePaths([wanted]);
        }, /Invalid portable path/u);
        assert.equal(new PathIndex().allocate(wanted, conflictId), expected);

        validatePortablePaths([expected]);
    }
});

test("allocation resolves both ancestor and leaf collisions without changing siblings", () => {
    const occupied = [
        "notes/other.md",
        `Notes (conflict ${conflictId})/FILE.md`
    ];
    const path = new PathIndex(occupied).allocate("Notes/file.md", conflictId);

    assert.equal(
        path,
        `Notes (conflict ${conflictId})/file (conflict ${conflictId}) (1).md`
    );

    validatePortablePaths([...occupied, path]);

    assert.equal(
        new PathIndex(["note"]).allocate("notebook.md", conflictId),
        "notebook.md"
    );
    assert.equal(
        new PathIndex([".hidden"]).allocate(".hidden", conflictId),
        `.hidden (conflict ${conflictId})`
    );
});

test("manifest conflicts report the occupied path", () => {
    assert.throws(
        () => {
            validatePortablePaths(["a.md", "A.md"]);
        },
        {
            failure: {
                kind: "conflict",
                action: "reviewConflict",
                retry: "automatic",
                path: "A.md"
            }
        }
    );
});
