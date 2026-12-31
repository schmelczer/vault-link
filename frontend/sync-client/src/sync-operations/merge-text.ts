import { diffChars } from "diff";
import { reconcile } from "reconcile-text";

interface TextEdit {
    start: number;
    end: number;
    insert: string;
}

// A word diff can repeat unchanged text when independent edits touch the
// same word. Work in Unicode scalars to avoid splitting a pair.
export function mergeChanges(
    original: string,
    local: string,
    remote: string
): string | undefined {
    if (original.length === 0) {
        return reconcile(original, local, remote).text;
    }

    if (
        local.startsWith(original) &&
        local.endsWith(original) &&
        remote.startsWith(original) &&
        remote.endsWith(original)
    ) {
        // Both alignments are possible. Keep the two versions.
        return undefined;
    }

    const base = Array.from(original);
    const a = changedRange(base, Array.from(local));
    const b = changedRange(base, Array.from(remote));
    const [first, last] = a.end <= b.start ? [a, b] : [b, a];

    // Order competing insertions independently of which client merges
    // first. Reconciling both whole words would duplicate unchanged text.
    if (a.start === b.start && a.start === a.end && b.start === b.end) {
        return applyEdits(base, [
            { ...a, insert: [a.insert, b.insert].sort().join("") }
        ]);
    }

    // Keep the linear path for separated edits, including large insertions.
    // Touching ranges may include two insertions at the same boundary.
    if (first.end < last.start) {
        return applyEdits(base, [first, last]);
    }

    // The first and last edits can surround an untouched section that a
    // peer changed. Refine both sides before deciding whether they overlap.
    const left = changedRanges(original, local);
    const right = changedRanges(original, remote);
    if (!left || !right) {
        return undefined;
    }

    const edits = [...left, ...right].sort(
        (x, y) => x.start - y.start || x.end - y.end
    );
    const merged = applyEdits(base, edits);

    // Preserve the existing policy for a single competing edit on each side.
    // More complex overlaps need a conflict copy.
    return merged === undefined && left.length === 1 && right.length === 1
        ? reconcile(original, local, remote).text
        : merged;
}

function changedRange(
    base: readonly string[],
    edited: readonly string[]
): TextEdit {
    let start = 0;
    while (start < base.length && base[start] === edited[start]) {
        start++;
    }

    let end = base.length;
    let stop = edited.length;
    while (end > start && stop > start && base[end - 1] === edited[stop - 1]) {
        end--;
        stop--;
    }

    return { start, end, insert: edited.slice(start, stop).join("") };
}

function changedRanges(
    original: string,
    edited: string
): TextEdit[] | undefined {
    // Bound the quadratic work for unrelated inputs. Keep both copies if
    // there are too many changes to establish a safe alignment.
    const changes = diffChars(original, edited, { maxEditLength: 512 });
    if (!changes) {
        return undefined;
    }

    const edits: TextEdit[] = [];
    let offset = 0;

    for (const change of changes) {
        if (change.added || change.removed) {
            let edit = edits.at(-1);
            if (edit?.end !== offset) {
                edit = { start: offset, end: offset, insert: "" };
                edits.push(edit);
            }

            if (change.added) {
                edit.insert += change.value;
                continue;
            }

            edit.end += change.count;
        }

        offset += change.count;
    }

    return edits;
}

function applyEdits(
    base: readonly string[],
    edits: readonly TextEdit[]
): string | undefined {
    let previous: TextEdit | undefined = undefined;
    const result: string[] = [];

    for (const edit of edits) {
        if (previous?.start === edit.start && previous.end === edit.end) {
            if (previous.insert !== edit.insert) {
                return undefined;
            }

            continue;
        }

        const offset = previous?.end ?? 0;
        if (edit.start < offset) {
            return undefined;
        }

        result.push(base.slice(offset, edit.start).join(""), edit.insert);
        previous = edit;
    }

    result.push(base.slice(previous?.end ?? 0).join(""));
    return result.join("");
}
