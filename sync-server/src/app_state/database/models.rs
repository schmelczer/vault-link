use time::OffsetDateTime;

use crate::{
    protocol::http::DocumentVersionWithoutContent,
    vault::ids::{DeviceId, DocumentId, UserId, VaultUpdateId},
};

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct StoredDocumentVersion {
    pub vault_update_id: VaultUpdateId,
    #[sqlx(try_from = "uuid::fmt::Hyphenated")]
    pub document_id: DocumentId,
    pub updated_date: OffsetDateTime,
    pub user_id: UserId,
    pub device_id: DeviceId,
    pub content: Vec<u8>,
}

impl From<&StoredDocumentVersion> for DocumentVersionWithoutContent {
    fn from(v: &StoredDocumentVersion) -> Self {
        Self {
            vault_update_id: v.vault_update_id,
            document_id: v.document_id,
            updated_date: v.updated_date,
            user_id: v.user_id.clone(),
            device_id: v.device_id.clone(),
            content_size: v.content.len(),
        }
    }
}

impl From<StoredDocumentVersion> for DocumentVersionWithoutContent {
    fn from(v: StoredDocumentVersion) -> Self {
        Self::from(&v)
    }
}
