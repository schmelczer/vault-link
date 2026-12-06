use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Result, bail};
use futures_util::TryStreamExt;
use sqlx::{FromRow, Row, sqlite::SqliteRow};

use super::{
    Database, HistoryCheckpoint, Transaction,
    models::{
        DocumentId, DocumentVersionWithoutContent, EventBatch, EventRecord, FileManifest,
        FileManifestDelta, FileManifestEntries, VaultEvent, VaultSnapshot, VaultUpdateId,
    },
};
use crate::{consts::MAX_EVENTS_PAGE_BYTES, ids::UserId, util::json_size};

#[derive(Debug)]
pub enum EventsPage {
    Ready(EventBatch),
    CursorAhead { head: VaultUpdateId },
}

impl Database {
    pub async fn get_missing_document(
        tx: &mut Transaction<'_>,
        ids: &[DocumentId],
    ) -> Result<Option<String>> {
        if ids.is_empty() {
            return Ok(None);
        }
        Ok(sqlx::query_scalar(
            "SELECT value FROM json_each(?) AS requested
             WHERE NOT EXISTS (SELECT 1 FROM documents WHERE document_id = requested.value)
             LIMIT 1",
        )
        .bind(serde_json::to_string(ids)?)
        .fetch_optional(&mut **tx)
        .await?)
    }

    pub async fn find_event_by_request_id(
        tx: &mut Transaction<'_>,
        request_id: uuid::Uuid,
    ) -> Result<Option<(HistoryCheckpoint, Vec<u8>)>> {
        let row: Option<(VaultUpdateId, String, Vec<u8>)> = sqlx::query_as(
            "SELECT event_id, event_token, request_fingerprint FROM events WHERE request_id = ?",
        )
        .bind(request_id.hyphenated())
        .fetch_optional(&mut **tx)
        .await?;
        Ok(row.map(|(event_id, token, fingerprint)| {
            (HistoryCheckpoint::Event { event_id, token }, fingerprint)
        }))
    }

