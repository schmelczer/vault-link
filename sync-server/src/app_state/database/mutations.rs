use std::collections::BTreeMap;

use anyhow::Result;

use super::{
    Database, HistoryCheckpoint, Transaction,
    models::{DocumentId, StoredDocumentVersion, VaultUpdateId},
};
use crate::{
    errors::SyncServerError,
    ids::UserId,
    server::portable_path::{manifest_sort_key, validate_neighbor},
};

impl Database {
    pub async fn allocate_event(
        tx: &mut Transaction<'_>,
        request_id: uuid::Uuid,
        fingerprint: &[u8],
    ) -> Result<HistoryCheckpoint> {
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

        Ok(HistoryCheckpoint::Event { event_id, token })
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

    async fn checked_manifest_key(
        tx: &mut Transaction<'_>,
        path: &str,
        is_file: bool,
    ) -> Result<String, SyncServerError> {
        let key = manifest_sort_key(path);
        let neighbors: Vec<(String, bool)> = sqlx::query_as(
            "SELECT path, 1 FROM (SELECT path FROM current_manifest_entries
                WHERE path_key < ?1 ORDER BY path_key DESC LIMIT 1)
             UNION ALL SELECT path, 1 FROM (SELECT path FROM current_manifest_entries
                WHERE path_key >= ?1 ORDER BY path_key LIMIT 1)
             UNION ALL SELECT path, 0 FROM (SELECT path FROM current_manifest_directories
                WHERE path_key < ?1 ORDER BY path_key DESC LIMIT 1)
             UNION ALL SELECT path, 0 FROM (SELECT path FROM current_manifest_directories
                WHERE path_key >= ?1 ORDER BY path_key LIMIT 1)",
        )
        .bind(&key)
        .fetch_all(&mut **tx)
        .await?;

        for (neighbor, neighbor_file) in neighbors {
            validate_neighbor(path, is_file, &neighbor, neighbor_file)
                .map_err(SyncServerError::ClientError)?;
        }

        Ok(key)
    }

    pub async fn insert_file_manifest_delta(
        tx: &mut Transaction<'_>,
        file_manifest_id: VaultUpdateId,
        parent_file_manifest_id: VaultUpdateId,
        changes: &BTreeMap<DocumentId, Option<String>>,
        directory_changes: &BTreeMap<String, bool>,
        user_id: &UserId,
        device_id: &str,
    ) -> Result<(), SyncServerError> {
        let changes_json = serde_json::to_string(changes).map_err(anyhow::Error::from)?;
        let directories_json =
            serde_json::to_string(directory_changes).map_err(anyhow::Error::from)?;

        sqlx::query(
            "INSERT INTO file_manifests(
                 file_manifest_id, parent_file_manifest_id, user_id, device_id, changes, directory_changes
             ) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(file_manifest_id)
        .bind(parent_file_manifest_id)
        .bind(user_id)
        .bind(device_id)
        .bind(changes_json)
        .bind(directories_json)
        .execute(&mut **tx)
        .await?;

        // Delete every touched document first so path swaps/cycles never hit
        // transient UNIQUE(path) violations before new paths are inserted.
        for document_id in changes.keys() {
            sqlx::query("DELETE FROM current_manifest_entries WHERE document_id = ?")
                .bind(document_id.hyphenated())
                .execute(&mut **tx)
                .await?;
        }
        for (path, present) in directory_changes {
            if !present {
                sqlx::query("DELETE FROM current_manifest_directories WHERE path = ?")
                    .bind(path)
                    .execute(&mut **tx)
                    .await?;
            }
        }

        for (document_id, path) in changes {
            if let Some(path) = path {
                let key = Self::checked_manifest_key(tx, path, true).await?;
                sqlx::query("INSERT INTO current_manifest_entries(document_id, path, path_key) VALUES (?, ?, ?)")
                    .bind(document_id.hyphenated()).bind(path).bind(key).execute(&mut **tx).await?;
            }
        }
        for (path, present) in directory_changes {
            if *present {
                let key = Self::checked_manifest_key(tx, path, false).await?;
                sqlx::query(
                    "INSERT INTO current_manifest_directories(path, path_key) VALUES (?, ?)",
                )
                .bind(path)
                .bind(key)
                .execute(&mut **tx)
                .await?;
            }
        }

        Ok(())
    }
}
