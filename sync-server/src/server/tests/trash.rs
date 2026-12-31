use super::{app, app_state, build_router, request};
use crate::vault::ids::VaultId;
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::Request,
    http::StatusCode,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tower::ServiceExt as _;
use uuid::Uuid;

const LIST: &str = "/vaults/myvault/trash?page_size=1";

fn url(id: Uuid) -> String {
    format!("/vaults/myvault/documents/{id}")
}

async fn update(router: &Router, id: Uuid, body: Value) -> Value {
    let (status, reply) = request(router.clone(), &url(id), "mixed", Some(body)).await;

    assert_eq!(status, StatusCode::OK, "{reply}");
    reply
}

async fn create(router: &Router, id: Uuid, path: &str, content: &str) -> Value {
    let body = json!({
        "requestId": Uuid::new_v4(), "deviceId": "laptop",
        "parentVersionId": null, "baseStateTag": "0:empty",
        "path": path, "content": content
    });

    let (status, reply) = request(router.clone(), &url(id), "admin", Some(body)).await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(reply["type"], "Accepted");
    reply
}

fn change(parent: &Value, path: Option<&str>) -> Value {
    json!({
        "requestId": Uuid::new_v4(), "deviceId": "phone",
        "parentVersionId": parent["document"]["version"],
        "baseStateTag": parent["stateTag"], "path": path
    })
}

fn restore(deletion: &Value, path: &str) -> Value {
    json!({
        "requestId": Uuid::new_v4(), "deviceId": "desktop",
        "parentVersionId": null, "path": path,
        "baseStateTag": deletion["stateTag"],
        "restoreFrom": deletion["vaultUpdateId"]
    })
}

async fn trash(router: &Router) -> Value {
    let (status, reply) = request(router.clone(), LIST, "admin", None).await;

    assert_eq!(status, StatusCode::OK, "{reply}");
    reply
}

#[tokio::test]
async fn trash_checks_access_and_paginates_deletions_across_restart() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let id = Uuid::new_v4();
    let other = Uuid::new_v4();

    assert_eq!(trash(&router).await["documents"], json!([]));

    let original = create(&router, id, "old.md", "hello").await;
    let renamed = update(&router, id, change(&original, Some("new.md"))).await;
    let deletion = change(&renamed, None);
    let deleted = update(&router, id, deletion.clone()).await;
    let empty = create(&router, other, "new.md", "").await;

    update(&router, other, change(&empty, None)).await;
    drop(router);

    let reopened = app(&directory).await;
    let retry = update(&reopened, id, deletion).await;
    let first = trash(&reopened).await;
    let (_, next) = request(
        reopened.clone(),
        &format!("{LIST}&before={}", first["nextBefore"]),
        "admin",
        None,
    )
    .await;

    assert_eq!(retry, deleted);
    assert_eq!(first["retentionDays"], 30);
    assert_eq!(first["totalCount"], 2);
    assert_eq!(first["totalBytes"], 5);
    assert_eq!(first["documents"].as_array().unwrap().len(), 1);
    assert_eq!(first["documents"][0]["documentId"], json!(other));
    assert_eq!(first["nextBefore"], 5);
    assert_eq!(next["totalCount"], 2);
    assert_eq!(next["totalBytes"], 5);
    assert!(next["nextBefore"].is_null());

    let entry = &next["documents"][0];

    assert_eq!(entry["documentId"], json!(id));
    assert_eq!(entry["path"], "new.md");
    assert_eq!(entry["contentVersion"], 1);
    assert_eq!(entry["contentSize"], 5);
    assert_eq!(entry["deletedVersion"], 3);
    assert_eq!(entry["stateTag"], deleted["stateTag"]);
    assert!(entry["deletedDate"].as_str().unwrap().ends_with('Z'));
    assert_eq!(entry["userId"], " Mixed Case ");
    assert_eq!(entry["deviceId"], "phone");

    for (uri, token, expected) in [
        (LIST, "missing", StatusCode::UNAUTHORIZED),
        (LIST, "composed", StatusCode::FORBIDDEN),
        (
            "/vaults/myvault/trash?page_size=0",
            "admin",
            StatusCode::BAD_REQUEST,
        ),
        (
            "/vaults/myvault/trash?page_size=257",
            "admin",
            StatusCode::BAD_REQUEST,
        ),
        (
            "/vaults/myvault/trash?page_size=1&before=-1",
            "admin",
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let (status, _) = request(reopened.clone(), uri, token, None).await;

        assert_eq!(status, expected);
    }

    let (_, elsewhere) = request(reopened, "/vaults/other/trash?page_size=1", "admin", None).await;

    assert_eq!(elsewhere["documents"], json!([]));
}

