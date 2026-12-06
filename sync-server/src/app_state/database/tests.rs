use std::collections::BTreeMap;

use super::*;
use crate::{
    consts::{DEFAULT_EVENTS_PAGE_SIZE, MAX_EVENTS_PAGE_BYTES},
    ids::UserId,
};
use models::{DocumentId, EventBatch, StoredDocumentVersion};

fn config(directory: &tempfile::TempDir) -> DatabaseConfig {
    DatabaseConfig {
        databases_directory_path: directory.path().to_owned(),
        ..Default::default()
    }
}

fn vault(name: &str) -> VaultId {
    VaultId::parse(name).unwrap()
}

async fn insert_content(
    database: &Database,
    vault: &VaultId,
    document_id: DocumentId,
    content: &[u8],
) -> StoredDocumentVersion {
    let mut tx = database.create_write_transaction(vault).await.unwrap();
    let request_id = uuid::Uuid::new_v4();
    let vault_update_id = Database::allocate_event(&mut tx, request_id, b"test")
        .await
        .unwrap()
        .event_id();
    let version = StoredDocumentVersion {
        vault_update_id,
        document_id,
        updated_date: time::OffsetDateTime::now_utc(),
        content: content.to_vec(),
        user_id: UserId::from("user"),
        device_id: "device".to_owned(),
    };
    Database::insert_document_version(&mut tx, &version)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    version
}

async fn latest_content(
    database: &Database,
    vault: &VaultId,
    document: &DocumentId,
) -> Option<Vec<u8>> {
    let mut tx = database.create_readonly_transaction(vault).await.unwrap();
    let meta = Database::get_latest_document_metadata(&mut tx, document)
        .await
        .unwrap()?;
    Database::get_document_content(&mut tx, document, meta.vault_update_id)
        .await
        .unwrap()
}

async fn events_page(
    database: &Database,
    vault: &VaultId,
    after: models::VaultUpdateId,
) -> EventBatch {
    let mut tx = database.create_readonly_transaction(vault).await.unwrap();
    match Database::get_events_after(&mut tx, after, DEFAULT_EVENTS_PAGE_SIZE)
        .await
        .unwrap()
    {
        EventsPage::Ready(batch) => batch,
        EventsPage::CursorAhead { head } => panic!("unexpected cursor ahead: {after} > {head}"),
    }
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
        insert_content(&database, &v, document, name.as_bytes()).await;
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
async fn migrations_preserve_requests_and_content_on_reopen() {
    let directory = tempfile::tempdir().unwrap();
    let config = config(&directory);
    let database = Database::try_new(&config).await.unwrap();
    let v = vault("initialization");
    let doc = uuid::Uuid::new_v4();
    let version = insert_content(&database, &v, doc, b"only copy").await;
    let request_id = events_page(&database, &v, 0).await.events[0].request_id;
    drop(database);

    let reopened = Database::try_new(&config).await.unwrap();
    assert_eq!(
        latest_content(&reopened, &v, &doc).await.unwrap(),
        version.content
    );
    let events = events_page(&reopened, &v, 0).await.events;
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].request_id, request_id);
}

#[tokio::test]
async fn snapshot_returns_latest_referenced_metadata_and_byte_lengths() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let v = vault("snapshot");
    let text_id = uuid::Uuid::new_v4();
    let binary_id = uuid::Uuid::new_v4();
    insert_content(&database, &v, text_id, b"old").await;
    let binary = insert_content(&database, &v, binary_id, &[0, 255, 0, 128]).await;
    let text = insert_content(&database, &v, text_id, "café 🌍".as_bytes()).await;
    insert_content(&database, &v, uuid::Uuid::new_v4(), b"unreferenced").await;

    let mut tx = database.create_write_transaction(&v).await.unwrap();
    let file_manifest_id = Database::allocate_event(&mut tx, uuid::Uuid::new_v4(), b"manifest")
        .await
        .unwrap()
        .event_id();
    let changes: BTreeMap<_, _> = [
        (text_id, Some("text.md".to_owned())),
        (binary_id, Some("binary.dat".to_owned())),
    ]
    .into();
    let directory_changes: BTreeMap<_, _> = [("Empty/Nested".to_owned(), true)].into();
    Database::insert_file_manifest_delta(
        &mut tx,
        file_manifest_id,
        0,
        &changes,
        &directory_changes,
        &UserId::from("user"),
        "device",
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let mut tx = database.create_readonly_transaction(&v).await.unwrap();
    let snapshot = Database::get_vault_snapshot(&mut tx).await.unwrap();
    assert_eq!(snapshot.head_event_id, file_manifest_id);
    assert_eq!(
        snapshot.file_manifest.entries,
        [
            (text_id, "text.md".to_owned()),
            (binary_id, "binary.dat".to_owned()),
        ]
        .into()
    );
    assert_eq!(
        snapshot.file_manifest.directories,
        ["Empty/Nested".to_owned()].into()
    );
    assert_eq!(snapshot.documents.len(), 2);
    for (actual, expected) in snapshot.documents.iter().zip([binary, text]) {
        assert_eq!(
            serde_json::to_value(actual).unwrap(),
            serde_json::to_value(models::DocumentVersionWithoutContent::from(expected)).unwrap()
        );
    }
}

