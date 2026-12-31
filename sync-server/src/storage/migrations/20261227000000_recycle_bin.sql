-- A restore creates a fresh document and content version. Its bytes remain
-- in the original immutable chunk set, even after repeated restores.
ALTER TABLE documents ADD COLUMN chunk_version INTEGER REFERENCES documents(vault_update_id);

CREATE TABLE deleted_documents (
    deleted_version INTEGER PRIMARY KEY REFERENCES events(event_id),
    content_version INTEGER NOT NULL REFERENCES documents(vault_update_id),
    path TEXT NOT NULL,
    deleted_date INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL
);

CREATE INDEX deleted_documents_by_date ON deleted_documents(deleted_date);
