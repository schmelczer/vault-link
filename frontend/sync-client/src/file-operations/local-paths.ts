import { posix } from "path";
import type { RelativePath } from "../persistence/state";
import { createIgnoreMatcher } from "../persistence/settings";
import {
    PathIndex,
    appendSuffix,
    conflictsWithFolder,
    getPathKey,
    isPortableSegment,
    normalizePath,
    pathsConflict
} from "../utils/portable-path";

const ignored = createIgnoreMatcher([]);

/** Validate a local destination before writing, excluding the subtree being moved. */
export function validatePath(
    path: RelativePath,
    files: Iterable<RelativePath> = [],
    folders: Iterable<RelativePath> = [],
    movingFolder?: RelativePath
): void {
    if (!path.isWellFormed() || path !== normalizePath(path) || ignored(path)) {
        throw new Error(
            "Choose a different filename. This path is reserved or invalid."
        );
    }

    if (!path.split("/").every(isPortableSegment)) {
        throw new Error(
            "Use a portable filename with up to 255 bytes per folder or filename."
        );
    }

    if (
        movingFolder !== undefined &&
        getPathKey(path).startsWith(getPathKey(movingFolder) + "/")
    ) {
        throw new Error("A folder cannot be moved inside itself.");
    }

    const moving = (other: RelativePath): boolean =>
        movingFolder !== undefined &&
        (other === movingFolder || other.startsWith(movingFolder + "/"));

    for (const file of files) {
        if (!moving(file) && pathsConflict(path, file)) {
            const title = file.slice(
                0,
                file.length - posix.extname(file).length
            );

            throw new Error(
                `The path conflicts with “${title}”. Choose another name.`
            );
        }
    }

    for (const folder of folders) {
        if (!moving(folder) && conflictsWithFolder(path, folder)) {
            throw new Error(
                `The path conflicts with folder “${folder}”. Choose another name.`
            );
        }
    }
}

/** Suggest a free filename, falling back to the nearest usable parent if blocked. */
export function suggestPath(
    path: RelativePath,
    files: Iterable<RelativePath>,
    folders: Iterable<RelativePath> = [],
    suffix: string | ((attempt: number) => string) = ""
): RelativePath {
    const occupied = new PathIndex(files, folders);
    const parts = path.split("/");
    const filename = parts.at(-1) ?? "";

    // A remote change can replace a draft's former parent with a file or alias.
    const leaf = occupied.conflict(parts) ?? parts.length - 1;
    parts.length = leaf + 1;

    const tried = new Set<string>();

    for (let n = 1; ; n++) {
        const ending =
            typeof suffix === "function"
                ? suffix(n)
                : n === 1
                  ? suffix
                  : `${suffix} ${n}`;
        if (ending.includes("/")) {
            throw new Error("A filename suffix cannot contain a slash.");
        }

        const name = appendSuffix(filename, ending);
        if (tried.has(name)) {
            throw new Error("Unable to suggest a distinct filename.");
        }

        tried.add(name);
        parts[leaf] = name;

        if (occupied.conflict(parts) === undefined) {
            const candidate = parts.join("/");
            validatePath(candidate);

            return candidate;
        }
    }
}
