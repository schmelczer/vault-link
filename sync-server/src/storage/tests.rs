use super::*;
use crate::{
    utils::portable_path::path_sort_key,
    vault::{
        document::VaultDocument,
        ids::{DocumentId, UserId},
    },
};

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
) -> (VaultHead, VaultDocument) {
    let mut tx = database.create_write_transaction(vault).await.unwrap();
    let request_id = uuid::Uuid::new_v4();

    let event = tx.allocate_event(request_id, b"test").await.unwrap();

    let doc = VaultDocument {
        document_id,
        path: path.to_owned(),
        version: event.event_id,
        content_version: event.event_id,
        updated_date: time::OffsetDateTime::now_utc(),
        user_id: UserId::from("user"),
        device_id: "device".to_owned(),
        content_size: content.len(),
        content_hash: None,
    };

    tx.insert_document_version(&doc, content).await.unwrap();
    tx.upsert_current_document(&doc, &path_sort_key(path))
        .await
        .unwrap();
    tx.commit().await.unwrap();

    (event, doc)
}

async fn latest_content(
    database: &Database,
    vault: &VaultId,
    document: &DocumentId,
) -> Option<Vec<u8>> {
    let mut tx = database.create_readonly_transaction(vault).await.unwrap();
    let doc = tx.queries().get_current_document(document).await.unwrap()?;

    tx.queries()
        .get_document_content(document, doc.content_version)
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

    drop(database);

    let reopened = Database::try_new(&config).await.unwrap();

    for name in names {
        let content = latest_content(&reopened, &vault(name), &document)
            .await
            .unwrap();

        assert_eq!(content, name.as_bytes());
    }
}

#[tokio::test]
async fn database_lock_survives_clones_and_detached_writes_and_releases_on_drop() {
    let directory = tempfile::tempdir().unwrap();
    let config = config(&directory);

    let first = Database::try_new(&config).await.unwrap();
    let clone = first.clone();
    drop(first);

    let err = Database::try_new(&config).await.unwrap_err();
    assert!(err.to_string().contains("already using"));

    let tx = clone
        .create_write_transaction(&vault("test"))
        .await
        .unwrap();
    drop(clone);

    assert!(Database::try_new(&config).await.is_err());

    tx.rollback().await.unwrap();
    Database::try_new(&config).await.unwrap();
}

#[tokio::test]
async fn schema_init_preserves_requests_and_content_on_reopen() {
    let directory = tempfile::tempdir().unwrap();
    let config = config(&directory);

    let database = Database::try_new(&config).await.unwrap();
    let v = vault("initialization");
    let doc = uuid::Uuid::new_v4();

    let (event, _) = insert_document(&database, &v, doc, "only.md", b"only copy").await;
    drop(database);

    let reopened = Database::try_new(&config).await.unwrap();

    assert_eq!(
        latest_content(&reopened, &v, &doc).await.unwrap(),
        b"only copy"
    );

    let mut tx = reopened.create_readonly_transaction(&v).await.unwrap();
    let head = tx.queries().get_vault_head().await.unwrap();
    let documents = tx.queries().get_current_documents().await.unwrap();

    assert_eq!(head, event);
    assert_eq!(documents.len(), 1);
    assert_eq!(documents[0].path, "only.md");
}

