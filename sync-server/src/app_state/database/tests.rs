use super::*;
use crate::vault::{
    ids::{DocumentId, UserId},
    portable_path::path_sort_key,
};
use models::StoredDocumentVersion;

fn config(directory: &tempfile::TempDir) -> DatabaseConfig {
    DatabaseConfig {
        databases_directory_path: directory.path().to_owned(),
        ..Default::default()
    }
}

fn vault(name: &str) -> VaultId {
    VaultId::parse(name).unwrap()
}

async fn insert_document(
    database: &Database,
    vault: &VaultId,
    document_id: DocumentId,
    path: &str,
    content: &[u8],
) -> (AllocatedEvent, StoredDocumentVersion) {
    let mut tx = database.create_write_transaction(vault).await.unwrap();
    let request_id = uuid::Uuid::new_v4();
    let event = tx.allocate_event(request_id, b"test").await.unwrap();
    let version = StoredDocumentVersion {
        vault_update_id: event.event_id,
        document_id,
        updated_date: time::OffsetDateTime::now_utc(),
        content: content.to_vec(),
        user_id: UserId::from("user"),
        device_id: "device".to_owned(),
    };
    tx.insert_document_version(&version).await.unwrap();
    tx.upsert_current_document(
        &document_id,
        path,
        &path_sort_key(path),
        event.event_id,
        event.event_id,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    (event, version)
}

async fn latest_content(
    database: &Database,
    vault: &VaultId,
    document: &DocumentId,
) -> Option<Vec<u8>> {
    let mut tx = database.create_readonly_transaction(vault).await.unwrap();
    let doc = Database::get_current_document(&mut tx, document)
        .await
        .unwrap()?;
    Database::get_document_content(&mut tx, document, doc.content_version)
        .await
        .unwrap()
}

async fn open_raw_pool(config: &DatabaseConfig, vault: &VaultId) -> Pool<Sqlite> {
    SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(Database::get_database_path(config, vault))
                .create_if_missing(true)
                .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal),
        )
        .await
        .unwrap()
}

#[tokio::test]
async fn unicode_vaults_remain_isolated_after_reopening() {
    let directory = tempfile::tempdir().unwrap();
    let config = config(&directory);
    let database = Database::try_new(&config).await.unwrap();
    let document = uuid::Uuid::new_v4();
    let names = ["café", "cafe\u{301}", "σ", "ς"];

    for name in names {
        let v = vault(name);
        assert!(latest_content(&database, &v, &document).await.is_none());
        insert_document(&database, &v, document, "note.md", name.as_bytes()).await;
    }

    let reopened = Database::try_new(&config).await.unwrap();
    for name in names {
        let content = latest_content(&reopened, &vault(name), &document)
            .await
            .unwrap();
        assert_eq!(content, name.as_bytes());
    }
}

#[tokio::test]
async fn schema_init_preserves_requests_and_content_on_reopen() {
    let directory = tempfile::tempdir().unwrap();
    let config = config(&directory);
    let database = Database::try_new(&config).await.unwrap();
    let v = vault("initialization");
    let doc = uuid::Uuid::new_v4();
    let (event, version) = insert_document(&database, &v, doc, "only.md", b"only copy").await;
    drop(database);

    let reopened = Database::try_new(&config).await.unwrap();
    assert_eq!(
        latest_content(&reopened, &v, &doc).await.unwrap(),
        version.content
    );
    let mut tx = reopened.create_readonly_transaction(&v).await.unwrap();
    let snapshot = Database::get_vault_snapshot(&mut tx).await.unwrap();
    assert_eq!(snapshot.head_event_id, event.event_id);
    assert_eq!(snapshot.state_tag, event.state_tag);
    assert_eq!(snapshot.documents.len(), 1);
    assert_eq!(snapshot.documents[0].path, "only.md");
}

