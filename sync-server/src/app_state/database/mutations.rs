use anyhow::Result;

use super::{
    AllocatedEvent, Database, Transaction, format_state_tag,
    models::{DocumentId, StoredDocumentVersion, VaultUpdateId},
};
use crate::server::portable_path::{manifest_sort_key, validate_neighbor};

#[derive(Debug)]
pub enum PathMutationError {
    Conflict,
    Database(sqlx::Error),
}

impl From<sqlx::Error> for PathMutationError {
    fn from(error: sqlx::Error) -> Self {
        Self::Database(error)
    }
}

impl Database {
    pub async fn allocate_event(
        tx: &mut Transaction<'_>,
        request_id: uuid::Uuid,
        fingerprint: &[u8],
    ) -> Result<AllocatedEvent> {
        let token = uuid::Uuid::new_v4().simple().to_string();
        let event_id = sqlx::query(
            "INSERT INTO events(request_id, request_fingerprint, event_token) VALUES (?, ?, ?)",
        )
        .bind(request_id.hyphenated())
        .bind(fingerprint)
        .bind(&token)
        .execute(&mut **tx)
        .await?
        .last_insert_rowid();

        Ok(AllocatedEvent {
            event_id,
            state_tag: format_state_tag(event_id, &token),
        })
    }

    pub async fn insert_document_version(
        tx: &mut Transaction<'_>,
        version: &StoredDocumentVersion,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO documents(vault_update_id, document_id, updated_date, user_id, device_id, content)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(version.vault_update_id)
        .bind(version.document_id.hyphenated())
        .bind(version.updated_date)
        .bind(&version.user_id)
        .bind(&version.device_id)
        .bind(&version.content)
        .execute(&mut **tx)
        .await?;

        Ok(())
    }

    pub async fn check_path_available(
        tx: &mut Transaction<'_>,
        path: &str,
        exclude_document_id: &DocumentId,
    ) -> Result<String, PathMutationError> {
        let key = manifest_sort_key(path);
        let exclude = exclude_document_id.hyphenated();
        let neighbors: Vec<String> = sqlx::query_scalar(
            "SELECT path FROM (SELECT path FROM current_documents
                WHERE path_key < ?1 AND document_id != ?2 ORDER BY path_key DESC LIMIT 1)
             UNION ALL SELECT path FROM (SELECT path FROM current_documents
                WHERE path_key >= ?1 AND document_id != ?2 ORDER BY path_key LIMIT 1)",
        )
        .bind(&key)
        .bind(exclude)
        .fetch_all(&mut **tx)
        .await?;

        for neighbor in neighbors {
            if validate_neighbor(path, &neighbor).is_err() {
                return Err(PathMutationError::Conflict);
            }
        }

        Ok(key)
    }

    pub async fn upsert_current_document(
        tx: &mut Transaction<'_>,
        document_id: &DocumentId,
        path: &str,
        path_key: &str,
        version: VaultUpdateId,
        content_version: VaultUpdateId,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO current_documents(document_id, path, path_key, version, content_version)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(document_id) DO UPDATE SET
                 path = excluded.path,
                 path_key = excluded.path_key,
                 version = excluded.version,
                 content_version = excluded.content_version",
        )
        .bind(document_id.hyphenated())
        .bind(path)
        .bind(path_key)
        .bind(version)
        .bind(content_version)
        .execute(&mut **tx)
        .await?;

        Ok(())
    }

    pub async fn delete_current_document(
        tx: &mut Transaction<'_>,
        document_id: &DocumentId,
    ) -> Result<()> {
        sqlx::query("DELETE FROM current_documents WHERE document_id = ?")
            .bind(document_id.hyphenated())
            .execute(&mut **tx)
            .await?;

        Ok(())
    }
}
