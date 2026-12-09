import { ConflictingPathError } from "../errors/errors";
import type { DocumentId, RelativePath } from "../persistence/store";

export const INTERNAL_DIRECTORY = ".vault-link-sync";

// Same-directory staging makes the final rename atomic even on nested mounts.
const writeTemporaryName =
    /^\.vaultlink-(?:write|move)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/iu;
export const isWriteTemporaryPath = (path: string): boolean =>
    writeTemporaryName.test(path.split("/").at(-1) ?? "");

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
    const a = left.split("/");
    const b = right.split("/");
    const shared = Math.min(a.length, b.length);
    for (let i = 0; i < shared; i++) {
        const partA = a[i] ?? "";
        const partB = b[i] ?? "";
        if (getPathKey(partA) !== getPathKey(partB)) {
            return false;
        }

        if (partA !== partB) {
            return true;
        }
    }

    return true;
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
    const occupiedParts = occupied.map((path) =>
        path.split("/").map((spelling) => ({
            spelling,
            key: getPathKey(spelling)
        }))
    );
    const suffix = ` (conflict ${cleanId})`;
    const limit = (occupied.length + 1) * (parts.length + 1);

    for (let attempt = 0; attempt <= limit; attempt++) {
        let conflictAt: number | undefined = undefined;
        for (const other of occupiedParts) {
            const index = findConflictIndex(current, other);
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

function findConflictIndex(
    left: readonly string[],
    right: readonly { spelling: string; key: string }[]
): number | undefined {
    const shared = Math.min(left.length, right.length);
    for (let i = 0; i < shared; i++) {
        if (getPathKey(left[i] ?? "") !== right[i]?.key) {
            return;
        }

        if (left[i] !== right[i]?.spelling) {
            return i;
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

function appendSuffix(name: string, suffix: string, isFile: boolean): string {
    const dot = isFile ? name.lastIndexOf(".") : -1;
    if (dot > 0) {
        return name.slice(0, dot) + suffix + name.slice(dot);
    }

    return name + suffix;
}