#[tokio::test]
async fn snapshot_returns_current_documents_and_byte_lengths() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let v = vault("snapshot");
    let text_id = uuid::Uuid::new_v4();
    let binary_id = uuid::Uuid::new_v4();
    let deleted_id = uuid::Uuid::new_v4();

    insert_document(&database, &v, text_id, "text.md", b"old").await;
    let (_, binary) =
        insert_document(&database, &v, binary_id, "binary.dat", &[0, 255, 0, 128]).await;
    let (_, text) = insert_document(&database, &v, text_id, "text.md", "café 🌍".as_bytes()).await;
    insert_document(&database, &v, deleted_id, "gone.md", b"deleted").await;

    let mut tx = database.create_write_transaction(&v).await.unwrap();
    tx.delete_current_document(&deleted_id).await.unwrap();
    let head = tx
        .allocate_event(uuid::Uuid::new_v4(), b"delete")
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let mut tx = database.create_readonly_transaction(&v).await.unwrap();
    let snapshot = Database::get_vault_snapshot(&mut tx).await.unwrap();
    assert_eq!(snapshot.head_event_id, head.event_id);
    assert_eq!(snapshot.state_tag, head.state_tag);
    assert_eq!(snapshot.documents.len(), 2);
    assert_eq!(snapshot.documents[0].document_id, binary_id);
    assert_eq!(snapshot.documents[0].path, "binary.dat");
    assert_eq!(snapshot.documents[0].content_size, binary.content.len());
    assert_eq!(snapshot.documents[1].document_id, text_id);
    assert_eq!(snapshot.documents[1].path, "text.md");
    assert_eq!(snapshot.documents[1].content_size, text.content.len());
}

#[tokio::test]
async fn opening_a_locked_vault_does_not_block_unrelated_vaults() {
    let directory = tempfile::tempdir().unwrap();
    let config = config(&directory);
    let database = Database::try_new(&config).await.unwrap();
    let other_vault = vault("other");
    let (_, saved) = insert_document(
        &database,
        &other_vault,
        uuid::Uuid::new_v4(),
        "s.md",
        b"saved",
    )
    .await;
    let locked = vault("locked-opening");
    let external = open_raw_pool(&config, &locked).await;
    let transaction = external.begin_with("BEGIN IMMEDIATE").await.unwrap();

    let opening_database = database.clone();
    let opening_vault = locked.clone();
    let opening =
        tokio::spawn(async move { opening_database.get_vault_pool(&opening_vault).await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    let opening_is_blocked = !opening.is_finished();
    let other = tokio::time::timeout(Duration::from_millis(300), async {
        let mut tx = database.create_readonly_transaction(&other_vault).await?;
        Database::get_vault_snapshot(&mut tx).await
    })
    .await;

    transaction.rollback().await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), opening)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    external.close().await;
    assert!(
        opening_is_blocked,
        "the test must exercise an in-progress database open"
    );
    assert_eq!(
        other
            .expect("a blocked database open must not lock every vault")
            .unwrap()
            .head_event_id,
        saved.vault_update_id
    );
}

#[tokio::test]
async fn concurrent_vault_opens_share_a_pool_and_cancelled_opens_can_retry() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = config(&directory);
    config.max_connections_per_vault = 1;
    let database = Database::try_new(&config).await.unwrap();
    let v = vault("cancelled-opening");
    let external = open_raw_pool(&config, &v).await;
    let transaction = external.begin_with("BEGIN IMMEDIATE").await.unwrap();

    let opener = database.clone();
    let name = v.clone();
    let cancelled = tokio::spawn(async move { opener.get_vault_pool(&name).await });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!cancelled.is_finished());
    cancelled.abort();
    assert!(cancelled.await.unwrap_err().is_cancelled());
    Database::evict_drained_pools(&database.pools);
    assert!(!database.pools.lock().unwrap().contains_key(&v));
    transaction.rollback().await.unwrap();

    let mut tasks = tokio::task::JoinSet::new();
    for _ in 0..8 {
        let database = database.clone();
        let v = v.clone();
        tasks.spawn(async move { database.get_vault_pool(&v).await.unwrap() });
    }
    let mut pools = Vec::with_capacity(8);
    while let Some(pool) = tokio::time::timeout(Duration::from_secs(5), tasks.join_next())
        .await
        .unwrap()
    {
        pools.push(pool.unwrap());
    }

    assert_eq!(pools[0].pool.options().get_max_connections(), 1);
    for pool in &pools[1..] {
        assert!(
            Arc::ptr_eq(&pools[0], pool),
            "all callers must share a single per-vault pool"
        );
    }
    external.close().await;
}

