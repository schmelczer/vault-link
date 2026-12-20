import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    hash,
    toHashedSnapshot,
    type HashedSnapshot
} from "../../src/utils/content-utils";
import {
    MERGE_LIMIT,
    planContentWrite
} from "../../src/sync-operations/content";
import { reconcile } from "reconcile-text";

const extensions = ["md"];

const createSnapshot = async (text: string): Promise<HashedSnapshot> =>
    toHashedSnapshot({ content: new TextEncoder().encode(text) });

describe("content reconciliation without file timestamps", () => {
    it("copies bytes into cursor-free hashed snapshots", async () => {
        const original = {
            content: new Uint8Array([0, 255, 13, 10]),
            cursors: []
        };

        const snapshot = await toHashedSnapshot(original);

        assert.deepEqual(snapshot.content, original.content);
        assert.equal("cursors" in snapshot, false);

        original.content.fill(1);
        assert.deepEqual(snapshot.content, new Uint8Array([0, 255, 13, 10]));
    });

    it("hashes only the selected bytes of a shared backing buffer", async () => {
        const bytes = new Uint8Array([1, 2, 3, 4]);

        assert.equal(
            await hash(bytes.subarray(1, 3)),
            await hash(new Uint8Array([2, 3]))
        );
    });

    it("keeps local binary edits when the server content is unchanged", async () => {
        const base = await createSnapshot("\0base");
        const local = await createSnapshot("\0local");
        const merged = await planContentWrite(
            "file.bin",
            base,
            local,
            base,
            extensions
        );

        assert.equal(merged, undefined);
    });

    it("incorporates server binary edits when local content is unchanged", async () => {
        const base = await createSnapshot("\0base");
        const remote = await createSnapshot("\0remote");
        const merged = await planContentWrite(
            "file.bin",
            base,
            base,
            remote,
            extensions
        );

        assert.deepEqual(merged?.replacement.content, remote.content);
    });

    it("preserves both concurrent binary or unmergeable text edits", async () => {
        for (const [path, prefix] of [
            ["file.bin", "\0"],
            ["file.md", "\0"],
            ["file.json", ""]
        ] as const) {
            const base = await createSnapshot(`${prefix}base`);
            const local = await createSnapshot(`${prefix}local`);
            const remote = await createSnapshot(`${prefix}remote`);
            const merged = await planContentWrite(
                path,
                base,
                local,
                remote,
                extensions
            );

            assert.equal(merged?.preserveLocal, true, path);
            assert.deepEqual(merged.expected?.content, local.content, path);
            assert.deepEqual(merged.replacement.content, remote.content, path);
        }
    });

    it("preserves differing binary content without a common base", async () => {
        const local = await createSnapshot("\0local");
        const remote = await createSnapshot("\0remote");
        const merged = await planContentWrite(
            "file.bin",
            undefined,
            local,
            remote,
            extensions
        );

        assert.equal(merged?.preserveLocal, true);
        assert.deepEqual(merged.expected?.content, local.content);
        assert.deepEqual(merged.replacement.content, remote.content);
    });

    it("loads the base only for concurrent text edits and preserves a binary ancestor", async () => {
        const local = await createSnapshot("local");
        const remote = await createSnapshot("remote");
        let loads = 0;

        const readBase = async (): Promise<HashedSnapshot> => {
            loads++;
            return createSnapshot("\0binary");
        };

        await planContentWrite("a.md", readBase, undefined, remote, extensions);
        await planContentWrite("a.md", readBase, remote, remote, extensions);
        await planContentWrite("a.bin", readBase, local, remote, extensions);

        await planContentWrite(
            "a.md",
            readBase,
            await createSnapshot("\0"),
            remote,
            extensions
        );

        assert.equal(loads, 0);

        const result = await planContentWrite(
            "a.md",
            readBase,
            local,
            remote,
            extensions
        );

        assert.equal(loads, 1);
        assert.equal(result?.preserveLocal, true);
        assert.equal(result.mergeableText, false);
    });

    it("still merges independent text edits from both sides", async () => {
        const merged = await planContentWrite(
            "note.md",
            await createSnapshot("First paragraph.\n\nLast paragraph.\n"),
            await createSnapshot(
                "Updated first paragraph.\n\nLast paragraph.\n"
            ),
            await createSnapshot(
                "First paragraph.\n\nUpdated last paragraph.\n"
            ),
            extensions
        );

        assert.equal(
            new TextDecoder().decode(merged?.replacement.content),
            "Updated first paragraph.\n\nUpdated last paragraph.\n"
        );
    });

    it("merges competing deadlines in one note with or without a common base", async () => {
        const friday = await createSnapshot("Due Friday");
        const tuesday = await createSnapshot("Due Tuesday");

        for (const base of [await createSnapshot("Due Monday"), undefined]) {
            for (const [local, remote] of [
                [tuesday, friday],
                [friday, tuesday]
            ] as const) {
                const result = await planContentWrite(
                    "note.md",
                    base,
                    local,
                    remote,
                    extensions
                );

                assert.equal(
                    new TextDecoder().decode(result?.replacement.content),
                    "Due Friday Tuesday"
                );
                assert.ok(!(result?.preserveLocal ?? false));
            }
        }
    });

    it("automatically reconciles every pair of replacement ranges on a three-scalar Unicode base", async () => {
        const scalars = Array.from("a🌍b");
        const base = await createSnapshot(scalars.join(""));

        const ranges = scalars.flatMap((_, start) =>
            Array.from({ length: scalars.length - start + 1 }, (_value, n) => ({
                start,
                end: start + n
            }))
        );

        ranges.push({ start: scalars.length, end: scalars.length });

        const replace = (
            range: { start: number; end: number },
            text: string
        ): string =>
            [
                ...scalars.slice(0, range.start),
                text,
                ...scalars.slice(range.end)
            ].join("");

        const edits = ranges.flatMap((range) =>
            ["", "χ", "🧭λ"].map((insert) => ({
                ...range,
                insert,
                text: replace(range, insert)
            }))
        );

        const text = (content: Uint8Array): string =>
            new TextDecoder().decode(content);

        for (const left of edits) {
            for (const right of edits) {
                const local = await createSnapshot(left.text);
                const remote = await createSnapshot(right.text);
                const result = await planContentWrite(
                    "x.md",
                    base,
                    local,
                    remote,
                    extensions
                );

                const actual = result?.replacement.content ?? local.content;
                const label = JSON.stringify({ left, right });

                assert.equal(
                    text(actual),
                    reconcile(scalars.join(""), left.text, right.text).text,
                    label
                );
                assert.ok(!(result?.preserveLocal ?? false), label);
            }
        }
    });
});

it("preserves concurrent edits if any text merge input exceeds the budget", async () => {
    const big = await createSnapshot("é".repeat(MERGE_LIMIT / 2) + "a");
    const small = await createSnapshot("a");
    const other = await createSnapshot("b");

    const noFetch = async (): Promise<never> => {
        throw Error("oversized inputs must not fetch history");
    };

    for (const [base, local, remote] of [
        [big, small, other],
        [noFetch, big, small],
        [noFetch, small, big],
        [async (): Promise<null> => null, small, other]
    ] as const) {
        const plan = await planContentWrite(
            "a.md",
            base,
            local,
            remote,
            extensions
        );

        assert.equal(plan?.preserveLocal, true);
        assert.equal(plan.expected?.hash, local.hash);
    }

    const clean = await planContentWrite("a.md", small, small, big, extensions);

    assert.equal(clean?.replacement.hash, big.hash);
    assert.equal(clean.mergeableText, false);
});
