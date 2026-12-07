use std::sync::Arc;

use anyhow::{anyhow, ensure};
use axum::{Extension, Json, extract::State};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use reconcile_text::apply_diff;
use tracing::debug;

use super::{
    documents::DocumentParam,
    utils::{UploadSlot, commit_and_notify, find_replayed_request, fingerprint_request},
};
use crate::{
    app_state::{
        AppState,
        database::{
            Database, PathMutationError, Transaction,
            models::{DocumentId, StoredDocumentVersion, VaultDocument, VaultUpdateId},
        },
    },
    errors::SyncServerError,
    ids::CanonicalUuid,
    server::{
        auth::{DeviceIdHeader, VaultContext},
        portable_path::validate_path,
        requests::{PushContent, PutDocument, ValidatedJson, ValidatedPath},
        responses::DocumentUpdateResponse,
    },
};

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

#[axum::debug_handler]
pub async fn put_document(
    Extension(ctx): Extension<VaultContext>,
    ValidatedPath(DocumentParam {
        document_id: CanonicalUuid(document_id),
    }): ValidatedPath<DocumentParam>,
    device: DeviceIdHeader,
    State(state): State<Arc<AppState>>,
    UploadSlot(slot): UploadSlot,
    ValidatedJson(push): ValidatedJson<PutDocument>,
) -> Result<Json<DocumentUpdateResponse>, SyncServerError> {
    debug!(
        "Updating document `{document_id}` in vault `{}`",
        ctx.vault_id
    );

    validate_put_document_shape(&push)?;

    let (push, fingerprint, slot) = tokio::task::spawn_blocking(move || {
        if let Some(path) = &push.path {
            validate_path(path).map_err(SyncServerError::ClientError)?;
        }
        let fingerprint = fingerprint_request(&("document", document_id, &push))?;
        Ok::<_, SyncServerError>((push, fingerprint, slot))
    })
    .await??;

    let request_id = push.request_id;
    let parent_id = push.parent_version_id;
    let path = push.path;
    let has_content = push.content.is_some();

    let parent_bytes = {
        let mut tx = state
            .database
            .create_readonly_transaction(&ctx.vault_id)
            .await?;
        let current = match check_document_preconditions(
            &mut tx,
            document_id,
            request_id,
            parent_id,
            path.as_deref(),
            has_content,
            &fingerprint,
        )
        .await?
        {
            Precondition::Done(reply) => return Ok(Json(reply)),
            Precondition::Ready { current, .. } => current,
        };

        if matches!(push.content, Some(PushContent::Diff(_))) {
            let doc = current
                .ok_or_else(|| SyncServerError::ClientError(anyhow!("Diff requires a parent")))?;
            Some(
                Database::get_document_content(&mut tx, &document_id, doc.content_version)
                    .await?
                    .ok_or_else(|| {
                        SyncServerError::ServerError(anyhow!("Validated parent version is missing"))
                    })?,
            )
        } else {
            None
        }
    };

    let decoded_content = if let Some(content) = push.content {
        let limit = document_byte_limit(
            state.config.server.max_body_bytes(),
            ctx.user_id.as_ref(),
            &device.0,
        )
        .map_err(SyncServerError::ClientError)?;
        // A detached blocking task keeps its slot even if the HTTP request is cancelled.
        let (bytes, _slot) = tokio::task::spawn_blocking(move || {
            decode_content(parent_bytes.as_deref(), content, limit).map(|bytes| (bytes, slot))
        })
        .await?
        .map_err(SyncServerError::ClientError)?;
        Some(bytes)
    } else {
        drop(slot);
        None
    };

    // A competing write or an identical retry may have committed during decoding.
    let mut tx = state
        .database
        .create_write_transaction(&ctx.vault_id)
        .await?;
    let mutation = DocumentMutation {
        document_id,
        request_id,
        parent_id,
        path,
        has_content,
        decoded_content,
        fingerprint: &fingerprint,
        user_id: ctx.user_id,
        device_id: device.0,
    };
    let prepared = apply_document_mutation(&mut tx, mutation).await;

    let (vault_update_id, response) = match prepared {
        Ok(Ok(prepared)) => prepared,
        Ok(Err(reply)) => {
            tx.rollback().await?;
            return Ok(Json(reply));
        }
        Err(error) => {
            let _ = tx.rollback().await;
            return Err(error);
        }
    };

    commit_and_notify(tx, &state, ctx.vault_id, vault_update_id).await?;
    Ok(Json(response))
}