#[tokio::test]
async fn restore_requires_a_new_id_and_a_free_path_and_cannot_be_replayed_twice() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let id = Uuid::new_v4();
    let original = create(&router, id, "note.md", "old").await;
    let deleted = update(&router, id, change(&original, None)).await;
    let fresh = Uuid::new_v4();

    create(&router, Uuid::new_v4(), "NOTE.md", "new").await;

    let body = restore(&deleted, "other.md");
    let mut stale = body.clone();
    stale["baseStateTag"] = json!("2:restored-branch");

    for (target, attempt) in [
        (id, body.clone()),
        (fresh, restore(&deleted, "note.md")),
        (fresh, restore(&deleted, "NOTE.md/inside.md")),
        (fresh, stale),
    ] {
        let reply = update(&router, target, attempt).await;

        assert_eq!(reply["type"], "Conflict");
        assert_eq!(reply["headEventId"], 3);
    }

    assert_eq!(trash(&router).await["totalCount"], 1);

    let accepted = update(&router, fresh, body.clone()).await;
    drop(router);

    let reopened = app(&directory).await;
    let replay = update(&reopened, fresh, body.clone()).await;
    let second = update(&reopened, Uuid::new_v4(), restore(&deleted, "duplicate.md")).await;

    assert_eq!(accepted["type"], "Accepted");
    assert_eq!(accepted["document"]["path"], "other.md");
    assert_eq!(accepted["document"]["contentVersion"], 4);
    assert_eq!(accepted["document"]["deviceId"], "desktop");
    assert_eq!(accepted, replay);
    assert_eq!(second["type"], "Conflict");
    assert_eq!(trash(&reopened).await["totalCount"], 0);

    let mut reused = body;
    reused["restoreFrom"] = json!(1);

    let (status, _) = request(reopened, &url(fresh), "admin", Some(reused)).await;

    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn restore_requires_metadata_only_and_two_devices_cannot_claim_the_same_entry() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let id = Uuid::new_v4();
    let original = create(&router, id, "empty.md", "").await;
    let deleted = update(&router, id, change(&original, None)).await;

    for (key, value) in [
        ("restoreFrom", json!(0)),
        ("parentVersionId", json!(1)),
        ("path", Value::Null),
        ("content", json!("replacement")),
    ] {
        let mut body = restore(&deleted, "empty.md");
        body[key] = value;

        let (status, _) = request(router.clone(), &url(Uuid::new_v4()), "admin", Some(body)).await;

        assert_eq!(status, StatusCode::BAD_REQUEST, "{key}");
    }

    let (first, second) = tokio::join!(
        update(&router, Uuid::new_v4(), restore(&deleted, "empty.md")),
        update(&router, Uuid::new_v4(), restore(&deleted, "another.md"))
    );

    let mut results = [
        first["type"].as_str().unwrap(),
        second["type"].as_str().unwrap(),
    ];
    results.sort_unstable();

    assert_eq!(results, ["Accepted", "Conflict"]);
    assert_eq!(trash(&router).await["totalCount"], 0);
}

#[tokio::test]
async fn restored_content_remains_downloadable_after_repeated_restores() {
    let directory = tempfile::tempdir().unwrap();
    let state = app_state(&directory).await;
    let router = build_router(state.clone());
    let mut id = Uuid::new_v4();
    let text = "a".repeat(crate::consts::CHUNK_SIZE + 1);
    let mut current = create(&router, id, "note.md", &text).await;

    for _ in 0..2 {
        let deleted = update(&router, id, change(&current, None)).await;
        id = Uuid::new_v4();
        current = update(&router, id, restore(&deleted, "note.md")).await;

        assert_eq!(current["type"], "Accepted");
        assert_eq!(current["document"]["contentSize"], text.len());
        assert_eq!(
            current["document"]["contentHash"],
            hex::encode(Sha256::digest(text.as_bytes()))
        );
    }

    let tag = current["stateTag"].as_str().unwrap();
    let response = router
        .oneshot(
            Request::builder()
                .uri(format!("{}/versions/5/content?baseStateTag={tag}", url(id)))
                .header("authorization", "Bearer admin")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);

    let bytes = to_bytes(response.into_body(), text.len()).await.unwrap();

    assert_eq!(bytes.as_ref(), text.as_bytes());

    let mut tx = state
        .database
        .create_readonly_transaction(&VaultId::parse("myvault").unwrap())
        .await
        .unwrap();
    let source = tx.queries().content_source(&id, 5).await.unwrap().unwrap();

    assert_eq!(source.1, 1);
}