#[tokio::test]
async fn eviction_releases_drained_pools_and_preserves_active_vaults() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let idle = vault("idle");
    let active = vault("active");
    let id = uuid::Uuid::new_v4();
    insert_document(&database, &idle, id, "saved.md", b"saved").await;
    let active_write = database.create_write_transaction(&active).await.unwrap();
    let idle_pool = database.get_vault_pool(&idle).await.unwrap();
    // Drain connections immediately to exercise the state after SQLx's idle timeout.
    while idle_pool.pool.size() > 0 {
        idle_pool
            .pool
            .acquire()
            .await
            .unwrap()
            .close()
            .await
            .unwrap();
    }
    Database::evict_drained_pools(&database.pools);
    assert!(
        database.pools.lock().unwrap().contains_key(&idle),
        "a caller still holds the pool"
    );
    let old = Arc::downgrade(&idle_pool);
    drop(idle_pool);

    Database::evict_drained_pools(&database.pools);
    assert!(old.upgrade().is_none());
    assert!(!database.pools.lock().unwrap().contains_key(&idle));
    assert!(database.pools.lock().unwrap().contains_key(&active));
    assert_eq!(
        latest_content(&database, &idle, &id).await.unwrap(),
        b"saved"
    );
    active_write.commit().await.unwrap();
}

#[tokio::test]
async fn one_corrupt_vault_does_not_prevent_startup_or_healthy_vault_access() {
    let directory = tempfile::tempdir().unwrap();
    let config = config(&directory);
    let broken = vault("broken");
    let bad = Database::get_database_path(&config, &broken);
    tokio::fs::create_dir_all(bad.parent().unwrap())
        .await
        .unwrap();
    tokio::fs::write(&bad, b"not a SQLite database")
        .await
        .unwrap();
    let database = Database::try_new(&config).await.unwrap();
    assert!(database.create_readonly_transaction(&broken).await.is_err());
    assert!(
        !database.pools.lock().unwrap().contains_key(&broken),
        "failed vault opens must not leak empty slots"
    );

    let healthy = vault("healthy");
    let (_, saved) = insert_document(
        &database,
        &healthy,
        uuid::Uuid::new_v4(),
        "safe.md",
        b"safe",
    )
    .await;
    assert_eq!(saved.content, b"safe");
    assert_eq!(
        tokio::fs::read(bad).await.unwrap(),
        b"not a SQLite database"
    );
}

#[tokio::test]
async fn missing_vault_read_stays_empty_across_first_write() {
    const SQLITE_READONLY: &str = "8";
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let v = vault("new");
    let mut empty = database.create_readonly_transaction(&v).await.unwrap();
    let error = sqlx::query("DELETE FROM events")
        .execute(&mut *empty)
        .await
        .unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some(SQLITE_READONLY)
    );

    let doc = uuid::Uuid::new_v4();
    insert_document(&database, &v, doc, "first.md", b"first").await;
    assert_eq!(
        Database::get_vault_head(&mut empty).await.unwrap(),
        (0, EMPTY_STATE_TAG.to_owned())
    );
    drop(empty);
    assert_eq!(latest_content(&database, &v, &doc).await.unwrap(), b"first");
    assert!(
        latest_content(&database, &vault("other"), &doc)
            .await
            .is_none()
    );
}

