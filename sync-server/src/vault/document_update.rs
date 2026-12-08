mod content;
mod mutation;

#[cfg(test)]
mod tests;

use anyhow::anyhow;
use reconcile_text::NumberOrText;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::sync::OwnedSemaphorePermit;
use tracing::debug;

use crate::{
    app_state::AppState,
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

pub(super) type ParsedOperation = DocumentOperation<String, PushContent>;
pub(super) type PreparedOperation = DocumentOperation<Vec<u8>, Vec<u8>>;

pub(super) enum DocumentOperation<CreateContent, EditContent> {
    Create {
        path: String,
        content: CreateContent,
    },
    Edit {
        parent_id: VaultUpdateId,
        path: String,
        content: EditContent,
    },
    Rename {
        parent_id: VaultUpdateId,
        path: String,
    },
    Delete {
        parent_id: VaultUpdateId,
    },
}

impl ParsedOperation {
    fn parse(push: PutDocument) -> Result<(uuid::Uuid, Self), SyncServerError> {
        if push.parent_version_id.is_some_and(|id| id < 0) {
            return Err(SyncServerError::ClientError(anyhow!(
                "parentVersionId must be nonnegative"
            )));
        }

        let operation = match (push.parent_version_id, push.path, push.content) {
            (None, None, _) => {
                return Err(SyncServerError::ClientError(anyhow!(
                    "Delete requires parentVersionId"
                )));
            }
            (_, None, Some(_)) => {
                return Err(SyncServerError::ClientError(anyhow!(
                    "Cannot provide content when deleting a document"
                )));
            }
            (None, Some(_), None) => {
                return Err(SyncServerError::ClientError(anyhow!(
                    "Creating a document requires content"
                )));
            }
            (None, Some(_), Some(PushContent::Diff(_))) => {
                return Err(SyncServerError::ClientError(anyhow!(
                    "Diff requires a parent"
                )));
            }
            (None, Some(path), Some(PushContent::Snapshot(content))) => {
                validate_path(&path).map_err(SyncServerError::ClientError)?;
                Self::Create { path, content }
            }
            (Some(parent_id), Some(path), Some(content)) => {
                validate_path(&path).map_err(SyncServerError::ClientError)?;
                Self::Edit {
                    parent_id,
                    path,
                    content,
                }
            }
            (Some(parent_id), Some(path), None) => {
                validate_path(&path).map_err(SyncServerError::ClientError)?;
                Self::Rename { parent_id, path }
            }
            (Some(parent_id), None, None) => Self::Delete { parent_id },
        };

        Ok((push.request_id, operation))
    }
}

pub(super) enum PendingOperation {
    Create {
        path: String,
        snapshot: String,
    },
    EditSnapshot {
        parent_id: VaultUpdateId,
        path: String,
        snapshot: String,
    },
    EditDiff {
        parent_id: VaultUpdateId,
        path: String,
        diff: Vec<NumberOrText>,
        parent_bytes: Vec<u8>,
    },
    Rename {
        parent_id: VaultUpdateId,
        path: String,
    },
    Delete {
        parent_id: VaultUpdateId,
    },
}

pub(super) struct PreparedUpload {
    operation: PreparedOperation,
    admission: DocumentUpload,
}

pub(super) struct DocumentMutation {
    document_id: DocumentId,
    request_id: uuid::Uuid,
    fingerprint: [u8; 32],
    user_id: UserId,
    device_id: DeviceId,
}

pub(super) enum Precondition<CreateContent, EditContent> {
    Done(DocumentUpdateResponse),
    Ready(CheckedOperation<CreateContent, EditContent>),
}

pub(super) enum CheckedOperation<CreateContent, EditContent> {
    Create {
        path: String,
        path_key: String,
        content: CreateContent,
    },
    Edit {
        parent_id: VaultUpdateId,
        current: VaultDocument,
        path: String,
        path_key: String,
        content: EditContent,
    },
    Rename {
        current: VaultDocument,
        path: String,
        path_key: String,
    },
    Delete {
        parent_id: VaultUpdateId,
    },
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
        let (request_id, operation) = ParsedOperation::parse(push)?;

        let (operation, fingerprint, admission) = tokio::task::spawn_blocking(move || {
            let fingerprint = fingerprint_operation(document_id, request_id, &operation)?;
            Ok::<_, SyncServerError>((operation, fingerprint, self))
        })
        .await??;

        let mutation = DocumentMutation {
            document_id,
            request_id,
            fingerprint,
            user_id,
            device_id,
        };

        let pending = {
            let mut tx = state.database.create_readonly_transaction(&vault).await?;
            match mutation.check_preconditions(&mut tx, operation).await? {
                Precondition::Done(reply) => return Ok(reply),
                Precondition::Ready(CheckedOperation::Create { path, content, .. }) => {
                    PendingOperation::Create {
                        path,
                        snapshot: content,
                    }
                }
                Precondition::Ready(CheckedOperation::Edit {
                    parent_id,
                    path,
                    content: PushContent::Snapshot(snapshot),
                    ..
                }) => PendingOperation::EditSnapshot {
                    parent_id,
                    path,
                    snapshot,
                },
                Precondition::Ready(CheckedOperation::Edit {
                    parent_id,
                    current,
                    path,
                    content: PushContent::Diff(diff),
                    ..
                }) => {
                    let parent_bytes = tx
                        .get_document_content(&document_id, current.content_version)
                        .await?
                        .ok_or_else(|| {
                            SyncServerError::ServerError(anyhow!(
                                "Validated parent version is missing"
                            ))
                        })?;
                    PendingOperation::EditDiff {
                        parent_id,
                        path,
                        diff,
                        parent_bytes,
                    }
                }
                Precondition::Ready(CheckedOperation::Rename { current, path, .. }) => {
                    PendingOperation::Rename {
                        parent_id: current.version,
                        path,
                    }
                }
                Precondition::Ready(CheckedOperation::Delete { parent_id }) => {
                    PendingOperation::Delete { parent_id }
                }
            }
        };

        let prepared = admission
            .prepare_operation(pending, state.config.server.max_body_bytes(), &mutation)
            .await?;
        mutation.commit(state, vault, prepared).await
    }
}