#[tokio::test]
async fn expired_deletions_are_hidden_and_unrestorable_but_keep_content_history() {
    let directory = tempfile::tempdir().unwrap();
    let state = app_state(&directory).await;
    let router = build_router(state.clone());
    let vault = VaultId::parse("myvault").unwrap();
    let id = Uuid::new_v4();
    let original = create(&router, id, "note.md", "hello").await;
    let deleted = update(&router, id, change(&original, None)).await;

    let mut tx = state
        .database
        .create_write_transaction(&vault)
        .await
        .unwrap();
    sqlx::query("UPDATE deleted_documents SET deleted_date = 0")
        .execute(tx.connection())
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let result = update(&router, Uuid::new_v4(), restore(&deleted, "note.md")).await;

    assert_eq!(result["type"], "Conflict");
    assert_eq!(trash(&router).await["totalCount"], 0);

    let mut tx = state
        .database
        .create_readonly_transaction(&vault)
        .await
        .unwrap();
    let content = tx.queries().get_document_content(&id, 1).await.unwrap();

    assert_eq!(content.unwrap(), b"hello");
}

#[tokio::test]
async fn disabling_trash_skips_new_entries_even_when_enabled_again() {
    let directory = tempfile::tempdir().unwrap();
    let mut state = app_state(&directory).await;
    std::sync::Arc::get_mut(&mut state)
        .unwrap()
        .config
        .trash_retention_days = 0;
    let router = build_router(state);
    let id = Uuid::new_v4();
    let original = create(&router, id, "note.md", "hello").await;

    let deleted = update(&router, id, change(&original, None)).await;

    assert_eq!(deleted["type"], "Deleted");
    assert_eq!(trash(&router).await["retentionDays"], 0);
    drop(router);

    let reopened = app(&directory).await;

    assert_eq!(trash(&reopened).await["documents"], json!([]));
}

#[tokio::test]
async fn expiring_alternate_generations_keeps_their_receipts_and_the_live_namesake() {
    let directory = tempfile::tempdir().unwrap();
    let state = app_state(&directory).await;
    let router = build_router(state.clone());
    let vault = VaultId::parse("myvault").unwrap();
    let mut generations = Vec::new();

    for i in 0..9 {
        let id = Uuid::new_v4();
        let value = format!("generation {i}");
        let created = create(&router, id, "note.md", &value).await;
        let remove = change(&created, None);
        let receipt = update(&router, id, remove.clone()).await;

        generations.push((id, value, remove, receipt));
    }

    // Each generation has one create and one delete. Expire generations
    // 0, 2, 4, 6 and 8, then trigger actual cleanup with another deletion.
    let mut tx = state
        .database
        .create_write_transaction(&vault)
        .await
        .unwrap();
    sqlx::query("UPDATE deleted_documents SET deleted_date = 0 WHERE deleted_version % 4 = 2")
        .execute(tx.connection())
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let trigger = Uuid::new_v4();
    let extra = create(&router, trigger, "other.md", "").await;
    update(&router, trigger, change(&extra, None)).await;

    let live = Uuid::new_v4();
    create(&router, live, "note.md", "live").await;
    drop(router);
    drop(state);

    let reopened = app_state(&directory).await;
    let router = build_router(reopened.clone());
    let mut visible = Vec::new();
    let mut page = trash(&router).await;

    loop {
        assert_eq!(page["totalCount"], 5);
        visible.push(page["documents"][0]["deletedVersion"].as_i64().unwrap());

        let Some(before) = page["nextBefore"].as_i64() else {
            break;
        };
        assert!(visible.len() < 5);

        let uri = format!("{LIST}&before={before}");
        let (status, next) = request(router.clone(), &uri, "admin", None).await;

        assert_eq!(status, StatusCode::OK);
        page = next;
    }

    assert_eq!(visible, [20, 16, 12, 8, 4]);

    for (i, (id, value, remove, receipt)) in generations.into_iter().enumerate() {
        let retry = update(&router, id, remove).await;
        let mut tx = reopened
            .database
            .create_readonly_transaction(&vault)
            .await
            .unwrap();
        let bytes = tx
            .queries()
            .get_document_content(&id, i64::try_from(2 * i + 1).unwrap())
            .await
            .unwrap();

        assert_eq!(retry, receipt);
        assert_eq!(bytes.unwrap(), value.as_bytes());
    }

    let mut tx = reopened
        .database
        .create_readonly_transaction(&vault)
        .await
        .unwrap();
    let doc = tx
        .queries()
        .get_current_document(&live)
        .await
        .unwrap()
        .unwrap();

    assert_eq!(doc.path, "note.md");
    assert_eq!(doc.version, 21);
    assert_eq!(tx.queries().get_vault_head().await.unwrap().event_id, 21);
}