#[tokio::test]
async fn replay_pages_are_bounded_and_cover_every_event_in_order() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let v = vault("pages");
    let id = uuid::Uuid::new_v4();
    for _ in 0..150 {
        insert_content(&database, &v, id, b"edit").await;
    }
    let mut after = 0;
    while after < 150 {
        let batch = events_page(&database, &v, after).await;
        assert!(batch.events.len() <= 64, "catchup must bound each page");
        assert!(!batch.events.is_empty());
        assert_eq!(batch.head_event_id, 150);
        for event in batch.events {
            assert_eq!(event.event_id, after + 1);
            after = event.event_id;
        }
    }
    assert!(events_page(&database, &v, after).await.events.is_empty());
}

#[tokio::test]
async fn replay_rejects_an_event_without_a_payload() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let mut tx = database
        .create_write_transaction(&vault("pages"))
        .await
        .unwrap();
    let checkpoint = Database::allocate_event(&mut tx, uuid::Uuid::new_v4(), b"test")
        .await
        .unwrap();

    let error = Database::get_events_after(&mut tx, 0, DEFAULT_EVENTS_PAGE_SIZE)
        .await
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        format!(
            "Event {} has no content or file manifest",
            checkpoint.event_id()
        )
    );
}

#[tokio::test]
async fn oversized_event_gets_its_own_page_without_decoding_the_next_event() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let mut tx = database
        .create_write_transaction(&vault("replay"))
        .await
        .unwrap();
    let first = Database::allocate_event(&mut tx, uuid::Uuid::new_v4(), b"manifest")
        .await
        .unwrap()
        .event_id();
    let directories: BTreeMap<_, _> = (0..5000)
        .map(|i| (format!("{i}-{}", "d".repeat(205)), true))
        .collect();
    assert!(crate::util::json_size(&directories).unwrap() > MAX_EVENTS_PAGE_BYTES);
    Database::insert_file_manifest_delta(
        &mut tx,
        first,
        0,
        &BTreeMap::new(),
        &directories,
        &UserId::from("user"),
        "device",
    )
    .await
    .unwrap();
    let next = Database::allocate_event(&mut tx, uuid::Uuid::new_v4(), b"missing payload")
        .await
        .unwrap()
        .event_id();
    // Make SQLite itself fail on the second row. Fetching all rows up front
    // would fail the first page even if the Rust decoder stopped at its budget.
    sqlx::query(
        "CREATE TEMP VIEW events AS
         SELECT event_id, CASE WHEN event_id = 1 THEN request_id ELSE json('invalid') END AS request_id
         FROM main.events",
    )
    .execute(&mut **tx)
    .await
    .unwrap();

    let EventsPage::Ready(page) = Database::get_events_after(&mut tx, 0, 64).await.unwrap() else {
        panic!("expected a replay page");
    };
    assert_eq!(
        (page.events.len(), page.end_event_id, page.head_event_id),
        (1, first, next)
    );
    let error = Database::get_events_after(&mut tx, first, 64)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("malformed JSON"));
}

#[tokio::test]
async fn manifest_existence_checks_are_independent_of_payload_decoding() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let v = vault("existence");
    let id = uuid::Uuid::new_v4();
    insert_content(&database, &v, id, b"content").await;
    let mut tx = database.create_write_transaction(&v).await.unwrap();
    sqlx::query("UPDATE documents SET updated_date = 'unreadable timestamp'")
        .execute(&mut **tx)
        .await
        .unwrap();
    assert_eq!(
        Database::get_missing_document(&mut tx, &[id])
            .await
            .unwrap(),
        None
    );
    let missing = uuid::Uuid::new_v4();
    assert_eq!(
        Database::get_missing_document(&mut tx, &[id, missing])
            .await
            .unwrap(),
        Some(missing.to_string())
    );
    assert_eq!(
        Database::get_missing_document(&mut tx, &[]).await.unwrap(),
        None
    );
}

