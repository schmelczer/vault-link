import type { RelativePath } from "../persistence/database";
import { toHashedSnapshot, type HashedSnapshot } from "../snapshot";
import { decodeText } from "../utils/decode-text";
import { createTextMerger } from "../utils/text-merge";

export async function mergeContent(
    path: RelativePath,
    base: HashedSnapshot | undefined,
    local: HashedSnapshot,
    remote: HashedSnapshot,
    extensions: string[]
): Promise<HashedSnapshot> {
    if (local.hash === remote.hash) {
        return {
            ...remote,
            cursors: local.cursors
        };
    }

    if (!local.cursors && local.hash === base?.hash) {
        return remote;
    }

    if (remote.hash === base?.hash) {
        return local;
    }

    const mergeText = createTextMerger(path, base, local, remote, extensions);

    // Concurrent unmergeable edits keep the server's content.
    if (!mergeText) {
        return remote;
    }

    const merged = mergeText({
        text: decodeText(local.content),
        cursors: local.cursors
    });

    return toHashedSnapshot({
        content: new TextEncoder().encode(merged.text),
        cursors: local.cursors ? merged.cursors : undefined
    });
}
