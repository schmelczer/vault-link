import { diffChars } from "diff";
import { reconcile } from "reconcile-text";

interface Edit {
    start: number;
    end: number;
    insert: string;
}

export function mergeChanges(
    original: string,
    local: string,
    remote: string
): string | undefined {
    if (!original) {
        return reconcile(original, local, remote).text;
    }

    // A repeated base admits two equally valid insertion orders.
    if (
        [local, remote].every(
            (text) => text.startsWith(original) && text.endsWith(original)
        )
    ) {
        return undefined;
    }

    const base = Array.from(original);
    const a = extent(base, Array.from(local));
    const b = extent(base, Array.from(remote));

    const changes = planEdits(original, local, remote, a, b);
    if (!changes) {
        return undefined;
    }

    let offset = 0;
    let previous: Edit | undefined = undefined;
    const result: string[] = [];

    for (const edit of changes.sort(
        (x, y) => x.start - y.start || x.end - y.end
    )) {
        const sameRange =
            previous?.start === edit.start && previous.end === edit.end;
        if (previous && sameRange && previous.insert === edit.insert) {
            continue;
        }

        // Merge one competing replacement as words. Multiple overlapping
        // edits need separate files because their alignment is ambiguous.
        if (sameRange || edit.start < offset) {
            return changes.length === 2
                ? reconcile(original, local, remote).text
                : undefined;
        }

        result.push(base.slice(offset, edit.start).join(""), edit.insert);
        offset = edit.end;
        previous = edit;
    }

    return result.join("") + base.slice(offset).join("");
}

function planEdits(
    original: string,
    local: string,
    remote: string,
    a: Edit,
    b: Edit
): Edit[] | undefined {
    if (a.start === b.start && a.start === a.end && b.start === b.end) {
        return [{ ...a, insert: [a.insert, b.insert].sort().join("") }];
    }

    // Separate ranges need no diff, even for very large insertions.
    if (a.end < b.start || b.end < a.start) {
        return [a, b];
    }

    // One writer may have edited both sides of an untouched passage.
    const left = edits(original, local);
    const right = edits(original, remote);

    return left && right ? [...left, ...right] : undefined;
}

function extent(base: string[], text: string[]): Edit {
    let start = 0;
    while (start < base.length && base[start] === text[start]) {
        start++;
    }

    let end = base.length;
    let stop = text.length;
    while (end > start && stop > start && base[end - 1] === text[stop - 1]) {
        end--;
        stop--;
    }

    return { start, end, insert: text.slice(start, stop).join("") };
}

function edits(original: string, text: string): Edit[] | undefined {
    const changes = diffChars(original, text, { maxEditLength: 512 });
    if (!changes) {
        return undefined;
    }

    const result: Edit[] = [];
    let offset = 0;
    for (const change of changes) {
        if (!change.added && !change.removed) {
            offset += change.count;
            continue;
        }

        let edit = result.at(-1);
        if (edit?.end !== offset) {
            edit = { start: offset, end: offset, insert: "" };
            result.push(edit);
        }

        if (change.added) {
            edit.insert += change.value;
        } else {
            offset += change.count;
            edit.end = offset;
        }
    }

    return result;
}
