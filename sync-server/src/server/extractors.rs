use axum::{
    extract::{
        FromRequestParts, Path,
        rejection::{PathRejection, QueryRejection},
    },
    http::{HeaderMap, HeaderName, HeaderValue, request::Parts},
};
use serde::Deserialize;

use crate::{
    errors::{ErrorKind, SyncServerError},
    vault::ids::{DocumentId, VaultId, VaultUpdateId, deserialize_uuid},
};

#[derive(Debug)]
pub struct DuplicateHeader;

pub fn single_header<'a>(
    headers: &'a HeaderMap,
    name: &HeaderName,
) -> Result<Option<&'a HeaderValue>, DuplicateHeader> {
    let mut values = headers.get_all(name).iter();
    let first = values.next();

    if values.next().is_some() {
        return Err(DuplicateHeader);
    }

    Ok(first)
}

#[derive(Debug, Deserialize)]
struct RawVaultParam {
    vault_id: VaultId,
}

impl<S: Send + Sync> FromRequestParts<S> for VaultId {
    type Rejection = SyncServerError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let Path(raw) = Path::<RawVaultParam>::from_request_parts(parts, state).await?;

        Ok(raw.vault_id)
    }
}

#[derive(Debug, Deserialize, FromRequestParts)]
#[from_request(via(Path), rejection(SyncServerError))]
pub struct DocumentParam {
    #[serde(deserialize_with = "deserialize_uuid")]
    pub document_id: DocumentId,
}

#[derive(Debug, Deserialize, FromRequestParts)]
#[from_request(via(Path), rejection(SyncServerError))]
pub struct DocumentVersionParam {
    #[serde(deserialize_with = "deserialize_uuid")]
    pub document_id: DocumentId,
    pub vault_update_id: VaultUpdateId,
}

impl From<PathRejection> for SyncServerError {
    fn from(error: PathRejection) -> Self {
        ErrorKind::ClientError.error(error)
    }
}

impl From<QueryRejection> for SyncServerError {
    fn from(error: QueryRejection) -> Self {
        ErrorKind::ClientError.error(error)
    }
}
