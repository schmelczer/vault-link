import { testHash } from "../values";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MERGE_LIMIT } from "../../src/consts";
import {
    hash,
    isFileTypeMergeable,
    toHashedSnapshot,
    type HashedSnapshot
} from "../../src/utils/content-utils";
import { planContentWrite as planWrite } from "../../src/sync-operations/content";
import { reconcile } from "reconcile-text";
import { ContentLimitExceeded } from "../../src/services/sync-service";
import { SyncError } from "../../src/errors/errors";

const createSnapshot = async (text: string): Promise<HashedSnapshot> =>
    toHashedSnapshot({ content: new TextEncoder().encode(text) });

async function planContentWrite(
    local: HashedSnapshot | undefined,
    remote: HashedSnapshot,
    mergeable: boolean,
    base?: ReturnType<typeof ancestor>,
    discarded?: HashedSnapshot["hash"]
): ReturnType<typeof planWrite> {
    return planWrite(
        local,
        { hash: remote.hash, read: async () => remote },
        mergeable,
        base,
        discarded
    );
}

function ancestor(snapshot: HashedSnapshot): {
    hash: HashedSnapshot["hash"];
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

    it("merges insertions at opposite ends of a word without repeating it", async () => {
        const base = ancestor(await createSnapshot("abc"));
        const prefix = await createSnapshot("Aabc");
        const suffix = await createSnapshot("abcB");

        for (const [local, remote] of [
            [prefix, suffix],
            [suffix, prefix]
        ] as const) {
            const write = await planContentWrite(local, remote, true, base);

            assert.equal(write?.kind, "replace");
            assert.equal(
                new TextDecoder().decode(write.replacement.content),
                "AabcB"
            );
        }
    });

    it("combines independent edits within words, links and YAML values", async () => {
        for (const [base, left, right, expected] of [
            [
                "title: abc XXX",
                "title: Aabc XXX",
                "title: abcB XXX",
                "title: AabcB XXX"
            ],
            ["[[123456]]", "[[12A3456]]", "[[1234B56]]", "[[12A34B56]]"],
            ["abc", "aXbc", "aYbc", "aXYbc"],
            ["abc", "aYbc", "aXbc", "aXYbc"],
            ["abc", "aBc", "abD", "aBD"]
        ] as const) {
            const shared = ancestor(await createSnapshot(base));

            const result = await planContentWrite(
                await createSnapshot(left),
                await createSnapshot(right),
                true,
                shared
            );

            assert.equal(result?.kind, "replace");
            assert.equal(
                new TextDecoder().decode(result.replacement.content),
                expected
            );
        }
    });

    it("merges edits surrounding a peer's changes in either writer order", async () => {
        for (const [original, first, second, expected] of [
            [
                "[[12345678]]",
                "[[a12345678b]]",
                "[[1234ZZ78]]",
                "[[a1234ZZ78b]]"
            ],
            ["a🌍bcd", "A🌍bcD", "a🌍🐈cd", "A🌍🐈cD"],
            ["abcdef", "AbcdeF", "AbcdEf", "AbcdEF"]
        ] as const) {
            const base = ancestor(await createSnapshot(original));
            const left = await createSnapshot(first);
            const right = await createSnapshot(second);

            for (const [local, remote] of [
                [left, right],
                [right, left]
            ] as const) {
                const write = await planContentWrite(local, remote, true, base);

                assert.equal(write?.kind, "replace");
                assert.equal(
                    new TextDecoder().decode(write.replacement.content),
                    expected
                );
            }
        }
    });

    it("preserves both copies when multiple edits conflict or exceed the diff budget", async () => {
        for (const [original, first, second] of [
            ["abcdef", "AbcdeF", "AbcdXY"],
            ["abcdef", "aXbcdefZ", "aYbcdef"],
            ["a".repeat(1000), "b".repeat(1000), "c".repeat(1000)]
        ] as const) {
            const base = ancestor(await createSnapshot(original));
            const local = await createSnapshot(first);
            const remote = await createSnapshot(second);

            const write = await planContentWrite(local, remote, true, base);

            assert.equal(write?.kind, "preserve");
            assert.equal(write.expected, local);
            assert.equal(write.cached, remote);
        }
    });

    it("keeps both edits when a repeated word admits two merge orders", async () => {
        const base = ancestor(await createSnapshot("abc"));
        const local = await createSnapshot("abcXabc");
        const remote = await createSnapshot("abcYabc");

        const write = await planContentWrite(local, remote, true, base);

        assert.equal(write?.kind, "preserve");
        assert.equal(write.expected, local);
        assert.equal(write.cached, remote);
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

        assert.deepEqual(
            merged?.kind === "replace" ? merged.replacement.content : undefined,
            remote.content
        );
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
        }
    });

    it("preserves differing binary content without a common base", async () => {
        const local = await createSnapshot("\0local");
        const remote = await createSnapshot("\0remote");

        const merged = await planContentWrite(local, remote, false);

        assert.equal(merged?.kind, "preserve");
        assert.deepEqual(merged.expected.content, local.content);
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
            hash: await hash(new TextEncoder().encode("\0binary")),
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
            hash: testHash("missing"),
            read: async () => {
                throw new SyncError("gone", {
                    kind: "protocol",
                    action: "checkServer",
                    retry: "manual",
                    status: 404
                });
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
            new TextDecoder().decode(
                merged?.kind === "replace"
                    ? merged.replacement.content
                    : undefined
            ),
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
                    new TextDecoder().decode(
                        result?.kind === "replace"
                            ? result.replacement.content
                            : undefined
                    ),
                    "Due Friday Tuesday"
                );
                assert.equal(result?.kind, "replace");
            }
        }
    });

    it("preserves independent Markdown field edits and every untouched byte in either order", async () => {
        const values = ["ready", "資料", "🧭", "cafe\u0301"];

        for (const newline of ["\n", "\r\n"]) {
            const render = (status: string, target: string): string =>
                [
                    "---",
                    "status: " + status,
                    "---",
                    "",
                    "Repeated paragraph",
                    "",
                    "[open](" + target + ".md)",
                    "",
                    "Repeated paragraph",
                    "",
                    "```ts",
                    "const draft = 'home'",
                    "```",
                    ""
                ].join(newline);
            const base = await createSnapshot(render("draft", "home"));

            for (const status of values) {
                for (const target of values) {
                    const left = await createSnapshot(render(status, "home"));
                    const right = await createSnapshot(render("draft", target));
                    const expected = render(status, target);

                    for (const [local, remote] of [
                        [left, right],
                        [right, left]
                    ] as const) {
                        const result = await planContentWrite(
                            local,
                            remote,
                            true,
                            ancestor(base)
                        );

                        assert.equal(result?.kind, "replace");
                        assert.equal(
                            new TextDecoder().decode(
                                result.replacement.content
                            ),
                            expected
                        );
                    }
                }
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

                const actual =
                    result?.kind === "replace"
                        ? (result.replacement.content ??
                          assert.fail("Unexpected stream"))
                        : local.content;
                const label = JSON.stringify({ left, right });

                const [first, last] =
                    left.end <= right.start ? [left, right] : [right, left];
                const disjoint =
                    first.end <= last.start &&
                    (first.start !== last.start || first.end !== last.end);
                const expected = [...scalars];

                if (disjoint) {
                    for (const edit of [last, first]) {
                        expected.splice(
                            edit.start,
                            edit.end - edit.start,
                            edit.insert
                        );
                    }
                }

                if (
                    left.start === left.end &&
                    right.start === right.end &&
                    left.start === right.start &&
                    left.insert !== right.insert
                ) {
                    const inserted = [left.insert, right.insert]
                        .sort()
                        .join("");

                    assert.equal(text(actual), replace(left, inserted), label);
                    assert.notEqual(result?.kind, "preserve", label);
                    continue;
                }

                const combined = disjoint
                    ? expected.join("")
                    : reconcile(scalars.join(""), left.text, right.text).text;

                assert.equal(text(actual), combined, label);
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
        hash: testHash("original"),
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
        const result = await planContentWrite(local, remote, true, base);

        assert.equal(result?.kind, "preserve");
        assert.equal(result.expected.hash, local.hash);
    }

    const clean = await planContentWrite(small, big, true, ancestor(small));

    assert.equal(clean?.kind, "replace");
    assert.equal(clean.replacement.hash, big.hash);
});
