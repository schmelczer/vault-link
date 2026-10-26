import {
    reconcile,
    type TextWithCursors,
    type TextWithOptionalCursors
} from "reconcile-text";
import type { FileSnapshot } from "../snapshot";
import { decodeText } from "./decode-text";
import { isBinary } from "./is-binary";
import { isFileTypeMergeable } from "./is-file-type-mergeable";

// Validate snapshots once, then merge the latest local text and cursors synchronously.
export function createTextMerger(
    path: string,
    base: FileSnapshot | undefined,
    local: FileSnapshot,
    remote: FileSnapshot,
    extensions: string[]
): ((current: TextWithOptionalCursors) => TextWithCursors) | undefined {
    const inputs = [
        base?.content ?? new Uint8Array(),
        local.content,
        remote.content
    ];

    if (!isFileTypeMergeable(path, extensions) || inputs.some(isBinary)) {
        return undefined;
    }

    const parentText = decodeText(base?.content ?? new Uint8Array());
    const remoteText = decodeText(remote.content);

    return (current) => reconcile(parentText, current, remoteText);
}