    pub async fn has_file_manifest(
        tx: &mut Transaction<'_>,
        file_manifest_id: VaultUpdateId,
    ) -> Result<bool> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM file_manifests WHERE file_manifest_id = ?)",
        )
        .bind(file_manifest_id)
        .fetch_one(&mut **tx)
        .await?)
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

    pub async fn get_latest_document_metadata(
        tx: &mut Transaction<'_>,
        id: &DocumentId,
    ) -> Result<Option<DocumentVersionWithoutContent>> {
        Ok(sqlx::query_as::<_, DocumentVersionWithoutContent>(
            "SELECT vault_update_id, document_id, updated_date, user_id, device_id,
                    length(content) AS content_size
             FROM documents WHERE document_id = ?
             ORDER BY vault_update_id DESC LIMIT 1",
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

    pub async fn get_latest_file_manifest_id(tx: &mut Transaction<'_>) -> Result<VaultUpdateId> {
        Ok(
            sqlx::query_scalar("SELECT COALESCE(MAX(file_manifest_id), 0) FROM file_manifests")
                .fetch_one(&mut **tx)
                .await?,
        )
    }

    pub async fn get_touched_manifest_paths(
        tx: &mut Transaction<'_>,
        changes: &BTreeMap<DocumentId, Option<String>>,
        directory_changes: &BTreeMap<String, bool>,
    ) -> Result<(FileManifestEntries, BTreeSet<String>)> {
        let entries = sqlx::query_as::<_, (uuid::fmt::Hyphenated, String)>(
            "SELECT document_id, path FROM current_manifest_entries
             WHERE document_id IN (SELECT value FROM json_each(?))",
        )
        .bind(serde_json::to_string(&changes.keys().collect::<Vec<_>>())?)
        .fetch_all(&mut **tx)
        .await?
        .into_iter()
        .map(|(id, path)| (id.into_uuid(), path))
        .collect();
        let directories = sqlx::query_scalar(
            "SELECT path FROM current_manifest_directories
             WHERE path IN (SELECT value FROM json_each(?))",
        )
        .bind(serde_json::to_string(
            &directory_changes.keys().collect::<Vec<_>>(),
        )?)
        .fetch_all(&mut **tx)
        .await?
        .into_iter()
        .collect();
        Ok((entries, directories))
    }

    pub async fn get_current_file_manifest(tx: &mut Transaction<'_>) -> Result<FileManifest> {
        let Some((file_manifest_id, user_id, device_id)) = sqlx::query_as::<_, (VaultUpdateId, UserId, String)>(
            "SELECT file_manifest_id, user_id, device_id FROM file_manifests ORDER BY file_manifest_id DESC LIMIT 1",
        )
        .fetch_optional(&mut **tx)
        .await?
        else {
            return Ok(FileManifest::default());
        };
        let entries = sqlx::query_as::<_, (uuid::fmt::Hyphenated, String)>(
            "SELECT document_id, path FROM current_manifest_entries",
        )
        .fetch_all(&mut **tx)
        .await?
        .into_iter()
        .map(|(document_id, path)| (document_id.into_uuid(), path))
        .collect();
        let directories =
            sqlx::query_scalar::<_, String>("SELECT path FROM current_manifest_directories")
                .fetch_all(&mut **tx)
                .await?
                .into_iter()
                .collect();

        Ok(FileManifest {
            file_manifest_id,
            entries,
            directories,
            user_id: Some(user_id),
            device_id: Some(device_id),
        })
    }

    pub async fn get_latest_event_id(tx: &mut Transaction<'_>) -> Result<VaultUpdateId> {
        Ok(
            sqlx::query_scalar("SELECT COALESCE(MAX(event_id), 0) FROM events")
                .fetch_one(&mut **tx)
                .await?,
        )
    }

    pub async fn get_vault_snapshot(tx: &mut Transaction<'_>) -> Result<VaultSnapshot> {
        let head_event_id = Self::get_latest_event_id(tx).await?;
        let file_manifest = Self::get_current_file_manifest(tx).await?;

        let documents = if file_manifest.entries.is_empty() {
            Vec::new()
        } else {
            sqlx::query_as::<_, DocumentVersionWithoutContent>(
                "SELECT d.vault_update_id, d.document_id, d.updated_date, d.user_id, d.device_id,
                        length(d.content) AS content_size
                 FROM current_manifest_entries m
                 JOIN documents d ON d.vault_update_id = (
                     SELECT MAX(vault_update_id) FROM documents WHERE document_id = m.document_id
                 )
                 ORDER BY d.vault_update_id",
            )
            .fetch_all(&mut **tx)
            .await?
        };

        Ok(VaultSnapshot {
            head_event_id,
            file_manifest,
            documents,
        })
    }

    pub async fn get_events_after(
        tx: &mut Transaction<'_>,
        after: VaultUpdateId,
        page_size: usize,
    ) -> Result<EventsPage> {
        let head_event_id = Self::get_latest_event_id(tx).await?;

        if after > head_event_id {
            return Ok(EventsPage::CursorAhead {
                head: head_event_id,
            });
        }

        let mut rows = sqlx::query(
            "SELECT e.event_id, e.request_id,
                    d.vault_update_id, d.document_id, d.updated_date, d.user_id, d.device_id,
                    length(d.content) AS content_size,
                    m.file_manifest_id, m.parent_file_manifest_id, m.user_id AS manifest_user_id,
                    m.device_id AS manifest_device_id, m.changes, m.directory_changes
             FROM events e
             LEFT JOIN documents d ON d.vault_update_id = e.event_id
             LEFT JOIN file_manifests m ON m.file_manifest_id = e.event_id
             WHERE e.event_id > ?
             ORDER BY e.event_id
             LIMIT ?",
        )
        .bind(after)
        .bind(i64::try_from(page_size)?)
        .fetch(&mut **tx);

        let mut events = Vec::new();
        let mut bytes = 0;
        let mut end_event_id = after;
        while let Some(row) = rows.try_next().await? {
            let event = decode_event_record(&row)?;
            let event_bytes = json_size(&event)?;
            // One manifest is atomic and may exceed this budget. Always allow
            // one event so even such a page advances; never accumulate history.
            if !events.is_empty() && bytes + event_bytes > MAX_EVENTS_PAGE_BYTES {
                break;
            }
            bytes += event_bytes;
            end_event_id = event.event_id;
            events.push(event);
            if bytes >= MAX_EVENTS_PAGE_BYTES {
                break;
            }
        }

        Ok(EventsPage::Ready(EventBatch {
            head_event_id,
            end_event_id,
            events,
        }))
    }
}

fn decode_event_record(row: &SqliteRow) -> Result<EventRecord> {
    let event_id = row.try_get("event_id")?;
    let document_version: Option<VaultUpdateId> = row.try_get("vault_update_id")?;
    let event = if document_version.is_some() {
        VaultEvent::Content {
            document: DocumentVersionWithoutContent::from_row(row)?,
        }
    } else if let Some(file_manifest_id) = row.try_get("file_manifest_id")? {
        VaultEvent::FileManifest {
            file_manifest: FileManifestDelta {
                file_manifest_id,
                parent_file_manifest_id: row.try_get("parent_file_manifest_id")?,
                changes: serde_json::from_str(row.try_get("changes")?)?,
                directory_changes: serde_json::from_str(row.try_get("directory_changes")?)?,
                user_id: row.try_get("manifest_user_id")?,
                device_id: row.try_get("manifest_device_id")?,
            },
        }
    } else {
        bail!("Event {event_id} has no content or file manifest");
    };

    Ok(EventRecord {
        event_id,
        request_id: row
            .try_get::<uuid::fmt::Hyphenated, _>("request_id")?
            .into_uuid(),
        event,
    })
}
