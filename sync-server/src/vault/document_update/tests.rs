use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use reconcile_text::{EditedText, NumberOrText};

use super::*;
use crate::{
    config::{Config, DatabaseConfig, ServerConfig},
    protocol::http::VaultSnapshot,
    vault::ids::{UserId, VaultId},
};

async fn send_document(
    state: &Arc<AppState>,
    vault: &VaultId,
    document_id: DocumentId,
    user_id: UserId,
    device_id: String,
    push: PutDocument,
) -> Result<DocumentUpdateResponse, SyncServerError> {
    DocumentUpload::admit(state)
        .await?
        .apply(state, vault.clone(), document_id, user_id, device_id, push)
        .await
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
        tx.get_current_document(&document).await.unwrap()
    }

    async fn latest_content(&self, document: DocumentId) -> Vec<u8> {
        let mut tx = self
            .state
            .database
            .create_readonly_transaction(&self.vault)
            .await
            .unwrap();
        let doc = tx.get_current_document(&document).await.unwrap().unwrap();
        tx.get_document_content(&document, doc.content_version)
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
        tx.get_vault_snapshot().await.unwrap()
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
    edit.content =
        Some(serde_json::from_value(serde_json::json!({"type": "Diff", "value": value})).unwrap());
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
async fn decoded_upload_keeps_its_permit_while_queued_and_releases_it_on_cancel_or_write() {
    use futures_util::FutureExt as _;

    let vault = TestVault::new().await;
    let slots = &vault.state.upload_slots;
    let capacity = slots.available_permits();
    for cancel in [true, false] {
        let writer = vault
            .state
            .database
            .create_write_transaction(&vault.vault)
            .await
            .unwrap();
        let document_id = DocumentId::new_v4();
        let mutation = DocumentMutation {
            document_id,
            request_id: uuid::Uuid::new_v4(),
            fingerprint: [0; 32],
            user_id: UserId::from("user"),
            device_id: "device".to_owned(),
        };
        let admission = DocumentUpload::admit(&vault.state).await.unwrap();
        let prepared = admission
            .prepare_operation(
                PendingOperation::Create {
                    path: "queued.md".to_owned(),
                    snapshot: STANDARD.encode("buffered"),
                },
                64,
                &mutation,
            )
            .await
            .unwrap();
        let mut pending = Box::pin(mutation.commit(&vault.state, vault.vault.clone(), prepared));
        assert!(pending.as_mut().now_or_never().is_none());
        assert_eq!(slots.available_permits(), capacity - 1);

        if cancel {
            drop(pending);
            writer.rollback().await.unwrap();
            assert!(vault.current_doc(document_id).await.is_none());
        } else {
            writer.rollback().await.unwrap();
            accepted(pending.await.unwrap());
            assert_eq!(vault.latest_content(document_id).await, b"buffered");
        }
        assert_eq!(slots.available_permits(), capacity);
    }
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
    let original = tx
        .get_document_content(&document, base.content_version)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(original, b"base");
    assert_eq!(tx.get_latest_event_id().await.unwrap(), 2);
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
        let (acknowledged, ack_tag) = accepted(retry.send(&reopened, &vault.vault).await.unwrap());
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
        .execute(&mut **tx.raw_tx_for_test())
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
        .execute(&mut **tx.raw_tx_for_test())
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

#[tokio::test]
async fn conflicting_request_id_reuse_in_commit_rolls_back_and_unblocks_next_writer() {
    let vault = TestVault::new().await;
    let doc = uuid::Uuid::new_v4();
    let create = snapshot(doc, None, "a.md", "original");
    let request_id = create.request_id;
    let (base, _) = accepted(vault.send(create).await);

    let conflicting = DocumentMutation {
        document_id: doc,
        request_id,
        fingerprint: [0xff; 32],
        user_id: UserId::from("user"),
        device_id: "device".to_owned(),
    };
    let admission = DocumentUpload::admit(&vault.state).await.unwrap();
    let prepared = admission
        .prepare_operation(
            PendingOperation::Create {
                path: "a.md".to_owned(),
                snapshot: STANDARD.encode("different"),
            },
            64,
            &conflicting,
        )
        .await
        .unwrap();

    assert!(matches!(
        conflicting
            .commit(&vault.state, vault.vault.clone(), prepared)
            .await,
        Err(SyncServerError::ClientError(_))
    ));

    let (next, _) = accepted(
        vault
            .send(snapshot(doc, Some(base.version), "a.md", "after-error"))
            .await,
    );
    assert_eq!(next.version, base.version + 1);
    assert_eq!(vault.latest_content(doc).await, b"after-error");
}

#[test]
fn fingerprint_operation_matches_raw_put_document_serialization() {
    let document_id = uuid::Uuid::new_v4();
    let request_id = uuid::Uuid::new_v4();
    let cases = [
        PutDocument {
            request_id,
            parent_version_id: None,
            path: Some("note.md".to_owned()),
            content: Some(PushContent::Snapshot(STANDARD.encode("hello"))),
        },
        PutDocument {
            request_id,
            parent_version_id: Some(3),
            path: Some("note.md".to_owned()),
            content: Some(PushContent::Snapshot(STANDARD.encode("world"))),
        },
        PutDocument {
            request_id,
            parent_version_id: Some(3),
            path: Some("note.md".to_owned()),
            content: Some(PushContent::Diff(vec![
                NumberOrText::Number(2),
                NumberOrText::Text("!".to_owned()),
            ])),
        },
        PutDocument {
            request_id,
            parent_version_id: Some(3),
            path: Some("renamed.md".to_owned()),
            content: None,
        },
        PutDocument {
            request_id,
            parent_version_id: Some(3),
            path: None,
            content: None,
        },
    ];

    for push in cases {
        let mut expected_digest = digest_io::IoWrapper(Sha256::new());
        serde_json::to_writer(&mut expected_digest, &("document", document_id, &push)).unwrap();
        let expected: [u8; 32] = expected_digest.0.finalize().into();

        let (parsed_req_id, operation) = ParsedOperation::parse(push).unwrap();
        let actual = fingerprint_operation(document_id, parsed_req_id, &operation).unwrap();
        assert_eq!(actual, expected);
    }
}
