export {
    FileKind,
    type FileSystemOperations,
    type FileListing,
    type FileListOptions,
    type FileStat,
    type FileRevision,
    type PublicationOutcome,
    type RecordPublication,
    type FolderChanges
} from "./file-operations/filesystem-operations";
export type {
    FileStreams,
    UploadSource,
    Download,
    StagedFile
} from "./file-operations/streams";
export {
    hash as contentHash,
    tryDecodeText,
    type FileSnapshot
} from "./utils/content-utils";
export {
    isReservedPath,
    normalizePath,
    PortablePathIndex
} from "./utils/portable-path";
export { suggestPath, validatePath } from "./file-operations/local-paths";

export {
    parseRelativePath,
    parseDocumentId,
    parseDeviceId,
    parsePublicationId,
    parseRequestId,
    parseVaultUpdateId,
    parseStateTag,
    parseContentHash,
    type PathInput,
    type PublicationId,
    type RequestId
} from "./domain";

export {
    fetchTransport,
    type DocumentBody,
    type HttpTransport
} from "./services/http-transport";
export type { WebSocketConstructor } from "./services/websocket-manager";
export type { SyncClock } from "./services/clock";
