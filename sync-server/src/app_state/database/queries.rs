use anyhow::Result;

use super::{AllocatedEvent, Database, EMPTY_STATE_TAG, Transaction, format_state_tag};
use crate::{
    protocol::http::{DocumentVersionWithoutContent, VaultDocument, VaultSnapshot},
    vault::{
        ids::{DocumentId, VaultUpdateId},
        portable_path::{path_sort_key, validate_neighbor},
    },
};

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
    pub async fn check_path_available(
        tx: &mut Transaction<'_>,
        path: &str,
        exclude_document_id: &DocumentId,
    ) -> Result<String, PathMutationError> {
        let key = path_sort_key(path);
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

    pub async fn find_event_by_request_id(
        tx: &mut Transaction<'_>,
        request_id: uuid::Uuid,
    ) -> Result<Option<(AllocatedEvent, Vec<u8>)>> {
        let row: Option<(VaultUpdateId, String, Vec<u8>)> = sqlx::query_as(
            "SELECT event_id, event_token, request_fingerprint FROM events WHERE request_id = ?",
        )
        .bind(request_id.hyphenated())
        .fetch_optional(&mut **tx)
        .await?;
        Ok(row.map(|(event_id, token, fingerprint)| {
            (
                AllocatedEvent {
                    event_id,
                    state_tag: format_state_tag(event_id, &token),
                },
                fingerprint,
            )
        }))
    }

    pub async fn get_vault_head(tx: &mut Transaction<'_>) -> Result<(VaultUpdateId, String)> {
        let row: Option<(VaultUpdateId, String)> = sqlx::query_as(
            "SELECT event_id, event_token FROM events ORDER BY event_id DESC LIMIT 1",
        )
        .fetch_optional(&mut **tx)
        .await?;
        Ok(match row {
            Some((event_id, token)) => (event_id, format_state_tag(event_id, &token)),
            None => (0, EMPTY_STATE_TAG.to_owned()),
        })
    }

    pub async fn get_latest_event_id(tx: &mut Transaction<'_>) -> Result<VaultUpdateId> {
        Ok(
            sqlx::query_scalar("SELECT COALESCE(MAX(event_id), 0) FROM events")
                .fetch_one(&mut **tx)
                .await?,
        )
    }

    pub async fn get_document_metadata_by_version(
        tx: &mut Transaction<'_>,
        version: VaultUpdateId,
    ) -> Result<Option<DocumentVersionWithoutContent>> {
        Ok(sqlx::query_as::<_, DocumentVersionWithoutContent>(
            "SELECT vault_update_id, document_id, updated_date, user_id, device_id,
                    length(content) AS content_size
             FROM documents WHERE vault_update_id = ?",
        )
        .bind(version)
        .fetch_optional(&mut **tx)
        .await?)
    }

    pub async fn has_document_history(tx: &mut Transaction<'_>, id: &DocumentId) -> Result<bool> {
        Ok(
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM documents WHERE document_id = ?)")
                .bind(id.hyphenated())
                .fetch_one(&mut **tx)
                .await?,
        )
    }

    pub async fn get_current_document(
        tx: &mut Transaction<'_>,
        id: &DocumentId,
    ) -> Result<Option<VaultDocument>> {
        Ok(sqlx::query_as::<_, VaultDocument>(
            "SELECT c.document_id, c.path, c.version, c.content_version,
                    d.updated_date, d.user_id, d.device_id,
                    length(d.content) AS content_size
             FROM current_documents c
             JOIN documents d ON d.vault_update_id = c.content_version
             WHERE c.document_id = ?",
        )
        .bind(id.hyphenated())
        .fetch_optional(&mut **tx)
        .await?)
    }

    pub async fn get_document_history(
        tx: &mut Transaction<'_>,
        id: &DocumentId,
        before: Option<VaultUpdateId>,
        page_size: usize,
    ) -> Result<Vec<DocumentVersionWithoutContent>> {
        let upper_bound = before.unwrap_or(i64::MAX);
        Ok(sqlx::query_as::<_, DocumentVersionWithoutContent>(
            "SELECT vault_update_id, document_id, updated_date, user_id, device_id,
                    length(content) AS content_size
             FROM documents
             WHERE document_id = ? AND vault_update_id < ?
             ORDER BY vault_update_id DESC
             LIMIT ?",
        )
        .bind(id.hyphenated())
        .bind(upper_bound)
        .bind(i64::try_from(page_size)?)
        .fetch_all(&mut **tx)
        .await?)
    }

    pub async fn get_document_content(
        tx: &mut Transaction<'_>,
        document_id: &DocumentId,
        version: VaultUpdateId,
    ) -> Result<Option<Vec<u8>>> {
        Ok(sqlx::query_scalar(
            "SELECT content FROM documents WHERE vault_update_id = ? AND document_id = ?",
        )
        .bind(version)
        .bind(document_id.hyphenated())
        .fetch_optional(&mut **tx)
        .await?)
    }

    pub async fn get_vault_snapshot_with_head(
        tx: &mut Transaction<'_>,
        head_event_id: VaultUpdateId,
        state_tag: String,
    ) -> Result<VaultSnapshot> {
        let documents = sqlx::query_as::<_, VaultDocument>(
            "SELECT c.document_id, c.path, c.version, c.content_version,
                    d.updated_date, d.user_id, d.device_id,
                    length(d.content) AS content_size
             FROM current_documents c
             JOIN documents d ON d.vault_update_id = c.content_version
             ORDER BY c.version",
        )
        .fetch_all(&mut **tx)
        .await?;

        Ok(VaultSnapshot {
            head_event_id,
            state_tag,
            documents,
        })
    }

    #[cfg(test)]
    pub async fn get_vault_snapshot(tx: &mut Transaction<'_>) -> Result<VaultSnapshot> {
        let (head_event_id, state_tag) = Self::get_vault_head(tx).await?;
        Self::get_vault_snapshot_with_head(tx, head_event_id, state_tag).await
    }
}
