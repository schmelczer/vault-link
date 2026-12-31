import {
    type DocumentId,
    type PathInput,
    type RelativePath,
    type StateTag,
    parseRelativePath
} from "../domain";
import { hash } from "./content-utils";
import { INTERNAL_DIRECTORY } from "../consts";
import { SyncError } from "../errors/sync-error";
import { getPathKey, normalizePath } from "./path-unicode";

export { getPathKey, normalizePath };

// Reserve private staging names even when this adapter does not handle the operation.
const writeTemporaryName =
    /^\.vaultlink-[a-z]+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/iu;

const metadataName = /^\.(?:git|vaultlink|vault-link-sync)$/iu;

export const isReservedPath = (path: PathInput): boolean =>
    path
        .split("/")
        .some(
            (part) => metadataName.test(part) || writeTemporaryName.test(part)
        );

export const arePathAliases = (left: PathInput, right: PathInput): boolean =>
    getPathKey(left) === getPathKey(right);

export const isInternalPath = (path: PathInput): boolean =>
    arePathAliases(path.split("/")[0] ?? "", INTERNAL_DIRECTORY);

/** True if two file paths cannot coexist (exact/alias match, file/dir prefix, or case-alias parent dir). */
export function pathsConflict(left: PathInput, right: PathInput): boolean {
    return findConflictIndex(left.split("/"), right.split("/")) !== undefined;
}

export function conflictsWithFolder(
    path: PathInput,
    folder: PathInput
): boolean {
    return !path.startsWith(folder + "/") && pathsConflict(path, folder);
}

const encoder = new TextEncoder();

