import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MERGE_LIMIT } from "../../src/consts";
import {
    hash,
    isFileTypeMergeable,
    toHashedSnapshot,
    type HashedSnapshot
} from "../../src/utils/content-utils";
import { planContentWrite } from "../../src/sync-operations/content";
import { reconcile } from "reconcile-text";
import { ContentLimitExceeded } from "../../src/services/sync-service";
import { PermanentSyncError } from "../../src/errors/errors";

const createSnapshot = async (text: string): Promise<HashedSnapshot> =>
    toHashedSnapshot({ content: new TextEncoder().encode(text) });

function ancestor(snapshot: HashedSnapshot): {
    hash: string;
    read: () => Promise<Uint8Array>;
} {
    return { hash: snapshot.hash, read: async () => snapshot.content };
}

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
            local,
            base,
            false,
            ancestor(base)
        );

        assert.equal(merged, undefined);
    });

    it("incorporates server binary edits when local content is unchanged", async () => {
        const base = await createSnapshot("\0base");
        const remote = await createSnapshot("\0remote");

        const merged = await planContentWrite(
            base,
            remote,
            false,
            ancestor(base)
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
                local,
                remote,
                isFileTypeMergeable(path, ["md"]),
                ancestor(base)
            );

            assert.equal(merged?.kind, "preserve", path);
            assert.deepEqual(merged.expected.content, local.content, path);
            assert.deepEqual(merged.replacement.content, remote.content, path);
        }
    });

    it("preserves differing binary content without a common base", async () => {
        const local = await createSnapshot("\0local");
        const remote = await createSnapshot("\0remote");

        const merged = await planContentWrite(local, remote, false);

        assert.equal(merged?.kind, "preserve");
        assert.deepEqual(merged.expected.content, local.content);
        assert.deepEqual(merged.replacement.content, remote.content);
    });

    it("replaces a discarded version but preserves subsequent binary edits", async () => {
        const discarded = await createSnapshot("discarded");
        const restored = await createSnapshot("restored");
        const edited = await createSnapshot("local changes");

        const clean = await planContentWrite(
            discarded,
            restored,
            false,
            undefined,
            discarded.hash
        );
        const dirty = await planContentWrite(
            edited,
            restored,
            false,
            undefined,
            discarded.hash
        );

        assert.equal(clean?.kind, "replace");
        assert.equal(dirty?.kind, "preserve");
    });

    it("loads the base only for concurrent text edits and preserves a binary ancestor", async () => {
        const local = await createSnapshot("local");
        const remote = await createSnapshot("remote");
        let loads = 0;

        const base = {
            hash: "binary",
            read: async (): Promise<Uint8Array> => {
                loads++;
                return new TextEncoder().encode("\0binary");
            }
        };

        await planContentWrite(undefined, remote, true, base);
        await planContentWrite(remote, remote, true, base);
        await planContentWrite(local, remote, false, base);
        await planContentWrite(await createSnapshot("\0"), remote, true, base);
        await planContentWrite(local, remote, true, {
            ...base,
            hash: local.hash
        });
        await planContentWrite(local, remote, true, {
            ...base,
            hash: remote.hash
        });

        assert.equal(loads, 0);

        const result = await planContentWrite(local, remote, true, base);

        assert.equal(loads, 1);
        assert.equal(result?.kind, "preserve");
    });

    it("merges from empty text only when history is missing", async () => {
        const local = await createSnapshot("Due Tuesday");
        const remote = await createSnapshot("Due Friday");

        const missing = await planContentWrite(local, remote, true, {
            hash: "missing",
            read: async () => {
                throw new PermanentSyncError("gone", { status: 404 });
            }
        });

        assert.deepEqual(missing, await planContentWrite(local, remote, true));
    });

    it("still merges independent text edits from both sides", async () => {
        const base = await createSnapshot(
            "First paragraph.\n\nLast paragraph.\n"
        );
        const local = await createSnapshot(
            "Updated first paragraph.\n\nLast paragraph.\n"
        );
        const remote = await createSnapshot(
            "First paragraph.\n\nUpdated last paragraph.\n"
        );

        const merged = await planContentWrite(
            local,
            remote,
            true,
            ancestor(base)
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
                    local,
                    remote,
                    true,
                    base && ancestor(base)
                );

                assert.equal(
                    new TextDecoder().decode(result?.replacement.content),
                    "Due Friday Tuesday"
                );
                assert.equal(result?.kind, "text");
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
                    local,
                    remote,
                    true,
                    ancestor(base)
                );

                const actual = result?.replacement.content ?? local.content;
                const label = JSON.stringify({ left, right });

                assert.equal(
                    text(actual),
                    reconcile(scalars.join(""), left.text, right.text).text,
                    label
                );
                assert.notEqual(result?.kind, "preserve", label);
            }
        }
    });
});

it("preserves concurrent edits if any text merge input exceeds the budget", async () => {
    const big = await createSnapshot("é".repeat(MERGE_LIMIT / 2) + "a");
    const small = await createSnapshot("a");
    const other = await createSnapshot("b");

    const noFetch = {
        hash: "original",
        read: async (): Promise<never> => {
            throw Error("oversized inputs must not fetch history");
        }
    };
    const oversized = {
        hash: big.hash,
        read: async (): Promise<never> => {
            throw new ContentLimitExceeded();
        }
    };

    for (const [base, local, remote] of [
        [ancestor(big), small, other],
        [noFetch, big, small],
        [noFetch, small, big],
        [oversized, small, other]
    ] as const) {
        const plan = await planContentWrite(local, remote, true, base);

        assert.equal(plan?.kind, "preserve");
        assert.equal(plan.expected.hash, local.hash);
    }

    const clean = await planContentWrite(small, big, true, ancestor(small));

    assert.equal(clean?.replacement.hash, big.hash);
    assert.equal(clean.kind, "replace");
});