#[tokio::test]
async fn replay_byte_budget_prevents_accumulating_large_historical_manifests() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let v = vault("large-manifests");
    let mut tx = database.create_write_transaction(&v).await.unwrap();

    let entries: BTreeMap<_, _> = (0..1500)
        .map(|index| {
            (
                uuid::Uuid::new_v4(),
                Some(format!("{index}-{}.md", "x".repeat(180))),
            )
        })
        .collect();
    let mut parent = 0;
    for revision in 0..8 {
        let delta: BTreeMap<_, _> = if revision == 0 {
            entries.clone()
        } else if revision < 4 {
            BTreeMap::new()
        } else {
            entries
                .iter()
                .map(|(id, path)| (*id, Some(format!("{}{revision}", path.as_ref().unwrap()))))
                .collect()
        };
        let file_manifest_id = Database::allocate_event(&mut tx, uuid::Uuid::new_v4(), b"test")
            .await
            .unwrap()
            .event_id();
        Database::insert_file_manifest_delta(
            &mut tx,
            file_manifest_id,
            parent,
            &delta,
            &BTreeMap::new(),
            &UserId::from("user"),
            "device",
        )
        .await
        .unwrap();
        parent = file_manifest_id;
    }
    tx.commit().await.unwrap();

    let batch = events_page(&database, &v, 0).await;
    assert!((5..8).contains(&batch.events.len()));
    for record in &batch.events[1..4] {
        let models::VaultEvent::FileManifest { file_manifest } = &record.event else {
            panic!("expected a manifest update");
        };
        assert!(file_manifest.changes.is_empty());
        assert_eq!(file_manifest.parent_file_manifest_id, record.event_id - 1);
    }
    assert!(serde_json::to_vec(&batch).unwrap().len() < MAX_EVENTS_PAGE_BYTES + 1024);
    assert_eq!(batch.end_event_id, batch.events.last().unwrap().event_id);
}

#[tokio::test]
async fn opening_a_locked_vault_does_not_block_unrelated_vaults() {
    let directory = tempfile::tempdir().unwrap();
    let config = config(&directory);
    let database = Database::try_new(&config).await.unwrap();
    let other_vault = vault("other");
    {
        let mut tx = database
            .create_readonly_transaction(&other_vault)
            .await
            .unwrap();
        Database::get_vault_snapshot(&mut tx).await.unwrap();
    }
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
        0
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
    insert_content(&database, &idle, id, b"saved").await;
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
    let saved = insert_content(&database, &healthy, uuid::Uuid::new_v4(), b"safe").await;
    assert_eq!(saved.content, b"safe");
    assert_eq!(
        tokio::fs::read(bad).await.unwrap(),
        b"not a SQLite database"
    );
}

#[test]
fn checkpoints_round_trip_only_canonical_event_ids() {
    for value in [
        "",
        "bad",
        ":tok",
        "0:bad",
        "-1:tok",
        "+1:tok",
        "01:tok",
        "9223372036854775808:tok",
    ] {
        assert!(
            HistoryCheckpoint::parse(value).is_none(),
            "accepted {value:?}"
        );
    }
    for value in ["0:empty", "1:tok", "42:opaque:token"] {
        assert_eq!(HistoryCheckpoint::parse(value).unwrap().to_string(), value);
    }
}

#[tokio::test]
async fn checking_a_checkpoint_does_not_create_a_missing_vault() {
    let directory = tempfile::tempdir().unwrap();
    let config = config(&directory);
    let database = Database::try_new(&config).await.unwrap();
    let missing = vault("never-created");

    let checkpoint = HistoryCheckpoint::parse("1:tok").unwrap();
    assert!(
        !database
            .contains_checkpoint(&missing, &checkpoint)
            .await
            .unwrap()
    );
    assert!(
        database
            .contains_checkpoint(&missing, &HistoryCheckpoint::Empty)
            .await
            .unwrap()
    );
    assert!(!Database::get_database_path(&config, &missing).exists());
}

#[tokio::test]
async fn document_history_pages_descending_and_isolates_documents() {
    let directory = tempfile::tempdir().unwrap();
    let database = Database::try_new(&config(&directory)).await.unwrap();
    let v = vault("doc-history");
    let doc_a = uuid::Uuid::new_v4();
    let doc_b = uuid::Uuid::new_v4();

    let v1 = insert_content(&database, &v, doc_a, b"first").await;
    insert_content(&database, &v, doc_b, b"other").await;
    let v2 = insert_content(&database, &v, doc_a, b"second").await;
    let v3 = insert_content(&database, &v, doc_a, b"third").await;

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
    Database::allocate_event(&mut tx, uuid::Uuid::new_v4(), b"aborted")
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
