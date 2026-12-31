import { createTwoFilesPatch, OMIT_HEADERS } from "diff";
import { tryDecodeText } from "sync-client/host";
import { formatBytes } from "sync-client/presentation";

// Tokenizing multi-megabyte files into lines can exhaust a mobile browser's memory.
const maxPatchBytes = 4 * 1024 * 1024;

interface CompactDiff {
    note: string;
    lines: string[];
}

export function compactDiff(
    before: Uint8Array,
    after: Uint8Array
): CompactDiff {
    if (before.length + after.length <= maxPatchBytes) {
        const oldText = tryDecodeText(before);
        const newText = tryDecodeText(after);

        if (oldText === undefined || newText === undefined) {
            return byteDiff(before, after, "Binary content");
        }

        const patch = createTwoFilesPatch("", "", oldText, newText, "", "", {
            context: 1,
            headerOptions: OMIT_HEADERS,
            timeout: 150
        });

        if (patch !== undefined) {
            const body = patch.slice(0, -1);

            return body
                ? { note: "", lines: body.replaceAll("\r", "␍").split("\n") }
                : { note: "No content changes.", lines: [] };
        }
    }

    return byteDiff(before, after, "Large edit · byte preview");
}

function byteDiff(
    before: Uint8Array,
    after: Uint8Array,
    label: string
): CompactDiff {
    const shared = Math.min(before.length, after.length);
    let start = 0;

    while (start < shared && before[start] === after[start]) {
        start++;
    }

    if (start === before.length && start === after.length) {
        return { note: "No content changes.", lines: [] };
    }

    let tail = 0;

    while (
        tail < shared - start &&
        before[before.length - 1 - tail] === after[after.length - 1 - tail]
    ) {
        tail++;
    }

    const lines: string[] = [];

    for (const [sign, bytes] of [
        ["-", before],
        ["+", after]
    ] as const) {
        const end = bytes.length - tail;
        if (start === end) {
            continue;
        }

        const excerpt = bytes.subarray(start, Math.min(start + 24, end));
        const hex = Array.from(excerpt, (byte) =>
            byte.toString(16).padStart(2, "0")
        ).join(" ");
        lines.push(sign + hex + (excerpt.length < end - start ? " …" : ""));
    }

    return {
        note: `${label} · ${formatBytes(before.length)} → ${formatBytes(after.length)} · Offset ${start}`,
        lines
    };
}
