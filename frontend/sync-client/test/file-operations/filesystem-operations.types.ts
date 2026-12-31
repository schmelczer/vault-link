import type { FileSystemOperations } from "sync-client/host";
import type {
    NodeFileSystemOperations,
    StreamingFiles
} from "../../node/index";
import type { MemoryDisk } from "../test-helpers";

type PlainDisk = Omit<MemoryDisk, "renameIfUnchanged">;
type WithHooks<Keys extends keyof FileSystemOperations> = PlainDisk &
    Required<Pick<FileSystemOperations, Keys>>;
type Adapter<T extends FileSystemOperations> = T;

// Type-check the combinations accepted at the SyncClient boundary.
export type FileSystemContracts = [
    Adapter<MemoryDisk>,
    Adapter<NodeFileSystemOperations>,
    Adapter<StreamingFiles>,
    Adapter<WithHooks<"listPortablePaths" | "renameIfUnchanged">>,
    Adapter<WithHooks<"streams" | "renameIfUnchanged">>,

    // @ts-expect-error A plain rename provides no publication guarantee.
    Adapter<PlainDisk>,
    // @ts-expect-error Plain renames cannot commit folder changes.
    Adapter<WithHooks<"listPortablePaths">>,
    // @ts-expect-error Streamed downloads skip the guarded write.
    Adapter<WithHooks<"listPortablePaths" | "renameIfUnchanged" | "streams">>,
    // @ts-expect-error Recovery needs a matching cleanup hook.
    Adapter<WithHooks<"recoverableRename">>,
    // @ts-expect-error Cleanup requires a recovery ticket.
    Adapter<WithHooks<"finishRename">>,
    // @ts-expect-error Guarded renames and recoverable copies are alternatives.
    Adapter<NodeFileSystemOperations & WithHooks<"renameIfUnchanged">>
];
