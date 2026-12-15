use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use reconcile_text::{EditedText, NumberOrText};

use super::*;
use crate::{
    config::DatabaseConfig,
    vault::document::VaultSnapshot,
    vault::ids::{UserId, VaultId},
};

struct Push {
    document_id: DocumentId,
    body: PutDocument,
    user_id: UserId,
    device_id: DeviceId,
}

impl Push {
    async fn send_at(
        mut self,
        vault: &TestVault,
        checkpoint: &str,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        self.body.base_state_tag = checkpoint.to_owned();
        vault
            .send_document(self.document_id, self.user_id, self.device_id, self.body)
            .await
    }

    async fn send_at_head(
        self,
        vault: &TestVault,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        let head = vault
            .database
            .create_readonly_transaction(&vault.vault)
            .await?
            .queries()
            .get_vault_head()
            .await?;
        self.send_at(vault, &head.state_tag).await
    }
}

struct TestVault {
    directory: tempfile::TempDir,
    database: Database,
    vault: VaultId,
    upload_slots: Arc<tokio::sync::Semaphore>,
    shutdown: ShutdownCoordinator,
    hubs: VaultHubs,
    max_body_bytes: usize,
}

impl TestVault {
    async fn new() -> Self {
        Self::open(tempfile::tempdir().unwrap()).await
    }

    async fn reopen(self) -> Self {
        drop(self.database);
        Self::open(self.directory).await
    }

    async fn open(directory: tempfile::TempDir) -> Self {
        let database = Database::try_new(&DatabaseConfig {
            databases_directory_path: directory.path().to_owned(),
            ..Default::default()
        })
        .await
        .unwrap();
        Self {
            directory,
            database,
            vault: VaultId::parse("test").unwrap(),
            upload_slots: Arc::new(tokio::sync::Semaphore::new(4)),
            shutdown: ShutdownCoordinator::new(),
            hubs: VaultHubs::new(4),
            max_body_bytes: 8 * 1024 * 1024,
        }
    }

    fn writer(&self) -> DocumentWriter<'_> {
        DocumentWriter {
            database: &self.database,
            shutdown: &self.shutdown,
            max_body_bytes: self.max_body_bytes,
            hubs: &self.hubs,
        }
    }

    async fn send_document(
        &self,
        document_id: DocumentId,
        user_id: UserId,
        device_id: String,
        push: PutDocument,
    ) -> Result<DocumentUpdateResponse, SyncServerError> {
        let permit = self.upload_slots.clone().acquire_owned().await.unwrap();
        let upload = Upload::parse(push, document_id, user_id, device_id, permit)?;
        self.writer()
            .apply_document_update(self.vault.clone(), upload)
            .await
    }

    async fn send_at_head(&self, push: Push) -> DocumentUpdateResponse {
        push.send_at_head(self).await.unwrap()
    }

    async fn current_doc(&self, document: DocumentId) -> Option<VaultDocument> {
        let mut tx = self
            .database
            .create_readonly_transaction(&self.vault)
            .await
            .unwrap();
        tx.queries().get_current_document(&document).await.unwrap()
    }

    async fn latest_content(&self, document: DocumentId) -> Vec<u8> {
        let mut tx = self
            .database
            .create_readonly_transaction(&self.vault)
            .await
            .unwrap();
        let doc = tx
            .queries()
            .get_current_document(&document)
            .await
            .unwrap()
            .unwrap();
        tx.queries()
            .get_document_content(&document, doc.content_version)
            .await
            .unwrap()
            .unwrap()
    }

    async fn snapshot(&self) -> VaultSnapshot {
        let mut tx = self
            .database
            .create_readonly_transaction(&self.vault)
            .await
            .unwrap();
        tx.queries().get_vault_snapshot().await.unwrap()
    }
}

fn push(
    document_id: DocumentId,
    parent_version_id: Option<VaultUpdateId>,
    path: Option<&str>,
    content: Option<PushContent>,
) -> Push {
    Push {
        document_id,
        user_id: UserId::from("user"),
        device_id: "device".to_owned(),
        body: PutDocument {
            request_id: uuid::Uuid::new_v4(),
            base_state_tag: crate::storage::EMPTY_STATE_TAG.into(),
            parent_version_id,
            path: path.map(str::to_owned),
            content,
        },
    }
}

