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
            Database, Transaction,
            models::{DocumentId, StoredDocumentVersion, VaultUpdateId},
        },
    },
    errors::SyncServerError,
    ids::CanonicalUuid,
    server::{
        auth::{DeviceIdHeader, VaultContext},
        requests::{PushContent, PutFileContent, ValidatedJson, ValidatedPath},
        responses::{DocumentUpdateResponse, HistoryResponse},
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

#[axum::debug_handler]
pub async fn put_file_content(
    Extension(ctx): Extension<VaultContext>,
    ValidatedPath(DocumentParam {
        document_id: CanonicalUuid(document_id),
    }): ValidatedPath<DocumentParam>,
    device: DeviceIdHeader,
    State(state): State<Arc<AppState>>,
    UploadSlot(slot): UploadSlot,
    ValidatedJson(push): ValidatedJson<PutFileContent>,
) -> Result<HistoryResponse<Json<DocumentUpdateResponse>>, SyncServerError> {
    debug!(
        "Pushing document `{document_id}` in vault `{}`",
        ctx.vault_id
    );

    if push.parent_version_id.is_some_and(|id| id < 0) {
        return Err(SyncServerError::ClientError(anyhow!(
            "parentVersionId must be nonnegative"
        )));
    }

    let (push, fingerprint, slot) = tokio::task::spawn_blocking(move || {
        fingerprint_request(&("content", document_id, &push)).map(|hash| (push, hash, slot))
    })
    .await??;

    let request_id = push.request_id;
    let parent_id = push.parent_version_id;
    let parent = if let Some(mut tx) = state
        .database
        .create_readonly_transaction_if_exists(&ctx.vault_id)
        .await?
    {
        if let Some(reply) =
            check_content_base(&mut tx, document_id, request_id, parent_id, &fingerprint).await?
        {
            return Ok(reply);
        }

        if let PushContent::Diff(_) = &push.content {
            let id = parent_id
                .ok_or_else(|| SyncServerError::ClientError(anyhow!("Diff requires a parent")))?;

            Some(
                Database::get_document_content(&mut tx, &document_id, id)
                    .await?
                    .ok_or_else(|| {
                        SyncServerError::ServerError(anyhow!("Validated parent version is missing"))
                    })?,
            )
        } else {
            None
        }
    } else if parent_id.is_some() {
        return Err(SyncServerError::NotFound(anyhow!(
            "Document {document_id} does not exist"
        )));
    } else if matches!(push.content, PushContent::Diff(_)) {
        return Err(SyncServerError::ClientError(anyhow!(
            "Diff requires a parent"
        )));
    } else {
        None
    };

    let limit = document_byte_limit(
        state.config.server.max_body_bytes(),
        ctx.user_id.as_ref(),
        &device.0,
    )
    .map_err(SyncServerError::ClientError)?;
    // A detached blocking task keeps its slot even if the HTTP request is cancelled.
    let (content, _slot) = tokio::task::spawn_blocking(move || {
        decode_content(parent.as_deref(), push.content, limit).map(|bytes| (bytes, slot))
    })
    .await?
    .map_err(SyncServerError::ClientError)?;

    // A competing write or an identical retry may have committed during decoding.
    let mut tx = state
        .database
        .create_write_transaction(&ctx.vault_id)
        .await?;
    let prepared = async {
        if let Some(reply) =
            check_content_base(&mut tx, document_id, request_id, parent_id, &fingerprint).await?
        {
            return Ok(Err(reply));
        }

        let checkpoint = Database::allocate_event(&mut tx, request_id, &fingerprint).await?;
        let vault_update_id = checkpoint.event_id();

        let version = StoredDocumentVersion {
            vault_update_id,
            document_id,
            content,
            updated_date: time::OffsetDateTime::now_utc(),
            user_id: ctx.user_id,
            device_id: device.0,
        };

        Database::insert_document_version(&mut tx, &version).await?;

        // Drop the decoded payload buffer before waiting on durable commit/fsync.
        let response = DocumentUpdateResponse::Accepted(version.into());
        Ok(Ok((checkpoint, vault_update_id, response)))
    }
    .await;

    let (checkpoint, vault_update_id, response) = match prepared {
        Ok(Ok(prepared)) => prepared,
        Ok(Err(reply)) => {
            tx.rollback().await?;
            return Ok(reply);
        }
        Err(error) => {
            let _ = tx.rollback().await;
            return Err(error);
        }
    };

    commit_and_notify(tx, &state, ctx.vault_id, vault_update_id).await?;
    Ok(HistoryResponse::new(checkpoint, Json(response)))
}

async fn check_content_base(
    tx: &mut Transaction<'_>,
    document_id: DocumentId,
    request_id: uuid::Uuid,
    parent_id: Option<VaultUpdateId>,
    fingerprint: &[u8],
) -> Result<Option<HistoryResponse<Json<DocumentUpdateResponse>>>, SyncServerError> {
    if let Some(checkpoint) = find_replayed_request(tx, request_id, fingerprint).await? {
        let document = Database::get_document_metadata_by_version(tx, checkpoint.event_id())
            .await?
            .ok_or_else(|| {
                SyncServerError::ServerError(anyhow!("Stored event does not match content request"))
            })?;

        return Ok(Some(HistoryResponse::new(
            checkpoint,
            Json(DocumentUpdateResponse::Accepted(document)),
        )));
    }
    match Database::get_latest_document_metadata(tx, &document_id).await? {
        Some(head) if Some(head.vault_update_id) != parent_id => {
            let head_id = head.vault_update_id;
            Ok(Some(
                HistoryResponse::at(tx, head_id, Json(DocumentUpdateResponse::StaleBase(head)))
                    .await?,
            ))
        }
        None if parent_id.is_some() => Err(SyncServerError::NotFound(anyhow!(
            "Document {document_id} does not exist"
        ))),
        _ => Ok(None),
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

#[cfg(test)]
mod tests {
    use reconcile_text::{EditedText, NumberOrText};

    use super::*;
    use crate::{
        app_state::database::{
            Database, EventsPage,
            models::{DocumentVersionWithoutContent, EventBatch, VaultUpdateId},
        },
        config::{Config, DatabaseConfig, ServerConfig},
        consts::DEFAULT_EVENTS_PAGE_SIZE,
        ids::{UserId, VaultId},
    };

    async fn send_document(
        state: &Arc<AppState>,
        vault: &VaultId,
        document_id: DocumentId,
        user_id: UserId,
        device_id: String,
        push: PutFileContent,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        put_file_content(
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
        .map(|reply| reply.body.0)
    }

    struct Push {
        document_id: DocumentId,
        request_id: uuid::Uuid,
        parent_version_id: Option<VaultUpdateId>,
        content: PushContent,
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
                PutFileContent {
                    request_id: self.request_id,
                    parent_version_id: self.parent_version_id,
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

        async fn latest_meta(&self, document: DocumentId) -> Option<DocumentVersionWithoutContent> {
            let mut tx = self
                .state
                .database
                .create_readonly_transaction(&self.vault)
                .await
                .unwrap();
            Database::get_latest_document_metadata(&mut tx, &document)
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
            let meta = Database::get_latest_document_metadata(&mut tx, &document)
                .await
                .unwrap()
                .unwrap();
            Database::get_document_content(&mut tx, &document, meta.vault_update_id)
                .await
                .unwrap()
                .unwrap()
        }

        async fn events(state: &AppState, vault: &VaultId) -> EventBatch {
            let mut tx = state
                .database
                .create_readonly_transaction(vault)
                .await
                .unwrap();
            let EventsPage::Ready(events) =
                Database::get_events_after(&mut tx, 0, DEFAULT_EVENTS_PAGE_SIZE)
                    .await
                    .unwrap()
            else {
                panic!("expected ready events page");
            };
            events
        }
    }

    fn snapshot(document_id: DocumentId, parent: Option<VaultUpdateId>, text: &str) -> Push {
        Push {
            document_id,
            request_id: uuid::Uuid::new_v4(),
            parent_version_id: parent,
            content: PushContent::Snapshot(STANDARD.encode(text)),
            user_id: UserId::from("user"),
            device_id: "device".to_owned(),
        }
    }

    fn accepted(response: DocumentUpdateResponse) -> DocumentVersionWithoutContent {
        match response {
            DocumentUpdateResponse::Accepted(version) => version,
            response @ DocumentUpdateResponse::StaleBase(_) => {
                panic!("Expected Accepted, got {response:?}")
            }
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
        let base = accepted(vault.send(snapshot(document, None, "x")).await);
        let mut edit = snapshot(document, Some(base.vault_update_id), "");
        let request_id = edit.request_id;
        edit.content = PushContent::Diff(vec![
            NumberOrText::Number(1),
            NumberOrText::Text("x".repeat(1024 * 1024)),
        ]);
        assert!(matches!(
            edit.send(&vault.state, &vault.vault).await,
            Err(SyncServerError::ClientError(_))
        ));
        let mut edit = snapshot(document, Some(base.vault_update_id), "");
        edit.request_id = request_id;
        let value = vec!["x"; 10_001];
        edit.content =
            serde_json::from_value(serde_json::json!({"type": "Diff", "value": value})).unwrap();
        let head = accepted(vault.send(edit).await);
        assert_eq!(head.vault_update_id, base.vault_update_id + 1);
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
        let request: PutFileContent = serde_json::from_value(serde_json::json!({
            "requestId": uuid::Uuid::new_v4(),
            "parentVersionId": null,
            "content": { "type": "Snapshot", "value": STANDARD.encode(content) },
        }))
        .unwrap();
        let base = accepted(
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
        let mut tx = vault
            .state
            .database
            .create_readonly_transaction(&vault.vault)
            .await
            .unwrap();
        let stored_document_id: String =
            sqlx::query_scalar("SELECT document_id FROM documents WHERE vault_update_id = ?")
                .bind(base.vault_update_id)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        assert_eq!(stored_document_id, document.to_string());
        tx.commit().await.unwrap();
        assert!(serde_json::to_value(&base).unwrap().get("mtime").is_none());

        let invalid: PutFileContent = serde_json::from_value(serde_json::json!({
            "requestId": uuid::Uuid::new_v4(),
            "parentVersionId": base.vault_update_id,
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
            vault.latest_meta(document).await.unwrap().vault_update_id,
            base.vault_update_id
        );
    }

    #[tokio::test]
    async fn receipts_stale_bases_and_decoding_do_not_wait_for_the_writer() {
        let vault = TestVault::new().await;
        let document = uuid::Uuid::new_v4();
        let create = snapshot(document, None, "base");
        let request_id = create.request_id;
        let base = accepted(vault.send(create).await);
        let writer = vault
            .state
            .database
            .create_write_transaction(&vault.vault)
            .await
            .unwrap();

        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            let mut retry = snapshot(document, None, "base");
            retry.request_id = request_id;
            assert_eq!(
                accepted(vault.send(retry).await).vault_update_id,
                base.vault_update_id
            );
            assert!(matches!(
                vault.send(snapshot(document, None, "stale")).await,
                DocumentUpdateResponse::StaleBase(_)
            ));
            let mut invalid = snapshot(document, Some(base.vault_update_id), "");
            invalid.content = PushContent::Snapshot("invalid base64".to_owned());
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
        let base = accepted(vault.send(snapshot(document, None, "base")).await);
        let (left, right) = tokio::join!(
            vault.send(snapshot(document, Some(base.vault_update_id), "left")),
            vault.send(snapshot(document, Some(base.vault_update_id), "right")),
        );
        let (winner, rejected) = match (left, right) {
            (
                DocumentUpdateResponse::Accepted(winner),
                DocumentUpdateResponse::StaleBase(rejected),
            )
            | (
                DocumentUpdateResponse::StaleBase(rejected),
                DocumentUpdateResponse::Accepted(winner),
            ) => (winner, rejected),
            outcomes => panic!("Expected one accepted push and one stale base: {outcomes:?}"),
        };
        let latest = vault.latest_content(document).await;
        assert_eq!(winner.vault_update_id, rejected.vault_update_id);
        assert_eq!(rejected.content_size, latest.len());
        assert!(latest == b"left" || latest == b"right");

        let mut tx = vault
            .state
            .database
            .create_readonly_transaction(&vault.vault)
            .await
            .unwrap();
        let original = Database::get_document_content(&mut tx, &document, base.vault_update_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(original, b"base");
        assert_eq!(Database::get_latest_event_id(&mut tx).await.unwrap(), 2);
    }

    #[tokio::test]
    async fn acknowledgements_survive_reopening_and_return_the_original_version() {
        let vault = TestVault::new().await;
        let document = uuid::Uuid::new_v4();
        let create = snapshot(document, None, "created");
        let create_id = create.request_id;
        let base = accepted(vault.send(create).await);
        let update = snapshot(document, Some(base.vault_update_id), "updated");
        let update_id = update.request_id;
        let updated = accepted(vault.send(update).await);
        let latest = accepted(
            vault
                .send(snapshot(document, Some(updated.vault_update_id), "newest"))
                .await,
        );

        let reopened = TestVault::open(vault.directory.path()).await;
        for (request_id, parent, text, original) in [
            (create_id, None, "created", base),
            (update_id, Some(1), "updated", updated),
        ] {
            let mut retry = snapshot(document, parent, text);
            retry.request_id = request_id;
            retry.device_id = "new-session-after-restart".to_owned();
            let acknowledged = accepted(retry.send(&reopened, &vault.vault).await.unwrap());
            assert_eq!(
                serde_json::to_value(acknowledged).unwrap(),
                serde_json::to_value(original).unwrap()
            );
        }
        assert_eq!(
            vault.latest_meta(document).await.unwrap().vault_update_id,
            latest.vault_update_id
        );

        let mut reused = snapshot(uuid::Uuid::new_v4(), None, "wrong document");
        reused.request_id = create_id;
        assert!(matches!(
            reused.send(&reopened, &vault.vault).await,
            Err(SyncServerError::ClientError(_))
        ));

        let mut changed_operation = snapshot(document, None, "created");
        changed_operation.content = PushContent::Diff(vec![]);
        for mut changed_payload in [
            snapshot(document, None, "different content"),
            snapshot(document, Some(1), "created"),
            changed_operation,
        ] {
            changed_payload.request_id = create_id;
            assert!(matches!(
                changed_payload.send(&reopened, &vault.vault).await,
                Err(SyncServerError::ClientError(_))
            ));
        }

        let events = TestVault::events(&reopened, &vault.vault).await;
        assert_eq!(events.head_event_id, latest.vault_update_id);
        assert_eq!(events.events.len(), 3);
        assert_eq!(events.events[0].request_id, create_id);
        assert_eq!(events.events[1].request_id, update_id);
    }

    #[tokio::test]
    async fn concurrent_retries_return_the_same_acknowledgement_and_append_one_event() {
        let vault = TestVault::new().await;
        let document = uuid::Uuid::new_v4();
        let original = snapshot(document, None, "created");
        let request_id = original.request_id;
        let mut retry = snapshot(document, None, "created");
        retry.request_id = request_id;
        retry.device_id = "reconnected-device".to_owned();

        let (left, right) = tokio::join!(vault.send(original), vault.send(retry));
        assert_eq!(
            serde_json::to_value(accepted(left)).unwrap(),
            serde_json::to_value(accepted(right)).unwrap()
        );
        let events = TestVault::events(&vault.state, &vault.vault).await;
        assert_eq!(events.head_event_id, 1);
        assert_eq!(events.events.len(), 1);
        assert_eq!(events.events[0].request_id, request_id);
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
        let request = snapshot(document, None, "created");
        let request_id = request.request_id;
        assert!(request.send(&vault.state, &vault.vault).await.is_err());
        assert!(vault.latest_meta(document).await.is_none());

        let events = TestVault::events(&vault.state, &vault.vault).await;
        assert_eq!(events.head_event_id, 0);
        assert!(events.events.is_empty());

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

        let mut retry = snapshot(document, None, "created");
        retry.request_id = request_id;
        let version = accepted(vault.send(retry).await);
        assert_eq!(version.vault_update_id, 1);
        let events = TestVault::events(&vault.state, &vault.vault).await;
        assert_eq!(events.events.len(), 1);
        assert_eq!(events.events[0].request_id, request_id);
    }

    #[tokio::test]
    async fn transport_diffs_reconstruct_exact_snapshots_and_reject_invalid_bases() {
        let vault = TestVault::new().await;
        let document = uuid::Uuid::new_v4();
        let original = "Hello world 🌍";
        let desired = "Hi beautiful world 🌍";
        let base = accepted(vault.send(snapshot(document, None, original)).await);
        let mut update = snapshot(document, Some(base.vault_update_id), "");
        update.content = PushContent::Diff(
            EditedText::from_strings(original, &desired.into())
                .to_diff()
                .unwrap(),
        );
        let updated = accepted(vault.send(update).await);
        assert_eq!(vault.latest_content(document).await, desired.as_bytes());

        for invalid_length in [i64::MIN, i64::MAX] {
            let mut malformed = snapshot(document, Some(updated.vault_update_id), "");
            malformed.content = PushContent::Diff(vec![NumberOrText::Number(invalid_length)]);
            assert!(matches!(
                malformed.send(&vault.state, &vault.vault).await,
                Err(SyncServerError::ClientError(_))
            ));
        }
        assert_eq!(
            vault.latest_meta(document).await.unwrap().vault_update_id,
            updated.vault_update_id
        );

        let another = accepted(
            vault
                .send(snapshot(uuid::Uuid::new_v4(), None, "another document"))
                .await,
        );
        let mut foreign_base = snapshot(document, Some(another.vault_update_id), "");
        foreign_base.content = PushContent::Diff(vec![]);
        assert!(matches!(
            vault.send(foreign_base).await,
            DocumentUpdateResponse::StaleBase(version)
                if version.vault_update_id == updated.vault_update_id
        ));

        let binary_document = uuid::Uuid::new_v4();
        let mut binary = snapshot(binary_document, None, "");
        binary.content = PushContent::Snapshot(STANDARD.encode([0xff]));
        let binary_base = accepted(vault.send(binary).await);
        let mut invalid_text = snapshot(binary_document, Some(binary_base.vault_update_id), "");
        invalid_text.content = PushContent::Diff(vec![]);
        assert!(matches!(
            invalid_text.send(&vault.state, &vault.vault).await,
            Err(SyncServerError::ClientError(_))
        ));
        assert_eq!(
            vault
                .latest_meta(binary_document)
                .await
                .unwrap()
                .vault_update_id,
            binary_base.vault_update_id
        );
    }
}
