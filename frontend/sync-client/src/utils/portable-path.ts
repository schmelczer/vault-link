import { ConflictingPathError } from "../errors/errors";
import type { DocumentId, RelativePath } from "../persistence/store";

export const INTERNAL_DIRECTORY = ".vault-link-sync";

// Same-directory staging makes the final rename atomic even on nested mounts.
const writeTemporaryName =
    /^\.vaultlink-(?:write|move|edit)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/iu;
export const isWriteTemporaryPath = (path: string): boolean =>
    path.split("/").some((part) => writeTemporaryName.test(part));

export const normalizePath = (path: string): string => path.normalize("NFC");

export const getPathKey = (path: string): string =>
    path.normalize("NFC").toLowerCase().toUpperCase().normalize("NFC");

export const arePathAliases = (
    left: RelativePath,
    right: RelativePath
): boolean => getPathKey(left) === getPathKey(right);

export const isInternalPath = (path: RelativePath): boolean =>
    arePathAliases(path.split("/")[0] ?? "", INTERNAL_DIRECTORY);

/** True if two file paths cannot coexist (exact/alias match, file/dir prefix, or case-alias parent dir). */
export function pathsConflict(
    left: RelativePath,
    right: RelativePath
): boolean {
    return findConflictIndex(left.split("/"), right.split("/")) !== undefined;
}

// A move can run once the other pending sources have vacated its destination.
export function findUnblockedMove<T extends { to: RelativePath }>(
    moves: readonly T[],
    sourceOf: (move: T) => RelativePath | undefined
): T | undefined {
    return moves.find(
        (move) =>
            !moves.some((other) => {
                const from = sourceOf(other);
                return (
                    other !== move &&
                    from !== undefined &&
                    pathsConflict(move.to, from)
                );
            })
    );
}

export function validatePortablePaths(paths: Iterable<RelativePath>): void {
    const nodes = new Map<
        string,
        { id: number; spelling: string; file: boolean }
    >();
    for (const path of paths) {
        if (
            !path ||
            !path.isWellFormed() ||
            path !== normalizePath(path) ||
            isInternalPath(path)
        ) {
            throw new Error(`Invalid portable path: ${path}`);
        }

        const parts = path.split("/");
        let parent = 0;
        for (let i = 0; i < parts.length; i++) {
            const spelling = parts[i] ?? "";
            if (!spelling || spelling === "." || spelling === "..") {
                throw new Error(`Invalid portable path: ${path}`);
            }

            const file = i === parts.length - 1;
            const key = `${parent}/${getPathKey(spelling)}`;
            const previous = nodes.get(key);
            if (
                previous &&
                (previous.spelling !== spelling || previous.file || file)
            ) {
                throw new ConflictingPathError(path);
            }

            const node = previous ?? { id: nodes.size + 1, spelling, file };
            nodes.set(key, node);
            parent = node.id;
        }
    }
}

// Deterministic conflict allocation; handles case/NFC aliases and file/directory prefix clashes.
export function allocatePortablePath(
    wanted: RelativePath,
    id: DocumentId,
    occupied: readonly RelativePath[]
): RelativePath {
    const cleanId = sanitizeSegment(id.replaceAll("/", "_"));
    const parts = wanted.split("/").map(sanitizeSegment);
    if (isInternalPath(parts.join("/"))) {
        parts[0] = "_" + parts[0];
    }

    const current = [...parts];
    const occupiedParts = occupied.map((path) => {
        const spelling = path.split("/");
        return { spelling, keys: spelling.map(getPathKey) };
    });
    const suffix = ` (conflict ${cleanId})`;
    const limit = (occupied.length + 1) * (parts.length + 1);

    for (let attempt = 0; attempt <= limit; attempt++) {
        let conflictAt: number | undefined = undefined;
        for (const other of occupiedParts) {
            const index = findConflictIndex(
                current,
                other.spelling,
                other.keys
            );
            if (
                index !== undefined &&
                (conflictAt === undefined || index < conflictAt)
            ) {
                conflictAt = index;
            }
        }

        if (conflictAt === undefined) {
            return current.join("/");
        }

        current[conflictAt] = appendSuffix(
            parts[conflictAt] ?? "_",
            suffix + (attempt ? ` (${attempt})` : ""),
            conflictAt === current.length - 1
        );
    }

    throw new Error(`Unable to allocate a portable path: ${wanted}`);
}

/** Fit generated names to the portable component limit without splitting a code point. */
export function appendSuffix(
    name: string,
    suffix: string,
    isFile = true
): string {
    const dot = isFile ? name.lastIndexOf(".") : -1;
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : "";
    const encoder = new TextEncoder();

    function fit(value: string, budget: number): string {
        let result = "";
        for (const character of value) {
            budget -= encoder.encode(character).length;
            if (budget < 0) {
                break;
            }

            result += character;
        }

        return result;
    }

    const ending = fit(suffix, 240);
    const remaining = 255 - encoder.encode(ending).length;
    const ext = fit(extension, remaining - 4).replace(/[. ]+$/u, "");

    return fit(stem, remaining - encoder.encode(ext).length) + ending + ext;
}

function findConflictIndex(
    left: readonly string[],
    right: readonly string[],
    rightKeys?: readonly string[]
): number | undefined {
    const shared = Math.min(left.length, right.length);
    for (let i = 0; i < shared; i++) {
        const a = left[i] ?? "";
        const b = right[i] ?? "";
        if (a !== b) {
            const key = rightKeys?.[i] ?? getPathKey(b);
            return getPathKey(a) === key ? i : undefined;
        }
    }

    return shared - 1;
}

function sanitizeSegment(part: string): string {
    const result = normalizePath(part.toWellFormed())
        .replace(/[<>:"\\|?*\p{Cc}]/gu, "_")
        .replace(/[. ]+$/u, "_");
    return !result || result === "." || result === ".." ? "_" : result;
}
