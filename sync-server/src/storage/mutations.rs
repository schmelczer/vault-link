use anyhow::Result;
use tokio::io::{AsyncRead, AsyncReadExt as _};

use super::{VaultHead, WriteTransaction};
use crate::{consts::CHUNK_SIZE, vault::document::VaultDocument, vault::ids::DocumentId};

impl WriteTransaction {
    pub async fn allocate_event(
        &mut self,
        request_id: uuid::Uuid,
        fingerprint: &[u8],
    ) -> Result<VaultHead> {
        let token = uuid::Uuid::new_v4().simple().to_string();

        let event_id = sqlx::query(
            "INSERT INTO events(request_id, request_fingerprint, event_token) VALUES (?, ?, ?)",
        )
        .bind(request_id.hyphenated())
        .bind(fingerprint)
        .bind(&token)
        .execute(&mut *self.tx)
        .await?
        .last_insert_rowid();

        Ok(VaultHead::new(event_id, &token))
    }

    pub async fn insert_document_version(
        &mut self,
        document: &VaultDocument,
        mut source: impl AsyncRead + Unpin,
    ) -> Result<()> {
        let version = document.content_version;
        let size = i64::try_from(document.content_size)?;

        sqlx::query(
            "INSERT INTO documents(vault_update_id, document_id, updated_date, user_id, device_id, content_size)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(version)
        .bind(document.document_id.hyphenated())
        .bind(document.updated_date)
        .bind(&document.user_id)
        .bind(&document.device_id)
        .bind(size)
        .execute(&mut *self.tx)
        .await?;

        let mut buffer = vec![0; CHUNK_SIZE];

        for (index, offset) in (0..document.content_size).step_by(CHUNK_SIZE).enumerate() {
            let len = (document.content_size - offset).min(CHUNK_SIZE);
            source.read_exact(&mut buffer[..len]).await?;

            sqlx::query(
                "INSERT INTO document_chunks(version, chunk_index, bytes) VALUES (?, ?, ?)",
            )
            .bind(version)
            .bind(i64::try_from(index)?)
            .bind(&buffer[..len])
            .execute(&mut *self.tx)
            .await?;
        }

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
        .execute(&mut *self.tx)
        .await?;

        Ok(())
    }

    pub async fn delete_current_document(&mut self, document_id: &DocumentId) -> Result<()> {
        sqlx::query("DELETE FROM current_documents WHERE document_id = ?")
            .bind(document_id.hyphenated())
            .execute(&mut *self.tx)
            .await?;

        Ok(())
    }
}
