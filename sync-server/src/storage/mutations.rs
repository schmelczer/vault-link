use anyhow::{Result, anyhow};

use super::{AllocatedEvent, WriteTransaction, format_state_tag};
use crate::{vault::document::VaultDocument, vault::ids::DocumentId};

// SQLite caps the whole encoded row. The fixed allowance covers UUID, timestamp,
// integer fields and record headers; the two variable-width metadata fields are charged separately.
pub fn document_byte_limit(configured: usize, user: &str, device: &str) -> anyhow::Result<usize> {
    let available = (1_000_000_000usize - 128)
        .checked_sub(user.len())
        .and_then(|size| size.checked_sub(device.len()))
        .ok_or_else(|| anyhow!("Document metadata exceeds SQLite's row limit"))?;
    Ok(configured.min(available))
}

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
        document: &VaultDocument,
        path_key: &str,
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
        .bind(document.document_id.hyphenated())
        .bind(&document.path)
        .bind(path_key)
        .bind(document.version)
        .bind(document.content_version)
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
