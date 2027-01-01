use anyhow::Result;
use tokio::io::{AsyncRead, AsyncReadExt as _};

use super::{VaultHead, WriteTransaction, trash_cutoff};
use crate::{
    consts::CHUNK_SIZE,
    vault::{
        document::VaultDocument,
        ids::{DocumentId, UserId, VaultUpdateId},
    },
};

impl WriteTransaction {
    pub async fn cancel_upload(&mut self, request_id: uuid::Uuid) -> Result<()> {
        sqlx::query("INSERT INTO cancelled_uploads(request_id) VALUES (?) ON CONFLICT DO NOTHING")
            .bind(request_id.hyphenated())
            .execute(&mut *self.tx)
            .await?;

        Ok(())
    }

    pub async fn allocate_event(
        &mut self,
        document_id: DocumentId,
        request_id: uuid::Uuid,
        fingerprint: &[u8],
    ) -> Result<VaultHead> {
        let token = uuid::Uuid::new_v4().simple().to_string();

        let event_id = sqlx::query(
            "INSERT INTO events(document_id, request_id, request_fingerprint, event_token)
             VALUES (?, ?, ?, ?)",
        )
        .bind(document_id.hyphenated())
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
            "INSERT INTO documents(vault_update_id, updated_date, user_id, device_id, content_size, content_hash, chunk_version)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(version)
        .bind(document.updated_date)
        .bind(&document.user_id)
        .bind(&document.device_id)
        .bind(size)
        .bind(&document.content_hash)
        .bind(version)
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

    pub async fn delete_current_document(
        &mut self,
        document_id: &DocumentId,
        deleted_version: VaultUpdateId,
        user_id: &UserId,
        device_id: &str,
        retention_days: u16,
    ) -> Result<()> {
        // Keep version history and retry receipts even after trash expiry.
        sqlx::query("DELETE FROM deleted_documents WHERE deleted_date <= ?")
            .bind(trash_cutoff(retention_days))
            .execute(&mut *self.tx)
            .await?;

        if retention_days > 0 {
            sqlx::query(
                "INSERT INTO deleted_documents(deleted_version, content_version, path, deleted_date, user_id, device_id)
                 SELECT ?, content_version, path, ?, ?, ? FROM current_documents WHERE document_id = ?",
            )
            .bind(deleted_version)
            .bind(time::OffsetDateTime::now_utc().unix_timestamp())
            .bind(user_id)
            .bind(device_id)
            .bind(document_id.hyphenated())
            .execute(&mut *self.tx)
            .await?;
        }

        sqlx::query("DELETE FROM current_documents WHERE document_id = ?")
            .bind(document_id.hyphenated())
            .execute(&mut *self.tx)
            .await?;

        Ok(())
    }

    pub async fn restore_version(
        &mut self,
        deleted_version: VaultUpdateId,
        version: VaultUpdateId,
        updated_date: time::OffsetDateTime,
        user_id: &UserId,
        device_id: &str,
    ) -> Result<(usize, String)> {
        // Point directly at the original chunks, even on a second restore.
        let (size, hash): (i64, String) = sqlx::query_as(
            "INSERT INTO documents(vault_update_id, updated_date, user_id, device_id, content_size, content_hash, chunk_version)
             SELECT ?, ?, ?, ?, content_size, content_hash, chunk_version
             FROM deleted_documents JOIN documents ON vault_update_id = content_version
             WHERE deleted_version = ? RETURNING content_size, content_hash",
        )
        .bind(version)
        .bind(updated_date)
        .bind(user_id)
        .bind(device_id)
        .bind(deleted_version)
        .fetch_one(&mut *self.tx)
        .await?;

        sqlx::query("DELETE FROM deleted_documents WHERE deleted_version = ?")
            .bind(deleted_version)
            .execute(&mut *self.tx)
            .await?;

        Ok((usize::try_from(size)?, hash))
    }
}
