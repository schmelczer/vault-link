import type { DocumentId, RelativePath } from "../persistence/store";

export type FileManifestEntries = Record<DocumentId, RelativePath>;