/// Hash the canonical wire payload, including the operation and document ID.
/// Serializes identically to `("document", document_id, &PutDocument)` so
/// stored fingerprints remain compatible across retries and restarts.
fn fingerprint_operation(
    document_id: DocumentId,
    request_id: uuid::Uuid,
    operation: &ParsedOperation,
) -> Result<[u8; 32], SyncServerError> {
    #[derive(Serialize)]
    #[serde(tag = "type", content = "value")]
    enum BorrowedPushContent<'a> {
        Snapshot(&'a str),
        Diff(&'a [NumberOrText]),
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct CanonicalPutDocument<'a> {
        request_id: uuid::Uuid,
        parent_version_id: Option<VaultUpdateId>,
        path: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        content: Option<BorrowedPushContent<'a>>,
    }

    let payload = match operation {
        DocumentOperation::Create { path, content } => CanonicalPutDocument {
            request_id,
            parent_version_id: None,
            path: Some(path.as_str()),
            content: Some(BorrowedPushContent::Snapshot(content.as_str())),
        },
        DocumentOperation::Edit {
            parent_id,
            path,
            content,
        } => CanonicalPutDocument {
            request_id,
            parent_version_id: Some(*parent_id),
            path: Some(path.as_str()),
            content: Some(match content {
                PushContent::Snapshot(encoded) => BorrowedPushContent::Snapshot(encoded.as_str()),
                PushContent::Diff(diff) => BorrowedPushContent::Diff(diff.as_slice()),
            }),
        },
        DocumentOperation::Rename { parent_id, path } => CanonicalPutDocument {
            request_id,
            parent_version_id: Some(*parent_id),
            path: Some(path.as_str()),
            content: None,
        },
        DocumentOperation::Delete { parent_id } => CanonicalPutDocument {
            request_id,
            parent_version_id: Some(*parent_id),
            path: None,
            content: None,
        },
    };

    let mut digest = digest_io::IoWrapper(Sha256::new());
    serde_json::to_writer(&mut digest, &("document", document_id, payload))
        .map_err(|error| SyncServerError::ServerError(error.into()))?;
    Ok(digest.0.finalize().into())
}
