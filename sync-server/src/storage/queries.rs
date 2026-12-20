use anyhow::Result;

use super::{EMPTY_STATE_TAG, VaultHead, VaultRead};
use crate::{
    vault::document::{DocumentVersionWithoutContent, VaultDocument, VaultSnapshot},
    vault::{
        ids::{DocumentId, VaultUpdateId},
        portable_path::paths_conflict,
    },
};

impl VaultRead<'_> {
    pub async fn path_available(
        &mut self,
        path: &str,
        key: &str,
        exclude_document_id: &DocumentId,
    ) -> Result<bool> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(true);
        };

        let exclude = exclude_document_id.hyphenated();

        let neighbors: Vec<String> = sqlx::query_scalar(
            "SELECT path FROM (SELECT path FROM current_documents
                WHERE path_key < ?1 AND document_id != ?2 ORDER BY path_key DESC LIMIT 1)
             UNION ALL SELECT path FROM (SELECT path FROM current_documents
                WHERE path_key >= ?1 AND document_id != ?2 ORDER BY path_key LIMIT 1)",
        )
        .bind(key)
        .bind(exclude)
        .fetch_all(tx)
        .await?;

        Ok(!neighbors
            .iter()
            .any(|neighbor| paths_conflict(path, neighbor)))
    }

    pub async fn find_event_by_request_id(
        &mut self,
        request_id: uuid::Uuid,
    ) -> Result<Option<(VaultHead, Vec<u8>)>> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(None);
        };

        let row: Option<(VaultUpdateId, String, Vec<u8>)> = sqlx::query_as(
            "SELECT event_id, event_token, request_fingerprint FROM events WHERE request_id = ?",
        )
        .bind(request_id.hyphenated())
        .fetch_optional(tx)
        .await?;

        Ok(row
            .map(|(event_id, token, fingerprint)| (VaultHead::new(event_id, &token), fingerprint)))
    }

    pub async fn get_vault_head(&mut self) -> Result<VaultHead> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(VaultHead::empty());
        };

        let row: Option<(VaultUpdateId, String)> = sqlx::query_as(
            "SELECT event_id, event_token FROM events ORDER BY event_id DESC LIMIT 1",
        )
        .fetch_optional(tx)
        .await?;

        Ok(match row {
            Some((event_id, token)) => VaultHead::new(event_id, &token),
            None => VaultHead::empty(),
        })
    }

    /// Resolve the checkpoint on this branch, provided it covers the required event.
    pub async fn resolve_state_tag(
        &mut self,
        tag: &str,
        min_event_id: VaultUpdateId,
    ) -> Result<Option<VaultUpdateId>> {
        if tag == EMPTY_STATE_TAG {
            return Ok((min_event_id == 0).then_some(0));
        }

        let Some((id, token)) = tag.split_once(':') else {
            return Ok(None);
        };

        let Some(id) = id
            .parse::<VaultUpdateId>()
            .ok()
            .filter(|&id| id > 0 && id >= min_event_id)
        else {
            return Ok(None);
        };

        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(None);
        };

        Ok(
            sqlx::query_scalar(
                "SELECT event_id FROM events WHERE event_id = ? AND event_token = ?",
            )
            .bind(id)
            .bind(token)
            .fetch_optional(tx)
            .await?,
        )
    }

    pub async fn get_latest_event_id(&mut self) -> Result<VaultUpdateId> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(0);
        };

        Ok(
            sqlx::query_scalar("SELECT COALESCE(MAX(event_id), 0) FROM events")
                .fetch_one(tx)
                .await?,
        )
    }

    // A content event creates both versions. Its original path comes from
    // the fingerprint-verified request, independent of later moves or deletes.
    pub async fn replay_content_write(
        &mut self,
        version: VaultUpdateId,
        path: &str,
    ) -> Result<Option<VaultDocument>> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(None);
        };

        Ok(sqlx::query_as::<_, VaultDocument>(
            "SELECT document_id, ? AS path, vault_update_id AS version,
                    vault_update_id AS content_version, updated_date, user_id, device_id,
                    content_size
             FROM documents WHERE vault_update_id = ?",
        )
        .bind(path)
        .bind(version)
        .fetch_optional(tx)
        .await?)
    }

    pub async fn has_document_history(&mut self, id: &DocumentId) -> Result<bool> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(false);
        };

        Ok(
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM documents WHERE document_id = ?)")
                .bind(id.hyphenated())
                .fetch_one(tx)
                .await?,
        )
    }

    pub async fn get_current_document(&mut self, id: &DocumentId) -> Result<Option<VaultDocument>> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(None);
        };

        Ok(sqlx::query_as::<_, VaultDocument>(
            "SELECT * FROM live_document_metadata WHERE document_id = ?",
        )
        .bind(id.hyphenated())
        .fetch_optional(tx)
        .await?)
    }

    pub async fn first_content_after(
        &mut self,
        id: &DocumentId,
        after: VaultUpdateId,
        through: VaultUpdateId,
    ) -> Result<Option<VaultUpdateId>> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(None);
        };

        Ok(sqlx::query_scalar(
            "SELECT MIN(vault_update_id) FROM documents
             WHERE document_id = ? AND vault_update_id > ? AND vault_update_id <= ?",
        )
        .bind(id.hyphenated())
        .bind(after)
        .bind(through)
        .fetch_one(tx)
        .await?)
    }

    pub async fn get_document_history(
        &mut self,
        id: &DocumentId,
        before: Option<VaultUpdateId>,
        page_size: usize,
    ) -> Result<Vec<DocumentVersionWithoutContent>> {
        let limit = i64::try_from(page_size)?;

        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(Vec::new());
        };

        let upper_bound = before.unwrap_or(i64::MAX);

        Ok(sqlx::query_as::<_, DocumentVersionWithoutContent>(
            "SELECT vault_update_id, document_id, updated_date, user_id, device_id,
                    content_size, event_id || ':' || event_token AS state_tag
             FROM documents JOIN events ON event_id = vault_update_id
             WHERE document_id = ? AND vault_update_id < ?
             ORDER BY vault_update_id DESC
             LIMIT ?",
        )
        .bind(id.hyphenated())
        .bind(upper_bound)
        .bind(limit)
        .fetch_all(tx)
        .await?)
    }

    pub async fn content_size(
        &mut self,
        document_id: &DocumentId,
        version: VaultUpdateId,
    ) -> Result<Option<i64>> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(None);
        };

        Ok(sqlx::query_scalar(
            "SELECT content_size
             FROM documents WHERE vault_update_id = ? AND document_id = ?",
        )
        .bind(version)
        .bind(document_id.hyphenated())
        .fetch_optional(tx)
        .await?)
    }

    pub async fn content_chunk(&mut self, version: VaultUpdateId, index: i64) -> Result<Vec<u8>> {
        let tx = self
            .0
            .as_deref_mut()
            .ok_or_else(|| anyhow::anyhow!("Missing vault"))?;

        Ok(sqlx::query_scalar(
            "SELECT bytes FROM document_chunks WHERE version = ? AND chunk_index = ?",
        )
        .bind(version)
        .bind(index)
        .fetch_one(tx)
        .await?)
    }

    #[cfg(test)]
    pub async fn get_document_content(
        &mut self,
        document_id: &DocumentId,
        version: VaultUpdateId,
    ) -> Result<Option<Vec<u8>>> {
        let Some(len) = self.content_size(document_id, version).await? else {
            return Ok(None);
        };

        let mut out = Vec::new();

        for i in 0..usize::try_from(len)?.div_ceil(crate::consts::CHUNK_SIZE) {
            out.extend(self.content_chunk(version, i64::try_from(i)?).await?);
        }

        Ok(Some(out))
    }

    pub async fn get_vault_snapshot_with_head(
        &mut self,
        head: VaultHead,
        history_reset: Option<bool>,
    ) -> Result<VaultSnapshot> {
        let documents = if let Some(tx) = self.0.as_deref_mut() {
            sqlx::query_as::<_, VaultDocument>(
                "SELECT * FROM live_document_metadata ORDER BY version",
            )
            .fetch_all(tx)
            .await?
        } else {
            Vec::new()
        };

        Ok(VaultSnapshot {
            head_event_id: head.event_id,
            state_tag: head.state_tag,
            history_reset,
            documents,
        })
    }

    #[cfg(test)]
    pub async fn get_vault_snapshot(&mut self) -> Result<VaultSnapshot> {
        let head = self.get_vault_head().await?;
        self.get_vault_snapshot_with_head(head, None).await
    }
}
