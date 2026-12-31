import { SyncError } from "./errors/errors";

declare const domain: unique symbol;

type Domain<Value, Name extends string> = Value & { readonly [domain]: Name };

export type DocumentId = Domain<string, "DocumentId">;
export type RequestId = Domain<string, "RequestId">;
export type RecoveryId = Domain<string, "RecoveryId">;
export type PublicationId = Domain<string, "PublicationId">;
export type DeviceId = Domain<string, "DeviceId">;
export type RelativePath = Domain<string, "RelativePath">;
export type ContentHash = Domain<string, "ContentHash">;
export type VaultUpdateId = Domain<number, "VaultUpdateId">;
export type StateTag = Domain<string, "StateTag">;

// Hosts and serialized checkpoints supply plain primitives. They can enter
// the corresponding parser, but a value from a different domain cannot.
type DomainInput<
    T extends
        | DocumentId
        | RequestId
        | RecoveryId
        | PublicationId
        | DeviceId
        | RelativePath
        | ContentHash
        | VaultUpdateId
        | StateTag
> = (T extends number ? number : string) & {
    readonly [domain]?: T[typeof domain];
};

export type DocumentIdInput = DomainInput<DocumentId>;
export type RecoveryIdInput = DomainInput<RecoveryId>;
export type PathInput = DomainInput<RelativePath>;
type HashInput = DomainInput<ContentHash>;
type TagInput = DomainInput<StateTag>;
export type UpdateIdInput = DomainInput<VaultUpdateId>;

export function parseRequestId(value: DomainInput<RequestId>): RequestId {
    if (!isRequestId(value)) {
        throw SyncError.protocol("Invalid request ID", "manual");
    }

    return value;
}

export function isRequestId(value: unknown): value is RequestId {
    return isUuid(value);
}

export function parseRecoveryId(value: RecoveryIdInput): RecoveryId {
    if (!isRecoveryId(value)) {
        throw SyncError.protocol("Invalid recovery ID", "manual");
    }

    return value;
}

export function isRecoveryId(value: unknown): value is RecoveryId {
    return isUuid(value);
}

export function parsePublicationId(
    value: DomainInput<PublicationId>
): PublicationId {
    if (!isPublicationId(value)) {
        throw SyncError.protocol("Invalid publication ID", "manual");
    }

    return value;
}

export function isPublicationId(value: unknown): value is PublicationId {
    return (
        typeof value === "string" && value.length > 0 && !value.includes("\0")
    );
}

export function parseDeviceId(value: DomainInput<DeviceId>): DeviceId {
    if (!isDeviceId(value)) {
        throw SyncError.protocol("Invalid device ID", "manual");
    }

    return value;
}

export function isDeviceId(value: unknown): value is DeviceId {
    return typeof value === "string" && value.trim().length > 0;
}

export function parseDocumentId(value: DocumentIdInput): DocumentId {
    if (!isDocumentId(value)) {
        throw SyncError.protocol("Invalid document ID", "manual");
    }

    return value;
}

export function isDocumentId(value: unknown): value is DocumentId {
    return isUuid(value);
}

export function parseRelativePath(value: PathInput): RelativePath {
    if (!isRelativePath(value)) {
        throw SyncError.protocol("Invalid vault-relative path", "manual");
    }

    return value;
}

// A POSIX adapter may enumerate a name such as a:b.txt. Keep it until
// destination allocation has produced a portable name. Blocked entries
// are opaque names and are never passed back to the filesystem for I/O.
export function parseLocalPath(
    value: PathInput,
    blocked = false
): RelativePath {
    if (!isLocalPath(value, blocked)) {
        throw new SyncError("Invalid local filename “" + value + "”.", {
            kind: "conflict",
            action: "reviewConflict",
            retry: "manual",
            path: value
        });
    }

    return value;
}

export function parseContentHash(value: HashInput): ContentHash {
    if (!isContentHash(value)) {
        throw SyncError.protocol("Invalid content hash", "manual");
    }

    return value;
}

export function parseVaultUpdateId(value: UpdateIdInput): VaultUpdateId {
    if (!isVaultUpdateId(value)) {
        throw SyncError.protocol("Invalid vault update ID", "manual");
    }

    return value;
}

export function parseStateTag(value: TagInput): StateTag {
    if (!isStateTag(value)) {
        throw SyncError.protocol("Invalid vault state tag", "manual");
    }

    return value;
}

export function isRelativePath(value: unknown): value is RelativePath {
    return isLocalPath(value, false) && !/^[a-z]:/iu.test(value);
}

export function isLocalPath(
    value: unknown,
    blocked = false
): value is RelativePath {
    return (
        typeof value === "string" &&
        !value.includes("\0") &&
        (blocked || !value.includes("\\")) &&
        value
            .split("/")
            .every((part) => part !== "" && part !== "." && part !== "..")
    );
}

export function isContentHash(value: unknown): value is ContentHash {
    return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

export function isVaultUpdateId(value: unknown): value is VaultUpdateId {
    return (
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    );
}

export function isStateTag(value: unknown): value is StateTag {
    if (
        typeof value !== "string" ||
        !/^(?:0|[1-9][0-9]*):[^\s"\p{Cc}]+$/u.test(value)
    ) {
        return false;
    }

    return isVaultUpdateId(Number(value.slice(0, value.indexOf(":"))));
}

export function matchesEvent(
    tag: unknown,
    event: VaultUpdateId
): tag is StateTag {
    return isStateTag(tag) && tag.startsWith(String(event) + ":");
}

// Object.keys and Object.entries erase the domain of record keys.
export function documentKeys(
    table: Readonly<Record<DocumentId, unknown>>
): DocumentId[] {
    const keys = Object.keys(table);

    if (!keys.every(isDocumentId)) {
        throw SyncError.protocol("Invalid document ID", "manual");
    }

    return keys;
}

export function documentEntries<T>(
    table: Readonly<Record<DocumentId, T>>
): [DocumentId, T][] {
    return documentKeys(table).map((id) => {
        const row = table[id];

        if (row === undefined) {
            throw SyncError.protocol("Missing document row", "manual");
        }

        return [id, row];
    });
}

function isUuid(value: unknown): value is string {
    return (
        typeof value === "string" &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value)
    );
}
