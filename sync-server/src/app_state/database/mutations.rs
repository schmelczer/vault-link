use anyhow::Result;

use super::{AllocatedEvent, WriteTransaction, format_state_tag};
use crate::{
    protocol::http::VaultDocument,
    vault::ids::{DocumentId, VaultUpdateId},
};

impl WriteTransaction {
    pub async fn allocate_event(
        &mut self,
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
        .execute(&mut **self.raw_tx())
        .await?
        .last_insert_rowid();

        Ok(AllocatedEvent {
            event_id,
            state_tag: format_state_tag(event_id, &token),
        })
    }

    pub async fn insert_document_version(
        &mut self,
        document: &VaultDocument,
        content: &[u8],
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO documents(vault_update_id, document_id, updated_date, user_id, device_id, content)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(document.content_version)
        .bind(document.document_id.hyphenated())
        .bind(document.updated_date)
        .bind(&document.user_id)
        .bind(&document.device_id)
        .bind(content)
        .execute(&mut **self.raw_tx())
        .await?;

        Ok(())
    }

    pub async fn upsert_current_document(
        &mut self,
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
        .execute(&mut **self.raw_tx())
        .await?;

        Ok(())
    }

    pub async fn delete_current_document(&mut self, document_id: &DocumentId) -> Result<()> {
        sqlx::query("DELETE FROM current_documents WHERE document_id = ?")
            .bind(document_id.hyphenated())
            .execute(&mut **self.raw_tx())
            .await?;

        Ok(())
    }
}
