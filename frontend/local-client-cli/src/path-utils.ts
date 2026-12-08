import * as path from "path";

// Convert a native platform path to forward slashes (no-op on non-Windows)
export function toUnixPath(nativePath: string): string {
    return nativePath.split(path.sep).join(path.posix.sep);
}
