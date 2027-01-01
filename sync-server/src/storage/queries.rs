use anyhow::Result;

use super::{EMPTY_STATE_TAG, VaultHead, VaultRead, trash_cutoff};
use crate::{
    utils::portable_path::paths_conflict,
    vault::{
        document::{DeletedDocument, HistoryVersion, TrashPage, UploadStatus, VaultDocument},
        ids::{DocumentId, VaultUpdateId},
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

    pub async fn is_cancelled(&mut self, request_id: uuid::Uuid) -> Result<bool> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(false);
        };

        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM cancelled_uploads WHERE request_id = ?)",
        )
        .bind(request_id.hyphenated())
        .fetch_one(tx)
        .await?)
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

    pub async fn has_document_history(&mut self, id: &DocumentId) -> Result<bool> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(false);
        };

        Ok(
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM events WHERE document_id = ?)")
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

    pub async fn get_current_documents(&mut self) -> Result<Vec<VaultDocument>> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(Vec::new());
        };

        Ok(sqlx::query_as::<_, VaultDocument>(
            "SELECT * FROM live_document_metadata ORDER BY version",
        )
        .fetch_all(tx)
        .await?)
    }

    // Bound both lookups to the snapshot so a later create cannot be
    // mistaken for a document that was already deleted at that point.
    pub async fn get_upload_status(
        &mut self,
        id: &DocumentId,
        request_id: uuid::Uuid,
        through: VaultUpdateId,
    ) -> Result<UploadStatus> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(UploadStatus::default());
        };

        Ok(sqlx::query_as(
            "SELECT
                (SELECT event_id FROM events
                 WHERE request_id = ?1 AND document_id = ?2 AND event_id <= ?3) AS version,
                EXISTS(SELECT 1 FROM events
                       WHERE document_id = ?2 AND event_id <= ?3) AS has_history",
        )
        .bind(request_id.hyphenated())
        .bind(id.hyphenated())
        .bind(through)
        .fetch_one(tx)
        .await?)
    }

    pub async fn get_document_history(
        &mut self,
        id: &DocumentId,
        before: Option<VaultUpdateId>,
        page_size: usize,
    ) -> Result<Vec<HistoryVersion>> {
        let limit = i64::try_from(page_size)?;

        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(Vec::new());
        };

        let upper_bound = before.unwrap_or(i64::MAX);

        Ok(sqlx::query_as::<_, HistoryVersion>(
            "SELECT vault_update_id, document_id, updated_date, user_id, device_id,
                    content_size, content_hash, event_id || ':' || event_token AS state_tag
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

    pub async fn get_trash(
        &mut self,
        before: Option<VaultUpdateId>,
        page_size: usize,
        retention_days: u16,
    ) -> Result<TrashPage> {
        let mut page = TrashPage {
            documents: Vec::new(),
            total_count: 0,
            total_bytes: 0,
            next_before: None,
            retention_days,
        };

        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(page);
        };

        let cutoff = trash_cutoff(retention_days);
        (page.total_count, page.total_bytes) = sqlx::query_as(
            "SELECT COUNT(*), COALESCE(SUM(content_size), 0)
             FROM deleted_documents JOIN documents ON vault_update_id = content_version
             WHERE deleted_date > ?",
        )
        .bind(cutoff)
        .fetch_one(&mut *tx)
        .await?;

        page.documents = sqlx::query_as::<_, DeletedDocument>(
            "SELECT e.document_id, t.path, t.deleted_version,
                    e.event_id || ':' || e.event_token AS state_tag,
                    t.content_version, d.content_size, t.deleted_date, t.user_id, t.device_id
             FROM deleted_documents t
             JOIN events e ON e.event_id = t.deleted_version
             JOIN documents d ON d.vault_update_id = t.content_version
             WHERE t.deleted_date > ? AND t.deleted_version < ?
             ORDER BY t.deleted_version DESC LIMIT ?",
        )
        .bind(cutoff)
        .bind(before.unwrap_or(i64::MAX))
        .bind(i64::try_from(page_size)? + 1)
        .fetch_all(tx)
        .await?;

        if page.documents.len() > page_size {
            page.documents.pop();
            page.next_before = page.documents.last().map(|doc| doc.deleted_version);
        }

        Ok(page)
    }

    pub async fn can_restore(
        &mut self,
        deleted_version: VaultUpdateId,
        retention_days: u16,
    ) -> Result<bool> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(false);
        };

        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM deleted_documents
                           WHERE deleted_version = ? AND deleted_date > ?)",
        )
        .bind(deleted_version)
        .bind(trash_cutoff(retention_days))
        .fetch_one(tx)
        .await?)
    }

    // Validate the requested document and version before resolving shared chunks.
    pub async fn content_source(
        &mut self,
        document_id: &DocumentId,
        version: VaultUpdateId,
    ) -> Result<Option<(i64, VaultUpdateId)>> {
        let Some(tx) = self.0.as_deref_mut() else {
            return Ok(None);
        };

        Ok(sqlx::query_as(
            "SELECT content_size, chunk_version
             FROM documents JOIN events ON event_id = vault_update_id
             WHERE vault_update_id = ? AND document_id = ?",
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
        let Some((len, source)) = self.content_source(document_id, version).await? else {
            return Ok(None);
        };

        let mut out = Vec::new();

        for i in 0..usize::try_from(len)?.div_ceil(crate::consts::CHUNK_SIZE) {
            out.extend(self.content_chunk(source, i64::try_from(i)?).await?);
        }

        Ok(Some(out))
    }
}
