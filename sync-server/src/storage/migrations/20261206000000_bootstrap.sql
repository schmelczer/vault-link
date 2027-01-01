CREATE TABLE events (
    -- Per-vault sequence number used as a monotonic version.
    -- Cap IDs at JavaScript's Number.MAX_SAFE_INTEGER (2^53 - 1) so clients can represent every ID exactly.
    event_id INTEGER PRIMARY KEY CHECK(event_id <= 9007199254740991),
    -- Fresh UUID per committed event; combined with event_id to form the vault ETag/stateTag.
    event_token TEXT NOT NULL,
    -- Every event belongs to one document, including renames and deletions.
    document_id TEXT NOT NULL,
    -- Client-chosen UUID reused when retrying a write so the server can return the original acknowledgement.
    request_id TEXT NOT NULL UNIQUE,
    -- SHA-256 of the operation and payload, including the document ID for document writes.
    -- A different fingerprint for the same request_id means the server must reject the retry.
    request_fingerprint BLOB NOT NULL
);

CREATE INDEX events_by_document ON events(document_id);

-- Cancellation and publication are serialized by the vault writer.
CREATE TABLE cancelled_uploads (
    request_id TEXT PRIMARY KEY
) WITHOUT ROWID;

CREATE TABLE documents (
    vault_update_id INTEGER PRIMARY KEY REFERENCES events(event_id),
    updated_date TEXT NOT NULL,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    content_size INTEGER NOT NULL CHECK(content_size >= 0),
    content_hash TEXT NOT NULL CHECK(length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
    -- Restores reference the original immutable chunks. Uploads reference themselves.
    chunk_version INTEGER NOT NULL REFERENCES documents(vault_update_id)
);

CREATE TABLE document_chunks (
    version INTEGER NOT NULL REFERENCES documents(vault_update_id),
    chunk_index INTEGER NOT NULL,
    bytes BLOB NOT NULL CHECK(length(bytes) BETWEEN 1 AND 65536),
    PRIMARY KEY (version, chunk_index)
) WITHOUT ROWID;

CREATE TABLE current_documents (
    document_id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    -- The canonical key enforces uniqueness for every live path.
    path_key TEXT NOT NULL UNIQUE,
    version INTEGER NOT NULL REFERENCES events(event_id),
    content_version INTEGER NOT NULL REFERENCES documents(vault_update_id)
);

CREATE VIEW live_document_metadata AS
SELECT c.document_id, c.path, c.version, c.content_version,
       d.updated_date, d.user_id, d.device_id, d.content_size, d.content_hash
FROM current_documents c JOIN documents d ON d.vault_update_id = c.content_version;

CREATE TABLE deleted_documents (
    deleted_version INTEGER PRIMARY KEY REFERENCES events(event_id),
    content_version INTEGER NOT NULL REFERENCES documents(vault_update_id),
    path TEXT NOT NULL,
    deleted_date INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL
);

CREATE INDEX deleted_documents_by_date ON deleted_documents(deleted_date);