struct DocumentMutation<'a> {
    document_id: DocumentId,
    request_id: uuid::Uuid,
    parent_id: Option<VaultUpdateId>,
    path: Option<String>,
    has_content: bool,
    decoded_content: Option<Vec<u8>>,
    fingerprint: &'a [u8],
    user_id: crate::ids::UserId,
    device_id: String,
}

async fn apply_document_mutation(
    tx: &mut Transaction<'_>,
    mutation: DocumentMutation<'_>,
) -> Result<Result<(VaultUpdateId, DocumentUpdateResponse), DocumentUpdateResponse>, SyncServerError>
{
    let (current, path_key) = match check_document_preconditions(
        tx,
        mutation.document_id,
        mutation.request_id,
        mutation.parent_id,
        mutation.path.as_deref(),
        mutation.has_content,
        mutation.fingerprint,
    )
    .await?
    {
        Precondition::Done(reply) => return Ok(Err(reply)),
        Precondition::Ready { current, path_key } => (current, path_key),
    };

    let event = Database::allocate_event(tx, mutation.request_id, mutation.fingerprint).await?;
    let vault_update_id = event.event_id;
    let state_tag = event.state_tag;

    let response = match (mutation.path, mutation.decoded_content) {
        (None, None) => {
            Database::delete_current_document(tx, &mutation.document_id).await?;
            DocumentUpdateResponse::Deleted {
                document_id: mutation.document_id,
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
                document_id: mutation.document_id,
                content,
                updated_date: time::OffsetDateTime::now_utc(),
                user_id: mutation.user_id,
                device_id: mutation.device_id,
            };
            Database::insert_document_version(tx, &version).await?;
            Database::upsert_current_document(
                tx,
                &mutation.document_id,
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
            Database::upsert_current_document(
                tx,
                &mutation.document_id,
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

    Ok(Ok((vault_update_id, response)))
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

async fn check_document_preconditions(
    tx: &mut Transaction<'_>,
    document_id: DocumentId,
    request_id: uuid::Uuid,
    parent_id: Option<VaultUpdateId>,
    path: Option<&str>,
    has_content: bool,
    fingerprint: &[u8],
) -> Result<Precondition, SyncServerError> {
    if let Some(event) = find_replayed_request(tx, request_id, fingerprint).await? {
        let Some(path) = path else {
            return Ok(Precondition::Done(DocumentUpdateResponse::Deleted {
                document_id,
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
        if let Some(current) = Database::get_current_document(tx, &document_id).await?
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

    let current = Database::get_current_document(tx, &document_id).await?;
    let cas_ok = match (&current, parent_id) {
        (Some(doc), Some(parent)) => doc.version == parent,
        (None, None) => !Database::has_document_history(tx, &document_id).await?,
        _ => false,
    };
    if !cas_ok {
        let head_event_id = Database::get_latest_event_id(tx).await?;
        return Ok(Precondition::Done(DocumentUpdateResponse::Conflict {
            head_event_id,
        }));
    }

    let path_key = if let Some(path) = path {
        match Database::check_path_available(tx, path, &document_id).await {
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

#[cfg(test)]
mod tests {
    use reconcile_text::{EditedText, NumberOrText};

    use super::*;
    use crate::{
        app_state::database::{
            Database,
            models::{VaultDocument, VaultSnapshot, VaultUpdateId},
        },
        config::{Config, DatabaseConfig, ServerConfig},
        ids::{UserId, VaultId},
    };

    async fn send_document(
        state: &Arc<AppState>,
        vault: &VaultId,
        document_id: DocumentId,
        user_id: UserId,
        device_id: String,
        push: PutDocument,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        put_document(
            Extension(VaultContext {
                vault_id: vault.clone(),
                user_id,
            }),
            ValidatedPath(DocumentParam {
                document_id: CanonicalUuid(document_id),
            }),
            DeviceIdHeader(device_id),
            State(Arc::clone(state)),
            UploadSlot(state.upload_slots.clone().acquire_owned().await.unwrap()),
            ValidatedJson(push),
        )
        .await
        .map(|reply| reply.0)
    }

    struct Push {
        document_id: DocumentId,
        request_id: uuid::Uuid,
        parent_version_id: Option<VaultUpdateId>,
        path: Option<String>,
        content: Option<PushContent>,
        user_id: UserId,
        device_id: String,
    }

    impl Push {
        async fn send(
            self,
            state: &Arc<AppState>,
            vault: &VaultId,
        ) -> Result<DocumentUpdateResponse, SyncServerError> {
            send_document(
                state,
                vault,
                self.document_id,
                self.user_id,
                self.device_id,
                PutDocument {
                    request_id: self.request_id,
                    parent_version_id: self.parent_version_id,
                    path: self.path,
                    content: self.content,
                },
            )
            .await
        }
    }

    struct TestVault {
        directory: tempfile::TempDir,
        state: Arc<AppState>,
        vault: VaultId,
    }

    impl TestVault {
        async fn new() -> Self {
            let directory = tempfile::tempdir().unwrap();
            let state = Self::open(directory.path()).await;
            Self {
                directory,
                state,
                vault: VaultId::parse("test").unwrap(),
            }
        }

        async fn open(directory: &std::path::Path) -> Arc<AppState> {
            AppState::try_new(Config {
                database: DatabaseConfig {
                    databases_directory_path: directory.to_owned(),
                    ..Default::default()
                },
                server: ServerConfig {
                    max_clients_per_vault: 16,
                    ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap()
        }

        async fn send(&self, push: Push) -> DocumentUpdateResponse {
            push.send(&self.state, &self.vault).await.unwrap()
        }

        async fn current_doc(&self, document: DocumentId) -> Option<VaultDocument> {
            let mut tx = self
                .state
                .database
                .create_readonly_transaction(&self.vault)
                .await
                .unwrap();
            Database::get_current_document(&mut tx, &document)
                .await
                .unwrap()
        }

        async fn latest_content(&self, document: DocumentId) -> Vec<u8> {
            let mut tx = self
                .state
                .database
                .create_readonly_transaction(&self.vault)
                .await
                .unwrap();
            let doc = Database::get_current_document(&mut tx, &document)
                .await
                .unwrap()
                .unwrap();
            Database::get_document_content(&mut tx, &document, doc.content_version)
                .await
                .unwrap()
                .unwrap()
        }

        async fn snapshot(state: &AppState, vault: &VaultId) -> VaultSnapshot {
            let mut tx = state
                .database
                .create_readonly_transaction(vault)
                .await
                .unwrap();
            Database::get_vault_snapshot(&mut tx).await.unwrap()
        }
    }

    fn snapshot(
        document_id: DocumentId,
        parent: Option<VaultUpdateId>,
        path: &str,
        text: &str,
    ) -> Push {
        Push {
            document_id,
            request_id: uuid::Uuid::new_v4(),
            parent_version_id: parent,
            path: Some(path.to_owned()),
            content: Some(PushContent::Snapshot(STANDARD.encode(text))),
            user_id: UserId::from("user"),
            device_id: "device".to_owned(),
        }
    }

    fn rename(document_id: DocumentId, parent: VaultUpdateId, path: &str) -> Push {
        Push {
            document_id,
            request_id: uuid::Uuid::new_v4(),
            parent_version_id: Some(parent),
            path: Some(path.to_owned()),
            content: None,
            user_id: UserId::from("user"),
            device_id: "device".to_owned(),
        }
    }

    fn delete(document_id: DocumentId, parent: VaultUpdateId) -> Push {
        Push {
            document_id,
            request_id: uuid::Uuid::new_v4(),
            parent_version_id: Some(parent),
            path: None,
            content: None,
            user_id: UserId::from("user"),
            device_id: "device".to_owned(),
        }
    }

    fn accepted(response: DocumentUpdateResponse) -> (VaultDocument, String) {
        match response {
            DocumentUpdateResponse::Accepted {
                document,
                state_tag,
            } => (document, state_tag),
            other => panic!("Expected Accepted, got {other:?}"),
        }
    }

    #[test]
    fn storage_budget_includes_variable_length_metadata() {
        let large = usize::MAX;
        assert_eq!(document_byte_limit(8, "alice", "phone").unwrap(), 8);
        assert_eq!(
            document_byte_limit(large, "é", "phone").unwrap(),
            1_000_000_000 - 128 - 7
        );
    }

    #[test]
    fn decoding_respects_byte_boundaries_and_character_counts() {
        let snapshot = || PushContent::Snapshot(STANDARD.encode([0xff, 0, 1, 2]));
        assert_eq!(
            decode_content(None, snapshot(), 4).unwrap(),
            [0xff, 0, 1, 2]
        );
        assert!(decode_content(None, snapshot(), 3).is_err());
        assert!(
            decode_content(None, PushContent::Snapshot(STANDARD.encode([0, 1, 2])), 2).is_err()
        );
        let diff = || {
            PushContent::Diff(vec![
                NumberOrText::Number(1),
                NumberOrText::Number(-1),
                NumberOrText::Text("é".to_owned()),
            ])
        };
        let parent = Some("🌍abc".as_bytes());
        assert_eq!(decode_content(parent, diff(), 6).unwrap(), "🌍é".as_bytes());
        assert!(decode_content(parent, diff(), 5).is_err());
        assert!(
            decode_content(
                Some("é".as_bytes()),
                PushContent::Diff(vec![NumberOrText::Number(2)]),
                4
            )
            .is_err()
        );
        assert_eq!(
            decode_content(parent, PushContent::Diff(vec![]), 0).unwrap(),
            b""
        );
    }

    #[tokio::test]
    async fn large_diffs_can_commit_after_a_byte_limit_rejection() {
        let mut vault = TestVault::new().await;
        Arc::get_mut(&mut vault.state)
            .unwrap()
            .config
            .server
            .max_body_size_mb = 1;
        let document = uuid::Uuid::new_v4();
        let (base, _) = accepted(vault.send(snapshot(document, None, "a.md", "x")).await);
        let mut edit = snapshot(document, Some(base.version), "a.md", "");
        let request_id = edit.request_id;
        edit.content = Some(PushContent::Diff(vec![
            NumberOrText::Number(1),
            NumberOrText::Text("x".repeat(1024 * 1024)),
        ]));
        assert!(matches!(
            edit.send(&vault.state, &vault.vault).await,
            Err(SyncServerError::ClientError(_))
        ));
        let mut edit = snapshot(document, Some(base.version), "a.md", "");
        edit.request_id = request_id;
        let value = vec!["x"; 10_001];
        edit.content = Some(
            serde_json::from_value(serde_json::json!({"type": "Diff", "value": value})).unwrap(),
        );
        let (head, _) = accepted(vault.send(edit).await);
        assert_eq!(head.version, base.version + 1);
        assert_eq!(
            vault.latest_content(document).await,
            b"x".repeat(value.len())
        );
    }

    #[tokio::test]
    async fn json_snapshot_preserves_bytes_and_rejects_invalid_base64_without_a_version() {
        let vault = TestVault::new().await;
        let document = uuid::Uuid::new_v4();
        let content = [0, 255, 13, 10, 42];
        let request: PutDocument = serde_json::from_value(serde_json::json!({
            "requestId": uuid::Uuid::new_v4(),
            "parentVersionId": null,
            "path": "bin.dat",
            "content": { "type": "Snapshot", "value": STANDARD.encode(content) },
        }))
        .unwrap();
        let (base, _) = accepted(
            send_document(
                &vault.state,
                &vault.vault,
                document,
                UserId::from("user"),
                "device".to_owned(),
                request,
            )
            .await
            .unwrap(),
        );
        assert_eq!(vault.latest_content(document).await, content);
        assert_eq!(base.path, "bin.dat");

        let invalid: PutDocument = serde_json::from_value(serde_json::json!({
            "requestId": uuid::Uuid::new_v4(),
            "parentVersionId": base.version,
            "path": "bin.dat",
            "content": { "type": "Snapshot", "value": "not base64!" },
        }))
        .unwrap();
        assert!(matches!(
            send_document(
                &vault.state,
                &vault.vault,
                document,
                UserId::from("user"),
                "device".to_owned(),
                invalid,
            )
            .await,
            Err(SyncServerError::ClientError(_))
        ));
        assert_eq!(
            vault.current_doc(document).await.unwrap().version,
            base.version
        );
    }

    #[tokio::test]
    async fn receipts_conflicts_and_decoding_do_not_wait_for_the_writer() {
        let vault = TestVault::new().await;
        let document = uuid::Uuid::new_v4();
        let create = snapshot(document, None, "base.md", "base");
        let request_id = create.request_id;
        let (base, _) = accepted(vault.send(create).await);
        let writer = vault
            .state
            .database
            .create_write_transaction(&vault.vault)
            .await
            .unwrap();

        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            let mut retry = snapshot(document, None, "base.md", "base");
            retry.request_id = request_id;
            assert_eq!(accepted(vault.send(retry).await).0.version, base.version);
            assert!(matches!(
                vault
                    .send(snapshot(document, None, "base.md", "stale"))
                    .await,
                DocumentUpdateResponse::Conflict { head_event_id } if head_event_id == base.version
            ));
            let mut invalid = snapshot(document, Some(base.version), "base.md", "");
            invalid.content = Some(PushContent::Snapshot("invalid base64".to_owned()));
            assert!(matches!(
                invalid.send(&vault.state, &vault.vault).await,
                Err(SyncServerError::ClientError(_))
            ));
        })
        .await
        .expect("read checks and decoding should complete with another writer active");
        drop(writer);
    }

    #[tokio::test]
    async fn concurrent_writers_only_accept_one_snapshot_and_preserve_the_base() {
        let vault = TestVault::new().await;
        let document = uuid::Uuid::new_v4();
        let (base, _) = accepted(vault.send(snapshot(document, None, "doc.md", "base")).await);
        let (left, right) = tokio::join!(
            vault.send(snapshot(document, Some(base.version), "doc.md", "left")),
            vault.send(snapshot(document, Some(base.version), "doc.md", "right")),
        );
        let (winner, head_event_id) = match (left, right) {
            (
                DocumentUpdateResponse::Accepted { document, .. },
                DocumentUpdateResponse::Conflict { head_event_id },
            )
            | (
                DocumentUpdateResponse::Conflict { head_event_id },
                DocumentUpdateResponse::Accepted { document, .. },
            ) => (document, head_event_id),
            outcomes => panic!("Expected one accepted push and one conflict: {outcomes:?}"),
        };
        let latest = vault.latest_content(document).await;
        assert_eq!(winner.version, head_event_id);
        assert!(latest == b"left" || latest == b"right");

        let mut tx = vault
            .state
            .database
            .create_readonly_transaction(&vault.vault)
            .await
            .unwrap();
        let original = Database::get_document_content(&mut tx, &document, base.content_version)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(original, b"base");
        assert_eq!(Database::get_latest_event_id(&mut tx).await.unwrap(), 2);
    }

    #[tokio::test]
    async fn acknowledgements_survive_reopening_and_support_rename_and_delete() {
        let vault = TestVault::new().await;
        let document = uuid::Uuid::new_v4();
        let create = snapshot(document, None, "a.md", "created");
        let create_id = create.request_id;
        let (base, base_tag) = accepted(vault.send(create).await);

        let update = snapshot(document, Some(base.version), "a.md", "updated");
        let update_id = update.request_id;
        let (updated, updated_tag) = accepted(vault.send(update).await);

        // Case-only rename keeps contentVersion unchanged.
        let rename_req = rename(document, updated.version, "A.md");
        let rename_id = rename_req.request_id;
        let (renamed, rename_tag) = accepted(vault.send(rename_req).await);
        assert_eq!(renamed.path, "A.md");
        assert_eq!(renamed.version, updated.version + 1);
        assert_eq!(renamed.content_version, updated.content_version);

        let reopened = TestVault::open(vault.directory.path()).await;
        for (request_id, parent, path, text, original, tag) in [
            (create_id, None, "a.md", "created", &base, &base_tag),
            (
                update_id,
                Some(base.version),
                "a.md",
                "updated",
                &updated,
                &updated_tag,
            ),
        ] {
            let mut retry = snapshot(document, parent, path, text);
            retry.request_id = request_id;
            retry.device_id = "new-session-after-restart".to_owned();
            let (acknowledged, ack_tag) =
                accepted(retry.send(&reopened, &vault.vault).await.unwrap());
            assert_eq!(
                serde_json::to_value(acknowledged).unwrap(),
                serde_json::to_value(original).unwrap()
            );
            assert_eq!(&ack_tag, tag);
        }

        // Replay of latest rename returns Accepted with exact tag.
        let mut rename_retry = rename(document, updated.version, "A.md");
        rename_retry.request_id = rename_id;
        let (ack_rename, ack_rename_tag) =
            accepted(rename_retry.send(&reopened, &vault.vault).await.unwrap());
        assert_eq!(ack_rename.version, renamed.version);
        assert_eq!(ack_rename_tag, rename_tag);

        // Delete and replay delete.
        let del = delete(document, renamed.version);
        let del_id = del.request_id;
        let DocumentUpdateResponse::Deleted {
            document_id,
            vault_update_id,
            state_tag,
        } = del.send(&reopened, &vault.vault).await.unwrap()
        else {
            panic!("expected Deleted");
        };
        assert_eq!(document_id, document);
        assert_eq!(vault_update_id, renamed.version + 1);

        let mut del_retry = delete(document, renamed.version);
        del_retry.request_id = del_id;
        let retry_resp = del_retry.send(&reopened, &vault.vault).await.unwrap();
        assert_eq!(
            serde_json::to_value(retry_resp).unwrap(),
            serde_json::json!({
                "type": "Deleted",
                "documentId": document,
                "vaultUpdateId": vault_update_id,
                "stateTag": state_tag,
            })
        );

        // Superseded rename replay after delete returns Conflict.
        let mut old_rename_retry = rename(document, updated.version, "A.md");
        old_rename_retry.request_id = rename_id;
        assert!(matches!(
            old_rename_retry.send(&reopened, &vault.vault).await.unwrap(),
            DocumentUpdateResponse::Conflict { head_event_id } if head_event_id == vault_update_id
        ));

        // Reusing a request ID with different document or payload is rejected.
        let mut reused = snapshot(uuid::Uuid::new_v4(), None, "a.md", "created");
        reused.request_id = create_id;
        assert!(matches!(
            reused.send(&reopened, &vault.vault).await,
            Err(SyncServerError::ClientError(_))
        ));

        for mut changed_payload in [
            snapshot(document, None, "a.md", "different content"),
            snapshot(document, None, "b.md", "created"),
            snapshot(document, Some(1), "a.md", "created"),
        ] {
            changed_payload.request_id = create_id;
            assert!(matches!(
                changed_payload.send(&reopened, &vault.vault).await,
                Err(SyncServerError::ClientError(_))
            ));
        }

        let snap = TestVault::snapshot(&reopened, &vault.vault).await;
        assert_eq!(snap.head_event_id, vault_update_id);
        assert!(snap.documents.is_empty());
    }

    #[tokio::test]
    async fn concurrent_retries_return_the_same_acknowledgement_and_append_one_event() {
        let vault = TestVault::new().await;
        let document = uuid::Uuid::new_v4();
        let original = snapshot(document, None, "c.md", "created");
        let request_id = original.request_id;
        let mut retry = snapshot(document, None, "c.md", "created");
        retry.request_id = request_id;
        retry.device_id = "reconnected-device".to_owned();

        let (left, right) = tokio::join!(vault.send(original), vault.send(retry));
        assert_eq!(
            serde_json::to_value(left).unwrap(),
            serde_json::to_value(right).unwrap()
        );
        let snap = TestVault::snapshot(&vault.state, &vault.vault).await;
        assert_eq!(snap.head_event_id, 1);
        assert_eq!(snap.documents.len(), 1);
    }

    #[tokio::test]
    async fn failed_normalized_event_write_rolls_back_and_allows_retrying_the_request() {
        let vault = TestVault::new().await;
        let mut tx = vault
            .state
            .database
            .create_write_transaction(&vault.vault)
            .await
            .unwrap();
        sqlx::query("CREATE TRIGGER reject_event BEFORE INSERT ON documents BEGIN SELECT RAISE(ABORT, 'simulated event write failure'); END")
            .execute(&mut **tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();

        let document = uuid::Uuid::new_v4();
        let request = snapshot(document, None, "c.md", "created");
        let request_id = request.request_id;
        assert!(request.send(&vault.state, &vault.vault).await.is_err());
        assert!(vault.current_doc(document).await.is_none());

        let snap = TestVault::snapshot(&vault.state, &vault.vault).await;
        assert_eq!(snap.head_event_id, 0);
        assert!(snap.documents.is_empty());

        let mut tx = vault
            .state
            .database
            .create_write_transaction(&vault.vault)
            .await
            .unwrap();
        sqlx::query("DROP TRIGGER reject_event")
            .execute(&mut **tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();

        let mut retry = snapshot(document, None, "c.md", "created");
        retry.request_id = request_id;
        let (doc, _) = accepted(vault.send(retry).await);
        assert_eq!(doc.version, 1);
        let snap = TestVault::snapshot(&vault.state, &vault.vault).await;
        assert_eq!(snap.head_event_id, 1);
        assert_eq!(snap.documents.len(), 1);
    }

    #[tokio::test]
    async fn transport_diffs_reconstruct_exact_snapshots_after_rename_and_reject_invalid_bases() {
        let vault = TestVault::new().await;
        let document = uuid::Uuid::new_v4();
        let original = "Hello world 🌍";
        let desired = "Hi beautiful world 🌍";
        let (base, _) = accepted(vault.send(snapshot(document, None, "a.md", original)).await);
        let (renamed, _) = accepted(vault.send(rename(document, base.version, "b.md")).await);
        assert_eq!(renamed.content_version, base.content_version);

        // Diff against renamed document uses current.content_version for parent bytes.
        let mut update = snapshot(document, Some(renamed.version), "b.md", "");
        update.content = Some(PushContent::Diff(
            EditedText::from_strings(original, &desired.into())
                .to_diff()
                .unwrap(),
        ));
        let (updated, _) = accepted(vault.send(update).await);
        assert_eq!(vault.latest_content(document).await, desired.as_bytes());
        assert_eq!(updated.content_version, updated.version);

        for invalid_length in [i64::MIN, i64::MAX] {
            let mut malformed = snapshot(document, Some(updated.version), "b.md", "");
            malformed.content = Some(PushContent::Diff(vec![NumberOrText::Number(
                invalid_length,
            )]));
            assert!(matches!(
                malformed.send(&vault.state, &vault.vault).await,
                Err(SyncServerError::ClientError(_))
            ));
        }
        assert_eq!(
            vault.current_doc(document).await.unwrap().version,
            updated.version
        );

        let (another, _) = accepted(
            vault
                .send(snapshot(
                    uuid::Uuid::new_v4(),
                    None,
                    "other.md",
                    "another document",
                ))
                .await,
        );
        let mut foreign_base = snapshot(document, Some(another.version), "b.md", "");
        foreign_base.content = Some(PushContent::Diff(vec![]));
        assert!(matches!(
            vault.send(foreign_base).await,
            DocumentUpdateResponse::Conflict { head_event_id }
                if head_event_id == another.version
        ));

        let binary_document = uuid::Uuid::new_v4();
        let mut binary = snapshot(binary_document, None, "b.bin", "");
        binary.content = Some(PushContent::Snapshot(STANDARD.encode([0xff])));
        let (binary_base, _) = accepted(vault.send(binary).await);
        let mut invalid_text = snapshot(binary_document, Some(binary_base.version), "b.bin", "");
        invalid_text.content = Some(PushContent::Diff(vec![]));
        assert!(matches!(
            invalid_text.send(&vault.state, &vault.vault).await,
            Err(SyncServerError::ClientError(_))
        ));
        assert_eq!(
            vault.current_doc(binary_document).await.unwrap().version,
            binary_base.version
        );
    }

    #[tokio::test]
    async fn path_collisions_return_conflict_and_invalid_shapes_return_client_error() {
        let vault = TestVault::new().await;
        let doc_a = uuid::Uuid::new_v4();
        let doc_b = uuid::Uuid::new_v4();
        let (a, _) = accepted(vault.send(snapshot(doc_a, None, "Notes/a.md", "a")).await);

        // Colliding path (exact, case-alias, and file-under-file) returns Conflict, not 400.
        for colliding in [
            "Notes/a.md",
            "notes/A.md",
            "Notes/a.md/child.md",
            "notes/b.md",
        ] {
            assert!(matches!(
                vault.send(snapshot(doc_b, None, colliding, "b")).await,
                DocumentUpdateResponse::Conflict { head_event_id } if head_event_id == a.version
            ));
        }

        // Invalid operation shapes return ClientError.
        for bad in [
            Push {
                document_id: doc_b,
                request_id: uuid::Uuid::new_v4(),
                parent_version_id: None,
                path: None,
                content: None,
                user_id: UserId::from("user"),
                device_id: "device".to_owned(),
            },
            Push {
                document_id: doc_a,
                request_id: uuid::Uuid::new_v4(),
                parent_version_id: Some(a.version),
                path: None,
                content: Some(PushContent::Snapshot(String::new())),
                user_id: UserId::from("user"),
                device_id: "device".to_owned(),
            },
            Push {
                document_id: doc_b,
                request_id: uuid::Uuid::new_v4(),
                parent_version_id: None,
                path: Some("ok.md".to_owned()),
                content: None,
                user_id: UserId::from("user"),
                device_id: "device".to_owned(),
            },
            Push {
                document_id: doc_b,
                request_id: uuid::Uuid::new_v4(),
                parent_version_id: None,
                path: Some("ok.md".to_owned()),
                content: Some(PushContent::Diff(vec![])),
                user_id: UserId::from("user"),
                device_id: "device".to_owned(),
            },
            snapshot(doc_b, None, "../escape.md", "bad"),
        ] {
            assert!(matches!(
                bad.send(&vault.state, &vault.vault).await,
                Err(SyncServerError::ClientError(_))
            ));
        }
    }
}
