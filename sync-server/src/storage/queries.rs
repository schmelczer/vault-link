use anyhow::Result;

use super::{AllocatedEvent, EMPTY_STATE_TAG, ReadTransaction, format_state_tag};
use crate::{
    vault::document::{DocumentVersionWithoutContent, VaultDocument, VaultSnapshot},
    vault::{
        ids::{DocumentId, VaultUpdateId},
        portable_path::{path_sort_key, validate_neighbor},
    },
};

impl ReadTransaction {
    /// Returns `Ok(Some(path_key))` when `path` does not collide with any other
    /// live document, or `Ok(None)` when a colliding path already exists.
    pub async fn check_path_available(
        &mut self,
        path: &str,
        exclude_document_id: &DocumentId,
    ) -> Result<Option<String>> {
        let key = path_sort_key(path);
        let Some(tx) = self.0.as_mut() else {
            return Ok(Some(key));
        };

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
                return Ok(None);
            }
        }

        Ok(Some(key))
    }

    pub async fn find_event_by_request_id(
        &mut self,
        request_id: uuid::Uuid,
    ) -> Result<Option<(AllocatedEvent, Vec<u8>)>> {
        let Some(tx) = self.0.as_mut() else {
            return Ok(None);
        };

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

    pub async fn get_vault_head(&mut self) -> Result<(VaultUpdateId, String)> {
        let Some(tx) = self.0.as_mut() else {
            return Ok((0, EMPTY_STATE_TAG.to_owned()));
        };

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

    pub async fn contains_state_tag(
        &mut self,
        tag: &str,
        min_event_id: VaultUpdateId,
    ) -> Result<bool> {
        if tag == EMPTY_STATE_TAG {
            return Ok(min_event_id == 0);
        }
        let Some((id, token)) = tag.split_once(':') else {
            return Ok(false);
        };
        let Some(id) = id
            .parse::<VaultUpdateId>()
            .ok()
            .filter(|&id| id > 0 && id >= min_event_id)
        else {
            return Ok(false);
        };
        let Some(tx) = self.0.as_mut() else {
            return Ok(false);
        };
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM events WHERE event_id = ? AND event_token = ?)",
        )
        .bind(id)
        .bind(token)
        .fetch_one(&mut **tx)
        .await?)
    }

    pub async fn get_latest_event_id(&mut self) -> Result<VaultUpdateId> {
        let Some(tx) = self.0.as_mut() else {
            return Ok(0);
        };

        Ok(
            sqlx::query_scalar("SELECT COALESCE(MAX(event_id), 0) FROM events")
                .fetch_one(&mut **tx)
                .await?,
        )
    }

    pub async fn get_document_metadata_by_version(
        &mut self,
        version: VaultUpdateId,
    ) -> Result<Option<DocumentVersionWithoutContent>> {
        let Some(tx) = self.0.as_mut() else {
            return Ok(None);
        };

        Ok(sqlx::query_as::<_, DocumentVersionWithoutContent>(
            "SELECT vault_update_id, document_id, updated_date, user_id, device_id,
                    length(content) AS content_size
             FROM documents WHERE vault_update_id = ?",
        )
        .bind(version)
        .fetch_optional(&mut **tx)
        .await?)
    }

    pub async fn has_document_history(&mut self, id: &DocumentId) -> Result<bool> {
        let Some(tx) = self.0.as_mut() else {
            return Ok(false);
        };

        Ok(
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM documents WHERE document_id = ?)")
                .bind(id.hyphenated())
                .fetch_one(&mut **tx)
                .await?,
        )
    }

    pub async fn get_current_document(&mut self, id: &DocumentId) -> Result<Option<VaultDocument>> {
        let Some(tx) = self.0.as_mut() else {
            return Ok(None);
        };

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
        &mut self,
        id: &DocumentId,
        before: Option<VaultUpdateId>,
        page_size: usize,
    ) -> Result<Vec<DocumentVersionWithoutContent>> {
        let limit = i64::try_from(page_size)?;
        let Some(tx) = self.0.as_mut() else {
            return Ok(Vec::new());
        };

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
        .bind(limit)
        .fetch_all(&mut **tx)
        .await?)
    }

    pub async fn get_document_content(
        &mut self,
        document_id: &DocumentId,
        version: VaultUpdateId,
    ) -> Result<Option<Vec<u8>>> {
        let Some(tx) = self.0.as_mut() else {
            return Ok(None);
        };

        Ok(sqlx::query_scalar(
            "SELECT content FROM documents WHERE vault_update_id = ? AND document_id = ?",
        )
        .bind(version)
        .bind(document_id.hyphenated())
        .fetch_optional(&mut **tx)
        .await?)
    }

    pub async fn get_vault_snapshot_with_head(
        &mut self,
        head_event_id: VaultUpdateId,
        state_tag: String,
        history_reset: Option<bool>,
    ) -> Result<VaultSnapshot> {
        let Some(tx) = self.0.as_mut() else {
            return Ok(VaultSnapshot {
                head_event_id,
                state_tag,
                history_reset,
                documents: Vec::new(),
            });
        };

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
            history_reset,
            documents,
        })
    }

    #[cfg(test)]
    pub async fn get_vault_snapshot(&mut self) -> Result<VaultSnapshot> {
        let (head_event_id, state_tag) = self.get_vault_head().await?;
        self.get_vault_snapshot_with_head(head_event_id, state_tag, None)
            .await
    }
}
