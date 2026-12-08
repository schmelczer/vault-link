use anyhow::{anyhow, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use reconcile_text::apply_diff;
use sha2::{Digest, Sha256};
use tokio::sync::OwnedSemaphorePermit;
use tracing::{debug, error};

use crate::{
    app_state::{
        AppState,
        database::{
            AllocatedEvent, Database, PathMutationError, Transaction, WriteTransaction,
            models::StoredDocumentVersion,
        },
    },
    errors::SyncServerError,
    ids::{DeviceId, DocumentId, UserId, VaultId, VaultUpdateId},
    portable_path::validate_path,
    protocol::documents::{DocumentUpdateResponse, PushContent, PutDocument, VaultDocument},
};

#[cfg(test)]
mod tests;

// SQLite caps the whole encoded row. The fixed allowance covers UUID, timestamp,
// integer fields and record headers; the two variable-width metadata fields are charged separately.
fn document_byte_limit(configured: usize, user: &str, device: &str) -> anyhow::Result<usize> {
    let available = (1_000_000_000usize - 128)
        .checked_sub(user.len())
        .and_then(|size| size.checked_sub(device.len()))
        .ok_or_else(|| anyhow!("Document metadata exceeds SQLite's row limit"))?;
    Ok(configured.min(available))
}

enum Precondition {
    Done(DocumentUpdateResponse),
    Ready {
        current: Option<VaultDocument>,
        path_key: Option<String>,
    },
}

/// Admission covers the request body, detached decoding, and the buffered write.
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

    async fn prepare_content(
        self,
        content: Option<PushContent>,
        parent_bytes: Option<Vec<u8>>,
        max_body_bytes: usize,
        mutation: &DocumentMutation,
    ) -> Result<PreparedUpload, SyncServerError> {
        let Some(content) = content else {
            return Ok(PreparedUpload {
                content: None,
                _admission: self,
            });
        };
        let limit = document_byte_limit(
            max_body_bytes,
            mutation.user_id.as_ref(),
            &mutation.device_id,
        )
        .map_err(SyncServerError::ClientError)?;
        // The blocking task owns admission even if the request is cancelled during decoding.
        tokio::task::spawn_blocking(move || {
            let bytes = decode_content(parent_bytes.as_deref(), content, limit)?;
            Ok(PreparedUpload {
                content: Some(bytes),
                _admission: self,
            })
        })
        .await?
        .map_err(SyncServerError::ClientError)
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

impl DocumentMutation {
    async fn commit(
        self,
        state: &AppState,
        vault: VaultId,
        prepared: PreparedUpload,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        // A competing write or an identical retry may have committed during decoding.
        let mut tx = state.database.create_write_transaction(&vault).await?;
        let (current, path_key) = match self
            .check_preconditions(&mut tx, prepared.content.is_some())
            .await?
        {
            Precondition::Done(reply) => {
                tx.rollback().await?;
                return Ok(reply);
            }
            Precondition::Ready { current, path_key } => (current, path_key),
        };
        let (event_id, response) = match self.write(&mut tx, current, path_key, prepared).await {
            Ok(result) => result,
            Err(error) => {
                let _ = tx.rollback().await;
                return Err(error);
            }
        };
        commit_and_notify(tx, state, vault, event_id).await?;
        Ok(response)
    }

    async fn check_preconditions(
        &self,
        tx: &mut Transaction<'_>,
        has_content: bool,
    ) -> Result<Precondition, SyncServerError> {
        if let Some(event) = find_replayed_request(tx, self.request_id, &self.fingerprint).await? {
            let Some(path) = self.path.as_deref() else {
                return Ok(Precondition::Done(DocumentUpdateResponse::Deleted {
                    document_id: self.document_id,
                    vault_update_id: event.event_id,
                    state_tag: event.state_tag,
                }));
            };
            if has_content {
                let meta = Database::get_document_metadata_by_version(tx, event.event_id)
                    .await?
                    .ok_or_else(|| {
                        SyncServerError::ServerError(anyhow!(
                            "Stored event does not match document content request"
                        ))
                    })?;
                return Ok(Precondition::Done(DocumentUpdateResponse::Accepted {
                    document: VaultDocument::from_version(path.to_owned(), event.event_id, meta),
                    state_tag: event.state_tag,
                }));
            }
            if let Some(current) = Database::get_current_document(tx, &self.document_id).await?
                && current.version == event.event_id
            {
                return Ok(Precondition::Done(DocumentUpdateResponse::Accepted {
                    document: current,
                    state_tag: event.state_tag,
                }));
            }
            let head_event_id = Database::get_latest_event_id(tx).await?;
            return Ok(Precondition::Done(DocumentUpdateResponse::Conflict {
                head_event_id,
            }));
        }

        let current = Database::get_current_document(tx, &self.document_id).await?;
        let cas_ok = match (&current, self.parent_id) {
            (Some(doc), Some(parent)) => doc.version == parent,
            (None, None) => !Database::has_document_history(tx, &self.document_id).await?,
            _ => false,
        };
        if !cas_ok {
            let head_event_id = Database::get_latest_event_id(tx).await?;
            return Ok(Precondition::Done(DocumentUpdateResponse::Conflict {
                head_event_id,
            }));
        }

        let path_key = if let Some(path) = self.path.as_deref() {
            match Database::check_path_available(tx, path, &self.document_id).await {
                Ok(key) => Some(key),
                Err(PathMutationError::Conflict) => {
                    let head_event_id = Database::get_latest_event_id(tx).await?;
                    return Ok(Precondition::Done(DocumentUpdateResponse::Conflict {
                        head_event_id,
                    }));
                }
                Err(PathMutationError::Database(error)) => {
                    return Err(SyncServerError::from(error));
                }
            }
        } else {
            None
        };

        Ok(Precondition::Ready { current, path_key })
    }

    async fn write(
        self,
        tx: &mut WriteTransaction,
        current: Option<VaultDocument>,
        path_key: Option<String>,
        prepared: PreparedUpload,
    ) -> Result<(VaultUpdateId, DocumentUpdateResponse), SyncServerError> {
        let event = tx
            .allocate_event(self.request_id, &self.fingerprint)
            .await?;
        let vault_update_id = event.event_id;
        let state_tag = event.state_tag;

        let response = match (self.path, prepared.content) {
            (None, None) => {
                tx.delete_current_document(&self.document_id).await?;
                DocumentUpdateResponse::Deleted {
                    document_id: self.document_id,
                    vault_update_id,
                    state_tag,
                }
            }
            (Some(path), Some(content)) => {
                let path_key = path_key.ok_or_else(|| {
                    SyncServerError::ServerError(anyhow!("Missing path key for document write"))
                })?;
                let version = StoredDocumentVersion {
                    vault_update_id,
                    document_id: self.document_id,
                    content,
                    updated_date: time::OffsetDateTime::now_utc(),
                    user_id: self.user_id,
                    device_id: self.device_id,
                };
                tx.insert_document_version(&version).await?;
                tx.upsert_current_document(
                    &self.document_id,
                    &path,
                    &path_key,
                    vault_update_id,
                    vault_update_id,
                )
                .await?;
                // Drop the decoded payload buffer before waiting on durable commit/fsync.
                let document = VaultDocument::from_version(path, vault_update_id, version.into());
                DocumentUpdateResponse::Accepted {
                    document,
                    state_tag,
                }
            }
            (Some(path), None) => {
                let path_key = path_key.ok_or_else(|| {
                    SyncServerError::ServerError(anyhow!("Missing path key for rename"))
                })?;
                let mut document = current.ok_or_else(|| {
                    SyncServerError::ServerError(anyhow!("Validated current document is missing"))
                })?;
                tx.upsert_current_document(
                    &self.document_id,
                    &path,
                    &path_key,
                    vault_update_id,
                    document.content_version,
                )
                .await?;
                document.path = path;
                document.version = vault_update_id;
                DocumentUpdateResponse::Accepted {
                    document,
                    state_tag,
                }
            }
            (None, Some(_)) => {
                return Err(SyncServerError::ServerError(anyhow!(
                    "Invalid validated state: delete with content"
                )));
            }
        };

        Ok((vault_update_id, response))
    }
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

fn decode_content(
    parent: Option<&[u8]>,
    content: PushContent,
    limit: usize,
) -> anyhow::Result<Vec<u8>> {
    match content {
        PushContent::Snapshot(encoded) => {
            // For standard padded base64, a valid input of this length decodes
            // to at most two bytes more than the limit. Check the exact result too.
            ensure!(
                encoded.len() <= base64::encoded_len(limit, true).unwrap_or(usize::MAX),
                "Snapshot exceeds decoded byte limit"
            );
            let decoded = STANDARD.decode(encoded)?;
            ensure!(
                decoded.len() <= limit,
                "Snapshot exceeds decoded byte limit"
            );
            Ok(decoded)
        }
        PushContent::Diff(diff) => {
            let text = str::from_utf8(parent.ok_or_else(|| anyhow!("Diff requires a parent"))?)?;
            Ok(apply_diff(text, &diff, limit)?.into_bytes())
        }
    }
}

async fn find_replayed_request(
    tx: &mut Transaction<'_>,
    request_id: uuid::Uuid,
    fingerprint: &[u8],
) -> Result<Option<AllocatedEvent>, SyncServerError> {
    let Some((event, stored_fingerprint)) =
        Database::find_event_by_request_id(tx, request_id).await?
    else {
        return Ok(None);
    };

    if stored_fingerprint != fingerprint {
        return Err(SyncServerError::ClientError(anyhow!(
            "Request ID was reused with a different payload"
        )));
    }

    Ok(Some(event))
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

/// Never advertise a write before its event and data are durably committed.
/// Run in a spawned task so an HTTP client disconnect mid-commit cannot drop
/// the post-commit wakeup notification.
async fn commit_and_notify(
    tx: WriteTransaction,
    state: &AppState,
    vault: VaultId,
    head_event_id: VaultUpdateId,
) -> Result<(), SyncServerError> {
    let vaults = state.vaults.clone();
    let task_guard = state.track_task();
    tokio::spawn(async move {
        let _task_guard = task_guard;
        if let Err(err) = tx.commit().await {
            error!("Failed to commit transaction for vault `{vault}`: {err}");
            return Err(err);
        }
        vaults.notify_about_vault_update(&vault, head_event_id);
        Ok(())
    })
    .await??;

    Ok(())
}
