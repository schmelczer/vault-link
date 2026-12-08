mod content;
mod mutation;

#[cfg(test)]
mod tests;

use anyhow::anyhow;
use sha2::{Digest, Sha256};
use tokio::sync::OwnedSemaphorePermit;
use tracing::debug;

use crate::{
    app_state::{AppState, database::Database},
    errors::SyncServerError,
    protocol::http::{DocumentUpdateResponse, PushContent, PutDocument, VaultDocument},
    vault::{
        ids::{DeviceId, DocumentId, UserId, VaultId, VaultUpdateId},
        portable_path::validate_path,
    },
};

/// Admission covers the request body, detached decoding, and the buffered write.
#[derive(Debug)]
pub struct DocumentUpload {
    _permit: OwnedSemaphorePermit,
}

struct PreparedUpload {
    content: Option<Vec<u8>>,
    _admission: DocumentUpload,
}

impl DocumentUpload {
    pub async fn admit(state: &AppState) -> Result<Self, SyncServerError> {
        Ok(Self {
            _permit: state
                .upload_slots
                .clone()
                .acquire_owned()
                .await
                .map_err(anyhow::Error::from)?,
        })
    }

    pub async fn apply(
        self,
        state: &AppState,
        vault: VaultId,
        document_id: DocumentId,
        user_id: UserId,
        device_id: DeviceId,
        push: PutDocument,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        debug!("Updating document `{document_id}` in vault `{vault}`");
        validate_put_document_shape(&push)?;

        let (push, fingerprint, admission) = tokio::task::spawn_blocking(move || {
            if let Some(path) = &push.path {
                validate_path(path).map_err(SyncServerError::ClientError)?;
            }

            let fingerprint = fingerprint_request(document_id, &push)?;

            Ok::<_, SyncServerError>((push, fingerprint, self))
        })
        .await??;

        let mutation = DocumentMutation {
            document_id,
            request_id: push.request_id,
            parent_id: push.parent_version_id,
            path: push.path,
            fingerprint,
            user_id,
            device_id,
        };
        let has_content = push.content.is_some();
        let parent_bytes = {
            let mut tx = state.database.create_readonly_transaction(&vault).await?;
            let current = match mutation.check_preconditions(&mut tx, has_content).await? {
                Precondition::Done(reply) => return Ok(reply),
                Precondition::Ready { current, .. } => current,
            };

            if matches!(push.content, Some(PushContent::Diff(_))) {
                let doc = current.ok_or_else(|| {
                    SyncServerError::ClientError(anyhow!("Diff requires a parent"))
                })?;
                Some(
                    Database::get_document_content(&mut tx, &document_id, doc.content_version)
                        .await?
                        .ok_or_else(|| {
                            SyncServerError::ServerError(anyhow!(
                                "Validated parent version is missing"
                            ))
                        })?,
                )
            } else {
                None
            }
        };

        let prepared = admission
            .prepare_content(
                push.content,
                parent_bytes,
                state.config.server.max_body_bytes(),
                &mutation,
            )
            .await?;
        mutation.commit(state, vault, prepared).await
    }
}

struct DocumentMutation {
    document_id: DocumentId,
    request_id: uuid::Uuid,
    parent_id: Option<VaultUpdateId>,
    path: Option<String>,
    fingerprint: [u8; 32],
    user_id: UserId,
    device_id: DeviceId,
}

enum Precondition {
    Done(DocumentUpdateResponse),
    Ready {
        current: Option<VaultDocument>,
        path_key: Option<String>,
    },
}

fn validate_put_document_shape(push: &PutDocument) -> Result<(), SyncServerError> {
    if push.parent_version_id.is_some_and(|id| id < 0) {
        return Err(SyncServerError::ClientError(anyhow!(
            "parentVersionId must be nonnegative"
        )));
    }
    match (push.parent_version_id, &push.path, &push.content) {
        (None, None, _) => Err(SyncServerError::ClientError(anyhow!(
            "Delete requires parentVersionId"
        ))),
        (_, None, Some(_)) => Err(SyncServerError::ClientError(anyhow!(
            "Cannot provide content when deleting a document"
        ))),
        (None, Some(_), None) => Err(SyncServerError::ClientError(anyhow!(
            "Creating a document requires content"
        ))),
        (None, Some(_), Some(PushContent::Diff(_))) => Err(SyncServerError::ClientError(anyhow!(
            "Diff requires a parent"
        ))),
        _ => Ok(()),
    }
}

/// Hash the canonical wire payload, including the operation and document ID.
fn fingerprint_request(
    document_id: DocumentId,
    push: &PutDocument,
) -> Result<[u8; 32], SyncServerError> {
    let mut digest = digest_io::IoWrapper(Sha256::new());
    serde_json::to_writer(&mut digest, &("document", document_id, push))
        .map_err(|error| SyncServerError::ServerError(error.into()))?;
    Ok(digest.0.finalize().into())
}