#[tokio::test]
async fn document_history_pages_descending_and_isolates_documents() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let v = vault("doc-history");
    let doc_a = uuid::Uuid::new_v4();
    let doc_b = uuid::Uuid::new_v4();

    let (_, v1) = insert_document(&database, &v, doc_a, "a.md", b"first").await;
    insert_document(&database, &v, doc_b, "b.md", b"other").await;
    let (_, v2) = insert_document(&database, &v, doc_a, "a.md", b"second").await;
    let (_, v3) = insert_document(&database, &v, doc_a, "a.md", b"third").await;

    let mut tx = database.create_readonly_transaction(&v).await.unwrap();
    let first_page = Database::get_document_history(&mut tx, &doc_a, None, 2)
        .await
        .unwrap();
    assert_eq!(
        first_page
            .iter()
            .map(|entry| entry.vault_update_id)
            .collect::<Vec<_>>(),
        [v3.vault_update_id, v2.vault_update_id]
    );
    assert_eq!(first_page[0].content_size, 5);
    assert_eq!(first_page[1].content_size, 6);

    let second_page = Database::get_document_history(&mut tx, &doc_a, Some(v2.vault_update_id), 2)
        .await
        .unwrap();
    assert_eq!(
        second_page
            .iter()
            .map(|entry| entry.vault_update_id)
            .collect::<Vec<_>>(),
        [v1.vault_update_id]
    );

    let exhausted = Database::get_document_history(&mut tx, &doc_a, Some(v1.vault_update_id), 2)
        .await
        .unwrap();
    assert!(exhausted.is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn startup_succeeds_under_traverse_only_ancestor_directory() {
    use std::os::unix::fs::PermissionsExt as _;

    let directory = tempfile::tempdir().unwrap();
    let restricted = directory.path().join("restricted");
    let data = restricted.join("databases");
    std::fs::create_dir_all(&data).unwrap();
    // Execute-only (traverse-only) permission on ancestor: no read permission.
    std::fs::set_permissions(&restricted, std::fs::Permissions::from_mode(0o111)).unwrap();

    let result = Database::try_new(&DatabaseConfig {
        databases_directory_path: data.join("..").join("databases"),
        ..Default::default()
    })
    .await;

    std::fs::set_permissions(&restricted, std::fs::Permissions::from_mode(0o755)).unwrap();
    result.expect("startup should tolerate traverse-only ancestor directories");
}

#[tokio::test]
async fn explicit_write_transaction_rollback_discards_writes_and_unblocks_next_writer() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let v = vault("rollback");

    let mut tx = database.create_write_transaction(&v).await.unwrap();
    tx.allocate_event(uuid::Uuid::new_v4(), b"aborted")
        .await
        .unwrap();
    tx.rollback().await.unwrap();

    let mut next_tx = database.create_write_transaction(&v).await.unwrap();
    assert_eq!(
        Database::get_latest_event_id(&mut next_tx).await.unwrap(),
        0
    );
    next_tx.rollback().await.unwrap();
}

#[tokio::test]
async fn path_key_unique_constraint_allows_self_case_rename_and_rejects_other_doc_alias() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let v = vault("unique-path-key");
    let doc_a = uuid::Uuid::new_v4();
    let doc_b = uuid::Uuid::new_v4();

    let (event_1, _) = insert_document(&database, &v, doc_a, "note.md", b"v1").await;

    // Same document renaming only case keeps the same path_key and must succeed.
    let mut tx = database.create_write_transaction(&v).await.unwrap();
    let event_2 = tx
        .allocate_event(uuid::Uuid::new_v4(), b"rename")
        .await
        .unwrap();
    tx.upsert_current_document(
        &doc_a,
        "NOTE.md",
        &path_sort_key("NOTE.md"),
        event_2.event_id,
        event_1.event_id,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    // A distinct document inserting a case alias violates UNIQUE(path_key) even if it bypasses neighbor checks.
    let mut tx = database.create_write_transaction(&v).await.unwrap();
    let event_3 = tx
        .allocate_event(uuid::Uuid::new_v4(), b"alias")
        .await
        .unwrap();
    let version = StoredDocumentVersion {
        vault_update_id: event_3.event_id,
        document_id: doc_b,
        updated_date: time::OffsetDateTime::now_utc(),
        content: b"other".to_vec(),
        user_id: UserId::from("user"),
        device_id: "device".to_owned(),
    };
    tx.insert_document_version(&version).await.unwrap();
    let err = tx
        .upsert_current_document(
            &doc_b,
            "Note.md",
            &path_sort_key("Note.md"),
            event_3.event_id,
            event_3.event_id,
        )
        .await
        .expect_err("distinct document with colliding path_key must violate UNIQUE constraint");
    assert!(
        err.to_string().contains("UNIQUE constraint failed"),
        "unexpected error: {err:#}"
    );
    tx.rollback().await.unwrap();
}
