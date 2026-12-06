use std::collections::BTreeMap;

use anyhow::Result;

use super::{
    Database, HistoryCheckpoint, Transaction,
    models::{DocumentId, StoredDocumentVersion, VaultUpdateId},
};
use crate::ids::UserId;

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

    pub async fn insert_file_manifest_delta(
        tx: &mut Transaction<'_>,
        file_manifest_id: VaultUpdateId,
        parent_file_manifest_id: VaultUpdateId,
        changes: &BTreeMap<DocumentId, Option<String>>,
        directory_changes: &BTreeMap<String, bool>,
        user_id: &UserId,
        device_id: &str,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO file_manifests(
                 file_manifest_id, parent_file_manifest_id, user_id, device_id, changes, directory_changes
             ) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(file_manifest_id)
        .bind(parent_file_manifest_id)
        .bind(user_id)
        .bind(device_id)
        .bind(serde_json::to_string(changes)?)
        .bind(serde_json::to_string(directory_changes)?)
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
        for (document_id, path) in changes {
            if let Some(path) = path {
                sqlx::query(
                    "INSERT INTO current_manifest_entries(document_id, path) VALUES (?, ?)",
                )
                .bind(document_id.hyphenated())
                .bind(path)
                .execute(&mut **tx)
                .await?;
            }
        }

        for (path, present) in directory_changes {
            if *present {
                sqlx::query("INSERT OR IGNORE INTO current_manifest_directories(path) VALUES (?)")
                    .bind(path)
                    .execute(&mut **tx)
                    .await?;
            } else {
                sqlx::query("DELETE FROM current_manifest_directories WHERE path = ?")
                    .bind(path)
                    .execute(&mut **tx)
                    .await?;
            }
        }

        Ok(())
    }
}