#[tokio::test]
async fn reopened_vault_reads_renamed_path_original_content_and_receipt() {
    let directory = tempfile::tempdir().unwrap();
    let config = config(&directory);

    let database = Database::try_new(&config).await.unwrap();
    let vault = vault("rename");

    let raw = open_raw_pool(&config, &vault).await;

    // Seed a pre-recycle-bin vault and let the server migrate it on reopen.
    let bootstrap = MIGRATOR.iter().next().unwrap().version;
    MIGRATOR.run_to(bootstrap, &raw).await.unwrap();

    sqlx::raw_sql(
        "
        INSERT INTO events VALUES (1, 'first', '00000000-0000-0000-0000-000000000001', X'01'),
                                 (2, 'rename', '00000000-0000-0000-0000-000000000002', X'02');
        INSERT INTO documents(vault_update_id, document_id, updated_date, user_id, device_id, content_size) VALUES (1, '00000000-0000-0000-0000-000000000003',
                                      '2026-12-06T00:00:00Z', 'alice', 'laptop', 2);
        INSERT INTO document_chunks VALUES (1, 0, X'00FF');
        INSERT INTO current_documents VALUES ('00000000-0000-0000-0000-000000000003',
                                              'New.bin', 'NEW.BIN', 2, 1);
    ",
    )
    .execute(&raw)
    .await
    .unwrap();

    raw.close().await;

    let mut tx = database.create_readonly_transaction(&vault).await.unwrap();
    let mut reads = tx.queries();

    let head = reads.get_vault_head().await.unwrap();
    let documents = reads.get_current_documents().await.unwrap();

    assert_eq!(head.state_tag, "2:rename");

    let [doc] = documents.as_slice() else {
        panic!("expected one live document")
    };

    assert_eq!(doc.content_hash, None);
    assert_eq!(
        (
            &*doc.path,
            doc.version,
            doc.content_version,
            doc.content_size
        ),
        ("New.bin", 2, 1, 2)
    );
    assert_eq!(
        reads
            .get_document_content(&doc.document_id, 1)
            .await
            .unwrap()
            .unwrap(),
        [0, 255]
    );

    let (event, fingerprint) = reads
        .find_event_by_request_id(uuid::Uuid::from_u128(1))
        .await
        .unwrap()
        .unwrap();

    assert_eq!(
        (event.state_tag.as_str(), fingerprint.as_slice()),
        ("1:first", &[1][..])
    );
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
    let head = tx
        .allocate_event(uuid::Uuid::new_v4(), b"delete")
        .await
        .unwrap();

    tx.delete_current_document(
        &deleted_id,
        head.event_id,
        &UserId::from("user"),
        "device",
        30,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let mut tx = database.create_readonly_transaction(&v).await.unwrap();
    let current_head = tx.queries().get_vault_head().await.unwrap();
    let documents = tx.queries().get_current_documents().await.unwrap();

    assert_eq!(current_head, head);
    assert_eq!(documents.len(), 2);
    assert_eq!(documents[0].document_id, binary_id);
    assert_eq!(documents[0].path, "binary.dat");
    assert_eq!(documents[0].content_size, binary.content_size);
    assert_eq!(documents[1].document_id, text_id);
    assert_eq!(documents[1].path, "text.md");
    assert_eq!(documents[1].content_size, text.content_size);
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
        tx.queries().get_vault_head().await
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
            .event_id,
        saved.version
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

    assert_eq!(pools[0].connections().options().get_max_connections(), 1);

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
    while idle_pool.connections().size() > 0 {
        idle_pool
            .connections()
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
    let doc = uuid::Uuid::new_v4();

    let (_, saved) = insert_document(&database, &healthy, doc, "safe.md", b"safe").await;

    assert_eq!(saved.content_size, 4);
    assert_eq!(
        latest_content(&database, &healthy, &doc).await.unwrap(),
        b"safe"
    );
    assert_eq!(
        tokio::fs::read(bad).await.unwrap(),
        b"not a SQLite database"
    );
}

#[tokio::test]
async fn try_write_existing_skips_missing_and_busy_vaults() {
    let directory = tempfile::tempdir().unwrap();
    let config = config(&directory);
    let database = Database::try_new(&config).await.unwrap();
    let v = vault("test");

    assert!(database.try_write_existing(&v).await.unwrap().is_none());
    assert!(!Database::get_database_path(&config, &v).exists());

    let writer = database.create_write_transaction(&v).await.unwrap();

    assert!(database.try_write_existing(&v).await.unwrap().is_none());

    writer.rollback().await.unwrap();
    let writer = database.try_write_existing(&v).await.unwrap().unwrap();

    assert!(database.try_write_existing(&v).await.unwrap().is_none());
    writer.rollback().await.unwrap();
}

#[tokio::test]
async fn missing_vault_read_stays_empty_across_first_write() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let v = vault("new");

    let mut empty = database.create_readonly_transaction(&v).await.unwrap();

    let doc = uuid::Uuid::new_v4();
    insert_document(&database, &v, doc, "first.md", b"first").await;

    assert_eq!(
        empty.queries().get_vault_head().await.unwrap(),
        VaultHead::empty()
    );
    assert!(
        empty
            .queries()
            .get_current_documents()
            .await
            .unwrap()
            .is_empty()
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
    let first_page = tx
        .queries()
        .get_document_history(&doc_a, None, 2)
        .await
        .unwrap();

    assert_eq!(
        first_page
            .iter()
            .map(|entry| entry.vault_update_id)
            .collect::<Vec<_>>(),
        [v3.version, v2.version]
    );
    assert_eq!(first_page[0].content_size, 5);
    assert_eq!(first_page[1].content_size, 6);

    let second_page = tx
        .queries()
        .get_document_history(&doc_a, Some(v2.version), 2)
        .await
        .unwrap();

    assert_eq!(
        second_page
            .iter()
            .map(|entry| entry.vault_update_id)
            .collect::<Vec<_>>(),
        [v1.version]
    );

    let exhausted = tx
        .queries()
        .get_document_history(&doc_a, Some(v1.version), 2)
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
        next_tx.queries().get_vault_head().await.unwrap().event_id,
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

    let (_, mut renamed) = insert_document(&database, &v, doc_a, "note.md", b"v1").await;

    // Same document renaming only case keeps the same path_key and must succeed.
    let mut tx = database.create_write_transaction(&v).await.unwrap();
    let event_2 = tx
        .allocate_event(uuid::Uuid::new_v4(), b"rename")
        .await
        .unwrap();
    renamed.path = "NOTE.md".to_owned();
    renamed.version = event_2.event_id;

    tx.upsert_current_document(&renamed, &path_sort_key(&renamed.path))
        .await
        .unwrap();
    tx.commit().await.unwrap();

    // A distinct document inserting a case alias violates UNIQUE(path_key) even if it bypasses neighbor checks.
    let mut tx = database.create_write_transaction(&v).await.unwrap();
    let event_3 = tx
        .allocate_event(uuid::Uuid::new_v4(), b"alias")
        .await
        .unwrap();

    let doc = VaultDocument {
        document_id: doc_b,
        path: "Note.md".to_owned(),
        version: event_3.event_id,
        content_version: event_3.event_id,
        updated_date: time::OffsetDateTime::now_utc(),
        user_id: UserId::from("user"),
        device_id: "device".to_owned(),
        content_size: 5,
        content_hash: None,
    };

    tx.insert_document_version(&doc, &b"other"[..])
        .await
        .unwrap();

    let err = tx
        .upsert_current_document(&doc, &path_sort_key(&doc.path))
        .await
        .expect_err("distinct document with colliding path_key must violate UNIQUE constraint");

    assert!(
        err.to_string().contains("UNIQUE constraint failed"),
        "unexpected error: {err:#}"
    );

    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn chunk_boundaries_preserve_the_final_short_read() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let vault = vault("chunks");
    let id = uuid::Uuid::new_v4();
    let bytes = vec![17; crate::consts::CHUNK_SIZE + 7];

    let (head, _) = insert_document(&database, &vault, id, "large.bin", &bytes).await;
    let mut tx = database.create_readonly_transaction(&vault).await.unwrap();

    for (i, chunk) in bytes.chunks(crate::consts::CHUNK_SIZE).enumerate() {
        assert_eq!(
            tx.queries()
                .content_chunk(head.event_id, i64::try_from(i).unwrap())
                .await
                .unwrap(),
            chunk
        );
    }
}
