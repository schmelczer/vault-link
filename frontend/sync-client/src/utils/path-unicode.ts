import {
    casing,
    classes,
    compositions,
    decompositions
} from "../services/types/PathUnicode";

// Path equality is a protocol rule. Apply the same Unicode data to every path.
// Hangul syllables and Jamo use the stable, algorithmic normalization rules.
const ascii = /^\p{ASCII}*$/u;
const syllable = /^[\uac00-\ud7a3]$/u;
const jamo = /^[\u1161-\u1175\u11a8-\u11c2]$/u;

export function normalizePath(path: string): string {
    if (ascii.test(path)) {
        return path;
    }

    const output: string[] = [];
    let starter = -1;
    let previousClass = 0;

    for (const character of decompose(path)) {
        const order = classes[character] ?? 0;
        const base = output[starter];

        if (
            base !== undefined &&
            (previousClass === 0 || previousClass < order)
        ) {
            const pair = base + character;
            const composite = jamo.test(character)
                ? pair.normalize("NFC")
                : compositions[pair];

            if (composite !== undefined && composite !== pair) {
                output[starter] = composite;
                continue;
            }
        }

        if (order === 0) {
            starter = output.length;
        }

        output.push(character);
        previousClass = order;
    }

    return output.join("");
}

export function getPathKey(path: string): string {
    if (ascii.test(path)) {
        return path.toUpperCase();
    }

    // Decompose and order marks before casing. For example, U+0345 becomes
    // a separate Greek capital iota, changing which marks belong together.
    return normalizePath(
        decompose(path)
            .map((c) => casing[c] ?? c)
            .join("")
    );
}

function decompose(path: string): string[] {
    const result: string[] = [];
    const marks: string[] = [];

    function flushMarks(): void {
        if (marks.length > 0) {
            marks.sort((a, b) => (classes[a] ?? 0) - (classes[b] ?? 0));

            for (const mark of marks) {
                result.push(mark);
            }

            marks.length = 0;
        }
    }

    for (const c of path) {
        const expanded = syllable.test(c)
            ? c.normalize("NFD")
            : (decompositions[c] ?? c);

        for (const character of expanded) {
            if (classes[character] === undefined) {
                flushMarks();
                result.push(character);
            } else {
                marks.push(character);
            }
        }
    }

    flushMarks();
    return result;
}
