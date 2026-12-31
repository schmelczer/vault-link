import { createHash } from "node:crypto";
import {
    parseContentHash,
    parseDocumentId,
    type ContentHash,
    type DocumentId,
    isDocumentId
} from "../src/domain";

// Stable UUIDs keep references to the same named fixture identical across restarts.
export function testId(label: string): DocumentId {
    if (isDocumentId(label)) {
        return label;
    }

    // Keep single-letter fixtures in lexical order for path tie-break tests.
    const prefix = Buffer.from(label).toString("hex").slice(0, 8);
    const hex = prefix + testHash(label).slice(prefix.length);

    return parseDocumentId(
        [
            hex.slice(0, 8),
            hex.slice(8, 12),
            hex.slice(12, 16),
            hex.slice(16, 20),
            hex.slice(20, 32)
        ].join("-")
    );
}

export function testHash(text: string): ContentHash {
    return parseContentHash(createHash("sha256").update(text).digest("hex"));
}
