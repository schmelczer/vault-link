CREATE TABLE events (
    -- Per-vault sequence number used as a version and as the cursor for fetching later events.
    -- Cap IDs at JavaScript's Number.MAX_SAFE_INTEGER (2^53 - 1) so clients can represent every ID exactly.
    event_id INTEGER PRIMARY KEY CHECK(event_id <= 9007199254740991),
    -- The server gives each committed event a fresh UUID. If a restore reuses an event_id,
    -- the new token lets clients detect that their saved checkpoint belongs to the old history.
    event_token TEXT NOT NULL,
    -- The client reuses this UUID when retrying a write, so the server can return the original
    -- acknowledgement. If a restore erased the write, committing it again gets a fresh event_token.
    request_id TEXT NOT NULL UNIQUE,
    -- SHA-256 of the operation and payload, including the document ID for content writes.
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

CREATE TABLE file_manifests (
    file_manifest_id INTEGER PRIMARY KEY REFERENCES events(event_id),
    parent_file_manifest_id INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    changes TEXT NOT NULL CHECK(json_valid(changes)),
    directory_changes TEXT NOT NULL CHECK(json_valid(directory_changes))
);

CREATE TABLE current_manifest_entries (
    document_id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    path_key TEXT NOT NULL
);

CREATE INDEX manifest_files_by_key ON current_manifest_entries(path_key);

CREATE TABLE current_manifest_directories (
    path TEXT PRIMARY KEY,
    path_key TEXT NOT NULL
);

CREATE INDEX manifest_directories_by_key ON current_manifest_directories(path_key);