export function isPortableSegment(part: string): boolean {
    return (
        part.length > 0 &&
        part.isWellFormed() &&
        !/[/<>:"\\|?*\p{Cc}]|[. ]$/u.test(part) &&
        !reservedName(part) &&
        encoder.encode(part).length <= 255
    );
}

interface PathNode<T> {
    spelling: string;
    file: boolean;
    children: Map<string, PathNode<T>>;
    owners?: Set<T>;
}

// A prefix may be reserved more than once, including by incompatible local
// spellings. Such a prefix cannot safely be shared by a new path.
export class PathIndex<T = never> {
    private readonly root = new Map<string, PathNode<T>>();

    public constructor(
        paths: Iterable<PathInput> = [],
        folders: Iterable<PathInput> = []
    ) {
        for (const path of paths) {
            this.reserve(path);
        }

        for (const folder of folders) {
            this.insert(folder, "folder");
        }
    }

    public reserve(
        path: PathInput,
        owner?: T,
        kind: "file" | "folder" = "file"
    ): void {
        this.insert(path, kind, owner);
    }

    // Only a portable namespace with one owner per entry can remove paths.
    public release(path: PathInput, owner: T): void {
        let parent = this.root;

        for (const part of path.split("/")) {
            const key = getPathKey(part);
            const node = parent.get(key);
            if (node?.owners?.delete(owner) !== true) {
                return;
            }

            if (!node.owners.size) {
                parent.delete(key);
                return;
            }

            parent = node.children;
        }
    }

    public conflicts(path: PathInput): boolean {
        return this.findConflict(path.split("/")) !== undefined;
    }

    public conflict(parts: readonly string[]): number | undefined {
        return this.findConflict(parts)?.index;
    }

    // A mixed-spelling local directory can contain both matching and
    // conflicting descendants. Callers check these candidates individually.
    public candidates(path: PathInput): Iterable<T> {
        return this.findConflict(path.split("/"))?.node.owners ?? [];
    }

    public allocate(
        wanted: PathInput,
        id: DocumentId,
        kind: "file" | "folder" = "file"
    ): RelativePath {
        return this.allocateParts(portableParts(wanted), id, kind);
    }

    // Keep initial conflict names stable across scans, even when local
    // documents have not yet been assigned permanent IDs.
    public allocateInitial(
        wanted: RelativePath,
        tag: StateTag
    ): RelativePath | Promise<RelativePath> {
        const parts = portableParts(wanted);
        if (this.conflict(parts) === undefined) {
            return parseRelativePath(parts.join("/"));
        }

        return this.initialConflict(parts, wanted, tag);
    }

    private async initialConflict(
        parts: string[],
        wanted: RelativePath,
        tag: StateTag
    ): Promise<RelativePath> {
        const digest = await hash(
            encoder.encode(JSON.stringify([tag, wanted]))
        );
        const token = [
            digest.slice(0, 8),
            digest.slice(8, 12),
            digest.slice(12, 16),
            digest.slice(16, 20),
            digest.slice(20, 32)
        ].join("-");

        return this.allocateParts(parts, token, "file");
    }

    private allocateParts(
        parts: string[],
        token: string,
        kind: "file" | "folder"
    ): RelativePath {
        const current = [...parts];
        const suffix = " (conflict " + token + ")";

        for (let attempt = 0; ; attempt++) {
            const index = this.conflict(current);
            if (index === undefined) {
                return parseRelativePath(current.join("/"));
            }

            const candidate = appendSuffix(
                parts[index] ?? "_",
                suffix + (attempt ? " (" + attempt + ")" : ""),
                kind === "file" && index === current.length - 1
            );

            if (candidate === current[index]) {
                throw new Error(
                    "Unable to allocate a portable path: " + parts.join("/")
                );
            }

            current[index] = candidate;
        }
    }

    private insert(path: PathInput, kind: "file" | "folder", owner?: T): void {
        let parent = this.root;
        const parts = path.split("/");

        for (const [index, part] of parts.entries()) {
            const key = getPathKey(part);
            let node = parent.get(key);

            if (!node) {
                node = { spelling: part, file: false, children: new Map() };
                parent.set(key, node);
            }

            if (owner !== undefined) {
                (node.owners ??= new Set()).add(owner);
            }

            if (
                node.spelling !== part ||
                (kind === "file" && index === parts.length - 1)
            ) {
                node.file = true;
                break;
            }

            parent = node.children;
        }
    }

    private findConflict(
        parts: readonly string[]
    ): { index: number; node: PathNode<T> } | undefined {
        let parent = this.root;

        for (const [index, part] of parts.entries()) {
            const node = parent.get(getPathKey(part));
            if (!node) {
                return undefined;
            }

            if (
                node.file ||
                node.spelling !== part ||
                index === parts.length - 1
            ) {
                return { index, node };
            }

            parent = node.children;
        }

        return undefined;
    }
}

// Maintain one index per kind. A folder can be a parent of a new file,
// while a file at the same prefix blocks every descendant.
export class PortablePathIndex {
    private readonly paths = new PathIndex<PathInput>();

    public constructor(private readonly kind: "file" | "folder") {}

    public add(path: PathInput): void {
        this.paths.reserve(path, path, this.kind);
    }

    public delete(path: PathInput): void {
        this.paths.release(path, path);
    }

    public candidates(path: PathInput): Iterable<PathInput> {
        return this.paths.candidates(path);
    }
}

export function validatePortablePaths(paths: Iterable<PathInput>): void {
    const occupied = new PathIndex();

    for (const path of paths) {
        if (
            path !== normalizePath(path) ||
            isInternalPath(path) ||
            !path.split("/").every(isPortableSegment)
        ) {
            throw SyncError.protocol(
                "Invalid portable path: " + path,
                "automatic"
            );
        }

        if (occupied.conflicts(path)) {
            throw new SyncError("Conflicting path: " + path, {
                kind: "conflict",
                action: "reviewConflict",
                retry: "automatic",
                path
            });
        }

        occupied.reserve(path);
    }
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
    right: readonly string[]
): number | undefined {
    const shared = Math.min(left.length, right.length);

    for (let i = 0; i < shared; i++) {
        const a = left[i] ?? "";
        const b = right[i] ?? "";

        if (a !== b) {
            const key = getPathKey(b);
            return getPathKey(a) === key ? i : undefined;
        }
    }

    return shared - 1;
}

function reservedName(part: string): boolean {
    const stem = getPathKey((part.split(".", 1)[0] ?? "").replace(/ +$/u, ""));

    return /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/u.test(
        stem
    );
}

function portableParts(wanted: PathInput): string[] {
    const parts = wanted.split("/").map(sanitizeSegment);

    if (isInternalPath(parts.join("/"))) {
        parts[0] = "_" + parts[0];
    }

    return parts;
}

function sanitizeSegment(part: string): string {
    const result = normalizePath(part.toWellFormed())
        .replace(/[<>:"\\|?*\p{Cc}]/gu, "_")
        .replace(/[. ]+$/u, "_");
    const safe = reservedName(result) ? "_" + result : result || "_";

    if (encoder.encode(safe).length <= 255) {
        return safe;
    }

    const shortened = appendSuffix(safe, "").replace(/[. ]+$/u, "_");

    return reservedName(shortened)
        ? appendSuffix("_" + shortened, "")
        : shortened;
}
