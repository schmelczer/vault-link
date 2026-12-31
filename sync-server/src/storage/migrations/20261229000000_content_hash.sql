-- Existing versions have no saved digest. Keep them readable without
-- scanning the entire chunk store during startup.
ALTER TABLE documents ADD COLUMN content_hash TEXT;

DROP VIEW live_document_metadata;

CREATE VIEW live_document_metadata AS
SELECT c.document_id, c.path, c.version, c.content_version,
       d.updated_date, d.user_id, d.device_id, d.content_size, d.content_hash
FROM current_documents c JOIN documents d ON d.vault_update_id = c.content_version;