fn snapshot(
    document_id: DocumentId,
    parent: Option<VaultUpdateId>,
    path: &str,
    text: &str,
) -> Push {
    push(
        document_id,
        parent,
        Some(path),
        Some(PushContent::Snapshot(STANDARD.encode(text))),
    )
}
fn rename(document_id: DocumentId, parent: VaultUpdateId, path: &str) -> Push {
    push(document_id, Some(parent), Some(path), None)
}
fn delete(document_id: DocumentId, parent: VaultUpdateId) -> Push {
    push(document_id, Some(parent), None, None)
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
    vault.max_body_bytes = 1024 * 1024;
    let document = uuid::Uuid::new_v4();
    let (base, _) = accepted(
        vault
            .send_at_head(snapshot(document, None, "a.md", "x"))
            .await,
    );
    let mut edit = snapshot(document, Some(base.version), "a.md", "");
    let request_id = edit.body.request_id;
    edit.body.content = Some(PushContent::Diff(vec![
        NumberOrText::Number(1),
        NumberOrText::Text("x".repeat(1024 * 1024)),
    ]));
    assert!(matches!(
        edit.send_at_head(&vault).await,
        Err(e) if e.kind == ErrorKind::ClientError
    ));
    let mut edit = snapshot(document, Some(base.version), "a.md", "");
    edit.body.request_id = request_id;
    let value = vec!["x"; 10_001];
    edit.body.content =
        Some(serde_json::from_value(serde_json::json!({"type": "Diff", "value": value})).unwrap());
    let (head, _) = accepted(vault.send_at_head(edit).await);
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
        "baseStateTag": "0:empty",
        "parentVersionId": null,
        "path": "bin.dat",
        "content": { "type": "Snapshot", "value": STANDARD.encode(content) },
    }))
    .unwrap();
    let (base, _) = accepted(
        vault
            .send_document(document, UserId::from("user"), "device".to_owned(), request)
            .await
            .unwrap(),
    );
    assert_eq!(vault.latest_content(document).await, content);
    assert_eq!(base.path, "bin.dat");

    let invalid: PutDocument = serde_json::from_value(serde_json::json!({
        "requestId": uuid::Uuid::new_v4(),
        "baseStateTag": vault.snapshot().await.state_tag,
        "parentVersionId": base.version,
        "path": "bin.dat",
        "content": { "type": "Snapshot", "value": "not base64!" },
    }))
    .unwrap();
    assert!(matches!(
        vault
            .send_document(document, UserId::from("user"), "device".to_owned(), invalid,)
            .await,
        Err(e) if e.kind == ErrorKind::ClientError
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
    let slots = &vault.upload_slots;
    let capacity = slots.available_permits();
    for cancel in [true, false] {
        let writer = vault
            .database
            .create_write_transaction(&vault.vault)
            .await
            .unwrap();
        let document_id = DocumentId::new_v4();
        let permit = slots.clone().acquire_owned().await.unwrap();
        let push = snapshot(document_id, None, "queued.md", "buffered");
        let upload =
            Upload::parse(push.body, document_id, push.user_id, push.device_id, permit).unwrap();
        let mut tx = vault
            .database
            .create_readonly_transaction(&vault.vault)
            .await
            .unwrap();
        let Precondition::Ready(checked) = upload.check_preconditions(tx.queries()).await.unwrap()
        else {
            panic!("fresh document should be ready to create");
        };
        let prepared = checked.prepare(tx, 64).await.unwrap();
        let mut pending = Box::pin(vault.writer().commit(vault.vault.clone(), prepared));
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
    let request_id = create.body.request_id;
    let (base, _) = accepted(vault.send_at_head(create).await);
    let writer = vault
        .database
        .create_write_transaction(&vault.vault)
        .await
        .unwrap();

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        let mut retry = snapshot(document, None, "base.md", "base");
        retry.body.request_id = request_id;
        assert_eq!(
            accepted(vault.send_at_head(retry).await).0.version,
            base.version
        );
        assert!(matches!(
            vault
                .send_at_head(snapshot(document, None, "base.md", "stale"))
                .await,
            DocumentUpdateResponse::Conflict { head_event_id } if head_event_id == base.version
        ));
        let mut invalid = snapshot(document, Some(base.version), "base.md", "");
        invalid.body.content = Some(PushContent::Snapshot("invalid base64".to_owned()));
        assert!(matches!(
            invalid.send_at_head(&vault).await,
            Err(e) if e.kind == ErrorKind::ClientError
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
    let (base, checkpoint) = accepted(
        vault
            .send_at_head(snapshot(document, None, "doc.md", "base"))
            .await,
    );
    let (left, right) = tokio::join!(
        snapshot(document, Some(base.version), "doc.md", "left").send_at(&vault, &checkpoint),
        snapshot(document, Some(base.version), "doc.md", "right").send_at(&vault, &checkpoint),
    );
    let (winner, head_event_id) = match (left.unwrap(), right.unwrap()) {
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
        .database
        .create_readonly_transaction(&vault.vault)
        .await
        .unwrap();
    let original = tx
        .queries()
        .get_document_content(&document, base.content_version)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(original, b"base");
    assert_eq!(tx.queries().get_latest_event_id().await.unwrap(), 2);
}

#[tokio::test]
async fn acknowledgements_survive_reopening_and_support_rename_and_delete() {
    let vault = TestVault::new().await;
    let document = uuid::Uuid::new_v4();
    let create = snapshot(document, None, "a.md", "created");
    let create_id = create.body.request_id;
    let (base, base_tag) = accepted(vault.send_at_head(create).await);

    let update = snapshot(document, Some(base.version), "a.md", "updated");
    let update_id = update.body.request_id;
    let (updated, updated_tag) = accepted(vault.send_at_head(update).await);

    // Case-only rename keeps contentVersion unchanged.
    let rename_req = rename(document, updated.version, "A.md");
    let rename_id = rename_req.body.request_id;
    let (renamed, rename_tag) = accepted(vault.send_at_head(rename_req).await);
    assert_eq!(renamed.path, "A.md");
    assert_eq!(renamed.version, updated.version + 1);
    assert_eq!(renamed.content_version, updated.content_version);

    let reopened = vault.reopen().await;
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
        retry.body.request_id = request_id;
        retry.device_id = "new-session-after-restart".to_owned();
        let (acknowledged, ack_tag) = accepted(retry.send_at_head(&reopened).await.unwrap());
        assert_eq!(
            serde_json::to_value(acknowledged).unwrap(),
            serde_json::to_value(original).unwrap()
        );
        assert_eq!(&ack_tag, tag);
    }

    // Replay of latest rename returns Accepted with exact tag.
    let mut rename_retry = rename(document, updated.version, "A.md");
    rename_retry.body.request_id = rename_id;
    let (ack_rename, ack_rename_tag) =
        accepted(rename_retry.send_at_head(&reopened).await.unwrap());
    assert_eq!(ack_rename.version, renamed.version);
    assert_eq!(ack_rename_tag, rename_tag);

    // Delete and replay delete.
    let del = delete(document, renamed.version);
    let del_id = del.body.request_id;
    let DocumentUpdateResponse::Deleted {
        document_id,
        vault_update_id,
        state_tag,
    } = del.send_at_head(&reopened).await.unwrap()
    else {
        panic!("expected Deleted");
    };
    assert_eq!(document_id, document);
    assert_eq!(vault_update_id, renamed.version + 1);

    let mut del_retry = delete(document, renamed.version);
    del_retry.body.request_id = del_id;
    let retry_resp = del_retry.send_at_head(&reopened).await.unwrap();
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
    old_rename_retry.body.request_id = rename_id;
    assert!(matches!(
        old_rename_retry.send_at_head(&reopened).await.unwrap(),
        DocumentUpdateResponse::Conflict { head_event_id } if head_event_id == vault_update_id
    ));

    // Reusing a request ID with different document or payload is rejected.
    let mut reused = snapshot(uuid::Uuid::new_v4(), None, "a.md", "created");
    reused.body.request_id = create_id;
    assert!(matches!(
        reused.send_at_head(&reopened).await,
        Err(e) if e.kind == ErrorKind::ClientError
    ));

    for mut changed_payload in [
        snapshot(document, None, "a.md", "different content"),
        snapshot(document, None, "b.md", "created"),
        snapshot(document, Some(1), "a.md", "created"),
    ] {
        changed_payload.body.request_id = create_id;
        assert!(matches!(
            changed_payload.send_at_head(&reopened).await,
            Err(e) if e.kind == ErrorKind::ClientError
        ));
    }

    let snap = reopened.snapshot().await;
    assert_eq!(snap.head_event_id, vault_update_id);
    assert!(snap.documents.is_empty());
}

#[tokio::test]
async fn concurrent_retries_return_the_same_acknowledgement_and_append_one_event() {
    let vault = TestVault::new().await;
    let document = uuid::Uuid::new_v4();
    let original = snapshot(document, None, "c.md", "created");
    let request_id = original.body.request_id;
    let mut retry = snapshot(document, None, "c.md", "created");
    retry.body.request_id = request_id;
    retry.device_id = "reconnected-device".to_owned();

    let (left, right) = tokio::join!(vault.send_at_head(original), vault.send_at_head(retry));
    assert_eq!(
        serde_json::to_value(left).unwrap(),
        serde_json::to_value(right).unwrap()
    );
    let snap = vault.snapshot().await;
    assert_eq!(snap.head_event_id, 1);
    assert_eq!(snap.documents.len(), 1);
}

#[tokio::test]
async fn failed_normalized_event_write_rolls_back_and_allows_retrying_the_request() {
    let vault = TestVault::new().await;
    let mut tx = vault
        .database
        .create_write_transaction(&vault.vault)
        .await
        .unwrap();
    sqlx::query("CREATE TRIGGER reject_event BEFORE INSERT ON documents BEGIN SELECT RAISE(ABORT, 'simulated event write failure'); END")
        .execute(tx.connection())
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let document = uuid::Uuid::new_v4();
    let request = snapshot(document, None, "c.md", "created");
    let request_id = request.body.request_id;
    assert!(request.send_at_head(&vault).await.is_err());
    assert!(vault.current_doc(document).await.is_none());

    let snap = vault.snapshot().await;
    assert_eq!(snap.head_event_id, 0);
    assert!(snap.documents.is_empty());

    let mut tx = vault
        .database
        .create_write_transaction(&vault.vault)
        .await
        .unwrap();
    sqlx::query("DROP TRIGGER reject_event")
        .execute(tx.connection())
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let mut retry = snapshot(document, None, "c.md", "created");
    retry.body.request_id = request_id;
    let (doc, _) = accepted(vault.send_at_head(retry).await);
    assert_eq!(doc.version, 1);
    let snap = vault.snapshot().await;
    assert_eq!(snap.head_event_id, 1);
    assert_eq!(snap.documents.len(), 1);
}

#[tokio::test]
async fn transport_diffs_reconstruct_exact_snapshots_after_rename_and_reject_invalid_bases() {
    let vault = TestVault::new().await;
    let document = uuid::Uuid::new_v4();
    let original = "Hello world 🌍";
    let desired = "Hi beautiful world 🌍";
    let (base, _) = accepted(
        vault
            .send_at_head(snapshot(document, None, "a.md", original))
            .await,
    );
    let (renamed, _) = accepted(
        vault
            .send_at_head(rename(document, base.version, "b.md"))
            .await,
    );
    assert_eq!(renamed.content_version, base.content_version);

    // Diff against renamed document uses current.content_version for parent bytes.
    let mut update = snapshot(document, Some(renamed.version), "b.md", "");
    update.body.content = Some(PushContent::Diff(
        EditedText::from_strings(original, &desired.into())
            .to_diff()
            .unwrap(),
    ));
    let (updated, _) = accepted(vault.send_at_head(update).await);
    assert_eq!(vault.latest_content(document).await, desired.as_bytes());
    assert_eq!(updated.content_version, updated.version);

    for invalid_length in [i64::MIN, i64::MAX] {
        let mut malformed = snapshot(document, Some(updated.version), "b.md", "");
        malformed.body.content = Some(PushContent::Diff(vec![NumberOrText::Number(
            invalid_length,
        )]));
        assert!(matches!(
            malformed.send_at_head(&vault).await,
            Err(e) if e.kind == ErrorKind::ClientError
        ));
    }
    assert_eq!(
        vault.current_doc(document).await.unwrap().version,
        updated.version
    );

    let (another, _) = accepted(
        vault
            .send_at_head(snapshot(
                uuid::Uuid::new_v4(),
                None,
                "other.md",
                "another document",
            ))
            .await,
    );
    let mut foreign_base = snapshot(document, Some(another.version), "b.md", "");
    foreign_base.body.content = Some(PushContent::Diff(vec![]));
    assert!(matches!(
        vault.send_at_head(foreign_base).await,
        DocumentUpdateResponse::Conflict { head_event_id }
            if head_event_id == another.version
    ));

    let binary_document = uuid::Uuid::new_v4();
    let mut binary = snapshot(binary_document, None, "b.bin", "");
    binary.body.content = Some(PushContent::Snapshot(STANDARD.encode([0xff])));
    let (binary_base, _) = accepted(vault.send_at_head(binary).await);
    let mut invalid_text = snapshot(binary_document, Some(binary_base.version), "b.bin", "");
    invalid_text.body.content = Some(PushContent::Diff(vec![]));
    assert!(matches!(
        invalid_text.send_at_head(&vault).await,
        Err(e) if e.kind == ErrorKind::ClientError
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
    let (a, _) = accepted(
        vault
            .send_at_head(snapshot(doc_a, None, "Notes/a.md", "a"))
            .await,
    );

    // Colliding path (exact, case-alias, and file-under-file) returns Conflict, not 400.
    for colliding in [
        "Notes/a.md",
        "notes/A.md",
        "Notes/a.md/child.md",
        "notes/b.md",
    ] {
        assert!(matches!(
            vault.send_at_head(snapshot(doc_b, None, colliding, "b")).await,
            DocumentUpdateResponse::Conflict { head_event_id } if head_event_id == a.version
        ));
    }

    // Invalid operation shapes return ClientError.
    for bad in [
        push(doc_b, None, None, None),
        push(
            doc_a,
            Some(a.version),
            None,
            Some(PushContent::Snapshot(String::new())),
        ),
        push(doc_b, None, Some("ok.md"), None),
        push(doc_b, None, Some("ok.md"), Some(PushContent::Diff(vec![]))),
        snapshot(doc_b, None, "../escape.md", "bad"),
    ] {
        assert!(matches!(
            bad.send_at_head(&vault).await,
            Err(e) if e.kind == ErrorKind::ClientError
        ));
    }
}

#[tokio::test]
async fn conflicting_request_id_reuse_in_commit_rolls_back_and_unblocks_next_writer() {
    let vault = TestVault::new().await;
    let doc = uuid::Uuid::new_v4();
    let create = snapshot(doc, None, "a.md", "original");
    let request_id = create.body.request_id;
    let permit = vault.upload_slots.clone().acquire_owned().await.unwrap();
    let mut retry = snapshot(doc, None, "a.md", "different");
    retry.body.request_id = request_id;
    let upload = Upload::parse(retry.body, doc, retry.user_id, retry.device_id, permit).unwrap();
    let mut tx = vault
        .database
        .create_readonly_transaction(&vault.vault)
        .await
        .unwrap();
    let Precondition::Ready(checked) = upload.check_preconditions(tx.queries()).await.unwrap()
    else {
        panic!("fresh document should be ready to create");
    };
    let prepared = checked.prepare(tx, 64).await.unwrap();
    let (base, _) = accepted(vault.send_at_head(create).await);
    assert!(matches!(
        vault
            .writer()
            .commit(vault.vault.clone(), prepared)
            .await,
        Err(e) if e.kind == ErrorKind::ClientError
    ));

    let (next, _) = accepted(
        vault
            .send_at_head(snapshot(doc, Some(base.version), "a.md", "after-error"))
            .await,
    );
    assert_eq!(next.version, base.version + 1);
    assert_eq!(vault.latest_content(doc).await, b"after-error");
}
