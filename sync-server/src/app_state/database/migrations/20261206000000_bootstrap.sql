CREATE TABLE events (
    -- Per-vault sequence number used as a monotonic version.
    -- Cap IDs at JavaScript's Number.MAX_SAFE_INTEGER (2^53 - 1) so clients can represent every ID exactly.
    event_id INTEGER PRIMARY KEY CHECK(event_id <= 9007199254740991),
    -- Fresh UUID per committed event; combined with event_id to form the vault ETag/stateTag.
    event_token TEXT NOT NULL,
    -- Client-chosen UUID reused when retrying a write so the server can return the original acknowledgement.
    request_id TEXT NOT NULL UNIQUE,
    -- SHA-256 of the operation and payload, including the document ID for document writes.
    -- A different fingerprint for the same request_id means the server must reject the retry.
    request_fingerprint BLOB NOT NULL
);

CREATE TABLE documents (
    vault_update_id INTEGER PRIMARY KEY REFERENCES events(event_id),
    document_id TEXT NOT NULL,
    updated_date TEXT NOT NULL,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    content BLOB NOT NULL
);

CREATE INDEX documents_by_id ON documents(document_id);

CREATE TABLE current_documents (
    document_id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    path_key TEXT NOT NULL,
    version INTEGER NOT NULL REFERENCES events(event_id),
    content_version INTEGER NOT NULL REFERENCES documents(vault_update_id)
);

CREATE INDEX current_documents_by_key ON current_documents(path_key);
