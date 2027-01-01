use super::{app, request};
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::Request,
    http::{self, StatusCode, header},
    middleware,
};
use serde_json::{Value, json};
use tower::ServiceExt as _;

#[tokio::test]
async fn snapshot_etag_matches_transaction_and_supports_304_not_modified() {
    let directory = tempfile::tempdir().unwrap();
    let writer = app(&directory).await;
    let snapshot_path = "/vaults/test/vault-snapshot";
    let doc_path = format!("/vaults/test/documents/{}", uuid::Uuid::new_v4());

    // Force a second connection to commit after the snapshot handler returns
    // to confirm the ETag matches the snapshot's transaction, not a later write.
    let other = writer.clone();

    let reader = writer.clone().layer(middleware::from_fn(
        move |req: Request, next: middleware::Next| {
            let other = other.clone();
            let doc_path = doc_path.clone();

            async move {
                let response = next.run(req).await;

                assert_eq!(
                    request(
                        other,
                        &doc_path,
                        "admin",
                        Some(json!({
                            "requestId": uuid::Uuid::new_v4(),
                            "deviceId": "test",
                            "baseStateTag": "0:empty",
                            "parentVersionId": null,
                            "path": "first.md",
                            "content": ""
                        })),
                    )
                    .await
                    .0,
                    StatusCode::OK
                );

                response
            }
        },
    ));

    let get_snapshot = |app: Router, if_none_match: Option<&str>| {
        let mut builder = Request::builder()
            .uri(snapshot_path)
            .header(http::header::AUTHORIZATION, "Bearer admin");

        if let Some(etag) = if_none_match {
            builder = builder.header(header::IF_NONE_MATCH, etag);
        }

        app.oneshot(builder.body(Body::empty()).unwrap())
    };

    let empty = get_snapshot(reader, None).await.unwrap();

    assert_eq!(empty.status(), StatusCode::OK);
    assert_eq!(empty.headers()[header::ETAG], "\"0:empty\"");

    let body: Value =
        serde_json::from_slice(&to_bytes(empty.into_body(), usize::MAX).await.unwrap()).unwrap();

    assert_eq!(body["headEventId"], 0);
    assert_eq!(body["stateTag"], "0:empty");

    // Stale If-None-Match returns 200 with updated ETag.
    let updated = get_snapshot(writer.clone(), Some("\"0:empty\""))
        .await
        .unwrap();

    assert_eq!(updated.status(), StatusCode::OK);

    let etag = updated.headers()[header::ETAG].to_str().unwrap().to_owned();
    let body: Value =
        serde_json::from_slice(&to_bytes(updated.into_body(), usize::MAX).await.unwrap()).unwrap();

    assert_eq!(body["headEventId"], 1);
    assert_eq!(etag, format!("\"{}\"", body["stateTag"].as_str().unwrap()));

    // Matching If-None-Match returns 304 Not Modified with empty body.
    let not_modified = get_snapshot(writer.clone(), Some(&etag)).await.unwrap();

    assert_eq!(not_modified.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(not_modified.headers()[header::ETAG], etag);
    assert!(
        to_bytes(not_modified.into_body(), usize::MAX)
            .await
            .unwrap()
            .is_empty()
    );

    // Weak ETag form also matches.
    let weak = format!("W/{etag}");
    let weak_not_modified = get_snapshot(writer, Some(&weak)).await.unwrap();

    assert_eq!(weak_not_modified.status(), StatusCode::NOT_MODIFIED);
}

#[tokio::test]
async fn document_attribution_survives_retries_and_restart() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let doc = uuid::Uuid::new_v4();
    let doc_path = format!("/vaults/myvault/documents/{doc}");
    let snapshot_path = "/vaults/myvault/vault-snapshot";
    let mut push = json!({
        "requestId": uuid::Uuid::new_v4(),
        "deviceId": "laptop",
        "baseStateTag": "0:empty",
        "parentVersionId": null,
        "path": "hello.md",
        "content": "hello"
    });

    let (status, accepted) = request(router, &doc_path, "mixed", Some(push.clone())).await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(accepted["type"], "Accepted");

    let reopened = app(&directory).await;
    push["deviceId"] = json!("phone");

    let (status, retry) = request(reopened.clone(), &doc_path, "admin", Some(push)).await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(retry, accepted);

    let (_, snapshot) = request(reopened, snapshot_path, "admin", None).await;
    assert_eq!(snapshot["documents"].as_array().unwrap().len(), 1);

    let current = &snapshot["documents"][0];

    assert_eq!(current["userId"], " Mixed Case ");
    assert_eq!(current["deviceId"], "laptop");
    assert_eq!(current["path"], "hello.md");
}

#[tokio::test]
async fn http_rejects_noncanonical_document_and_request_ids() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let id = "12345678-1234-1234-1234-abcdef123456";
    let path = format!("/vaults/test/documents/{id}");
    let alias_path = format!(
        "/vaults/test/documents/{}/history?page_size=1",
        id.to_ascii_uppercase()
    );

    let (bad_path_status, bad_path_body) =
        request(router.clone(), &alias_path, "admin", None).await;

    assert_eq!(bad_path_status, StatusCode::BAD_REQUEST);
    assert_eq!(bad_path_body["errorType"], "ClientError");

    let push = json!({
        "requestId": id.replace('-', ""),
        "deviceId": "test",
        "baseStateTag": "0:empty",
        "parentVersionId": null,
        "path": "a.md",
        "content": ""
    });

    let (bad_json_status, bad_json_body) = request(router, &path, "admin", Some(push)).await;

    assert_eq!(bad_json_status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(bad_json_body["errorType"], "UnprocessableEntity");
}

#[tokio::test]
async fn upload_status_matches_only_this_documents_events_at_the_checkpoint() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let path = format!("/vaults/test/documents/{}", uuid::Uuid::new_v4());
    let other = format!("/vaults/test/documents/{}", uuid::Uuid::new_v4());
    let [create, edit, rename, delete, unknown] = std::array::from_fn(|_| uuid::Uuid::new_v4());
    let mut tag = json!("0:empty");
    let mut parent = Value::Null;
    let mut tags = vec![tag.clone()];

    for (request_id, destination, content) in [
        (create, Some("x.md"), Some("a")),
        (edit, Some("x.md"), Some("b")),
        (rename, Some("new.md"), None),
        (delete, None, None),
    ] {
        let mut body = json!({
            "requestId": request_id, "baseStateTag": tag,
            "deviceId": "test",
            "parentVersionId": parent, "path": destination
        });

        if let Some(text) = content {
            body["content"] = json!(text);
        }

        let (status, reply) = request(router.clone(), &path, "admin", Some(body)).await;

        assert_eq!(status, StatusCode::OK);

        tag = reply["stateTag"].clone();
        tags.push(tag.clone());
        parent = reply["document"]["version"].clone();
    }

    for (doc, request_id, through, version, has_history) in [
        (&path, create, 0, None, false),
        (&path, create, 4, Some(1), true),
        (&path, edit, 1, None, true),
        (&path, edit, 2, Some(2), true),
        (&path, edit, 4, Some(2), true),
        (&path, rename, 2, None, true),
        (&path, rename, 4, Some(3), true),
        (&path, delete, 3, None, true),
        (&path, delete, 4, Some(4), true),
        (&other, rename, 4, None, false),
        (&other, delete, 4, None, false),
        (&path, unknown, 4, None, true),
        (&other, create, 4, None, false),
    ] {
        let tag = tags[through].as_str().unwrap();
        let uri = format!("{doc}/upload-status?requestId={request_id}&baseStateTag={tag}");

        let (status, reply) = request(router.clone(), &uri, "admin", None).await;

        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            reply,
            json!({"version": version, "hasHistory": has_history})
        );
    }
}

#[tokio::test]
async fn upload_status_requires_a_canonical_request_id_and_a_valid_checkpoint() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let path = format!("/vaults/test/documents/{}", uuid::Uuid::new_v4());
    let id = "12345678-1234-1234-1234-abcdef123456";

    for (query, expected) in [
        ("baseStateTag=0:empty".to_owned(), StatusCode::BAD_REQUEST),
        (format!("requestId={id}"), StatusCode::BAD_REQUEST),
        (
            format!("requestId={}&baseStateTag=0:empty", id.to_uppercase()),
            StatusCode::BAD_REQUEST,
        ),
        (
            format!("requestId={id}&baseStateTag=3:restored"),
            StatusCode::CONFLICT,
        ),
    ] {
        let uri = format!("{path}/upload-status?{query}");

        let (status, reply) = request(router.clone(), &uri, "admin", None).await;

        assert_eq!(status, expected);
        if expected == StatusCode::CONFLICT {
            assert_eq!(reply["errorType"], "HistoryReset");
        }
    }
}

#[tokio::test]
async fn uploads_require_an_explicit_parent_and_reject_inline_content() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let path = format!("/vaults/test/documents/{}", uuid::Uuid::new_v4());
    let mut body = json!({
        "requestId": uuid::Uuid::new_v4(), "baseStateTag": "0:empty",
        "deviceId": "test",
        "path": "note.md", "content": ""
    });

    assert_eq!(
        request(router.clone(), &path, "admin", Some(body.clone()))
            .await
            .0,
        StatusCode::UNPROCESSABLE_ENTITY
    );

    body["parentVersionId"] = Value::Null;

    for content in [
        json!({"type": "Snapshot", "value": ""}),
        json!({"type": "Diff", "value": ["text"]}),
    ] {
        body["content"] = content;

        assert_eq!(
            request(router.clone(), &path, "admin", Some(body.clone()))
                .await
                .0,
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }

    body["content"] = json!("");

    let (status, reply) = request(router, &path, "admin", Some(body)).await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(reply["document"]["version"], 1);
    assert_eq!(reply["document"]["contentSize"], 0);
}

#[tokio::test]
async fn document_history_paginates_versions_and_validates_queries() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let doc = uuid::Uuid::new_v4();
    let missing = uuid::Uuid::new_v4();

    let version_ids_of = |page: &Value| {
        page.as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["vaultUpdateId"].as_i64().unwrap())
            .collect::<Vec<_>>()
    };

    let (status, body) = request(
        router.clone(),
        &format!("/vaults/test/documents/{missing}/history?page_size=2"),
        "admin",
        None,
    )
    .await;

    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["errorType"], "NotFound");

    let mut base_tag = json!("0:empty");
    let mut parent = Value::Null;
    let mut version_ids = Vec::new();

    for text in ["first", "second", "third"] {
        let (status, body) = request(
            router.clone(),
            &format!("/vaults/test/documents/{doc}"),
            "admin",
            Some(json!({
                "requestId": uuid::Uuid::new_v4(),
                "deviceId": "test",
                "baseStateTag": base_tag,
                "parentVersionId": parent,
                "path": "note.md",
                "content": text
            })),
        )
        .await;

        assert_eq!(status, StatusCode::OK);

        let id = body["document"]["version"].as_i64().unwrap();
        version_ids.push(id);
        parent = json!(id);
        base_tag = body["stateTag"].clone();
    }

    for bad_query in [
        "",
        "?before=1",
        "?before=-1&page_size=2",
        "?before=abc&page_size=2",
        "?befor=1&page_size=2",
        "?page_size=abc",
        "?page_size=0",
        "?page_size=257",
    ] {
        let (status, body) = request(
            router.clone(),
            &format!("/vaults/test/documents/{doc}/history{bad_query}"),
            "admin",
            None,
        )
        .await;

        assert_eq!(status, StatusCode::BAD_REQUEST, "query: {bad_query:?}");
        assert_eq!(body["errorType"], "ClientError");
    }

    let (status, first_page) = request(
        router.clone(),
        &format!("/vaults/test/documents/{doc}/history?page_size=2"),
        "admin",
        None,
    )
    .await;

    assert_eq!(status, StatusCode::OK);

    let updated_date = first_page[0]["updatedDate"].as_str().unwrap();
    let timestamp =
        time::OffsetDateTime::parse(updated_date, &time::format_description::well_known::Rfc3339)
            .unwrap();

    assert!(timestamp.offset().is_utc());
    assert_eq!(
        version_ids_of(&first_page),
        [version_ids[2], version_ids[1]]
    );

    let second_uri = format!(
        "/vaults/test/documents/{doc}/history?before={}&page_size=2",
        version_ids[1]
    );

    let (status, second_page) = request(router.clone(), &second_uri, "admin", None).await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(version_ids_of(&second_page), [version_ids[0]]);

    let empty_uri = format!(
        "/vaults/test/documents/{doc}/history?before={}&page_size=2",
        version_ids[0]
    );

    let (status, empty_page) = request(router, &empty_uri, "admin", None).await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty_page, json!([]));
}

#[tokio::test]
async fn read_endpoints_and_rejected_writes_do_not_create_missing_vault_databases() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let doc = uuid::Uuid::new_v4();
    let vaults_dir = directory.path().join("databases").join("vaults");

    let cases = [
        (
            "/vaults/ghost/vault-snapshot".to_owned(),
            None,
            StatusCode::OK,
        ),
        (
            format!("/vaults/ghost/documents/{doc}/history?page_size=1"),
            None,
            StatusCode::NOT_FOUND,
        ),
        (
            format!(
                "/vaults/ghost/documents/{doc}/upload-status?requestId={doc}&baseStateTag=0:empty"
            ),
            None,
            StatusCode::OK,
        ),
        (
            format!("/vaults/ghost/documents/{doc}/versions/1/content?baseStateTag=1:lost"),
            None,
            StatusCode::CONFLICT,
        ),
        (
            format!("/vaults/ghost/documents/{doc}"),
            Some(json!({
                "requestId": uuid::Uuid::new_v4(),
                "deviceId": "test",
                "baseStateTag": "0:empty",
                "parentVersionId": 1,
                "path": "a.md",
                "content": ""
            })),
            StatusCode::OK, // Conflict without creating DB
        ),
        (
            format!("/vaults/ghost/documents/{doc}"),
            Some(json!({
                "requestId": uuid::Uuid::new_v4(),
                "deviceId": "test",
                "baseStateTag": "0:empty",
                "parentVersionId": null,
                "path": "../bad",
                "content": ""
            })),
            StatusCode::BAD_REQUEST,
        ),
    ];

    for (path, body, expected) in cases {
        assert_eq!(
            request(router.clone(), &path, "admin", body).await.0,
            expected
        );
    }

    assert_eq!(
        std::fs::read_dir(vaults_dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect::<Vec<_>>(),
        [".server.lock"]
    );
}

#[tokio::test]
async fn missing_path_is_rejected_and_explicit_null_deletes() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let path = format!("/vaults/test/documents/{}", uuid::Uuid::new_v4());

    let (_, created) = request(
        router.clone(),
        &path,
        "admin",
        Some(json!({
            "requestId": uuid::Uuid::new_v4(), "baseStateTag": "0:empty",
            "deviceId": "test",
            "parentVersionId": null, "path": "note.md", "content": "a"
        })),
    )
    .await;

    let mut delete = json!({
        "requestId": uuid::Uuid::new_v4(), "baseStateTag": created["stateTag"],
        "deviceId": "test",
        "parentVersionId": created["document"]["version"]
    });

    let (status, _) = request(router.clone(), &path, "admin", Some(delete.clone())).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let (_, snapshot) = request(router.clone(), "/vaults/test/vault-snapshot", "admin", None).await;

    assert_eq!(snapshot["stateTag"], created["stateTag"]);
    assert_eq!(snapshot["documents"], json!([created["document"]]));

    delete["path"] = Value::Null;

    let (status, deleted) = request(router, &path, "admin", Some(delete)).await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(deleted["type"], "Deleted");
}

async fn restore_vault_backup(original_dir: &tempfile::TempDir, restored_dir: &tempfile::TempDir) {
    use sqlx::{Connection as _, SqliteConnection, sqlite::SqliteConnectOptions};

    // Fork a consistent backup of the committed common prefix, including WAL data.
    let vaults = "databases/vaults";
    let source = std::fs::read_dir(original_dir.path().join(vaults))
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .find(|p| p.extension().is_some_and(|e| e == "sqlite"))
        .unwrap();

    let target = restored_dir
        .path()
        .join(vaults)
        .join(source.file_name().unwrap());

    let mut connection =
        SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(source))
            .await
            .unwrap();

    sqlx::query("VACUUM INTO ?")
        .bind(target.to_str().unwrap())
        .execute(&mut connection)
        .await
        .unwrap();

    connection.close().await.unwrap();
}

async fn check_restored_downloads(
    restored: &Router,
    path: &str,
    common: &Value,
    old: &Value,
    live: &Value,
    later: &Value,
) {
    let content_url = format!("{path}/versions/2/content");

    assert_eq!(
        request(restored.clone(), &content_url, "admin", None)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );

    for tag in [&old["stateTag"], common, &json!("0:empty")] {
        let url = format!("{content_url}?baseStateTag={}", tag.as_str().unwrap());
        let (status, error) = request(restored.clone(), &url, "admin", None).await;

        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(error["errorType"], "HistoryReset");
    }

    let history_url = format!("{path}/history?page_size=2");

    let (_, history) = request(restored.clone(), &history_url, "admin", None).await;

    assert_eq!(history[0]["stateTag"], live["stateTag"]);
    assert_eq!(history[1]["stateTag"], *common);

    for tag in [&history[0]["stateTag"], &later["stateTag"]] {
        let response = restored
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "{content_url}?baseStateTag={}",
                        tag.as_str().unwrap()
                    ))
                    .header(header::AUTHORIZATION, "Bearer admin")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            to_bytes(response.into_body(), 1024).await.unwrap().as_ref(),
            b"c"
        );
    }
}

#[tokio::test]
async fn restored_branch_rejects_reads_and_writes_based_on_reused_versions() {
    let original_dir = tempfile::tempdir().unwrap();
    let restored_dir = tempfile::tempdir().unwrap();

    let original = app(&original_dir).await;
    let restored = app(&restored_dir).await;
    let path = format!("/vaults/test/documents/{}", uuid::Uuid::new_v4());
    let snapshot_path = "/vaults/test/vault-snapshot";

    let write = |base: &Value, parent: Option<i64>, text: &str| {
        json!({
            "requestId": uuid::Uuid::new_v4(), "baseStateTag": base, "parentVersionId": parent,
            "deviceId": "test",
            "path": "note.md", "content": text
        })
    };

    let (_, first) = request(
        original.clone(),
        &path,
        "admin",
        Some(write(&json!("0:empty"), None, "a")),
    )
    .await;

    let common = &first["stateTag"];

    restore_vault_backup(&original_dir, &restored_dir).await;

    let (_, old) = request(original, &path, "admin", Some(write(common, Some(1), "b"))).await;
    let (_, live) = request(
        restored.clone(),
        &path,
        "admin",
        Some(write(common, Some(1), "c")),
    )
    .await;

    assert_eq!(old["document"]["version"], 2);
    assert_eq!(live["document"]["version"], 2);
    assert_ne!(old["stateTag"], live["stateTag"]);

    let other = format!("/vaults/test/documents/{}", uuid::Uuid::new_v4());
    let mut create = write(&live["stateTag"], None, "");
    create["path"] = json!("other.md");

    let (_, third) = request(restored.clone(), &other, "admin", Some(create)).await;
    assert_eq!(third["document"]["version"], 3);

    check_restored_downloads(&restored, &path, common, &old, &live, &third).await;

    for mut stale in [
        json!({"path":"note.md","content":"d"}),
        json!({"path":"rename.md"}),
        json!({"path":null}),
    ] {
        stale["parentVersionId"] = json!(2);
        stale["baseStateTag"] = old["stateTag"].clone();
        stale["requestId"] = json!(uuid::Uuid::new_v4());
        stale["deviceId"] = json!("test");

        let (status, reply) = request(restored.clone(), &path, "admin", Some(stale)).await;

        assert_eq!(status, StatusCode::OK);
        assert_eq!(reply, json!({"type":"Conflict","headEventId":3}));
    }

    // Even a genuine common ancestor cannot vouch for a parent created after it.
    let (_, reply) = request(
        restored.clone(),
        &path,
        "admin",
        Some(write(common, Some(2), "d")),
    )
    .await;

    assert_eq!(reply["type"], "Conflict");

    let mut missing_checkpoint = write(common, Some(2), "d");

    missing_checkpoint
        .as_object_mut()
        .unwrap()
        .remove("baseStateTag");

    assert_eq!(
        request(restored.clone(), &path, "admin", Some(missing_checkpoint))
            .await
            .0,
        StatusCode::UNPROCESSABLE_ENTITY
    );

    for (checkpoint, reset) in [(&old["stateTag"], true), (&live["stateTag"], false)] {
        let url = format!(
            "{snapshot_path}?baseStateTag={}",
            checkpoint.as_str().unwrap()
        );

        let (_, snapshot) = request(restored.clone(), &url, "admin", None).await;

        assert_eq!(snapshot["historyReset"], reset);
        assert_eq!(snapshot["stateTag"], third["stateTag"]);
        assert_eq!(snapshot["documents"][0], live["document"]);
    }

    let (_, reply) = request(
        restored,
        &path,
        "admin",
        Some(write(&live["stateTag"], Some(2), "d")),
    )
    .await;

    assert_eq!(reply["type"], "Accepted");
    assert_eq!(reply["document"]["version"], 4);
}

#[tokio::test]
async fn portable_collisions_match_client_in_both_insertion_orders() {
    #[derive(serde::Deserialize)]
    struct Case {
        left: String,
        right: String,
        conflict: bool,
    }

    let cases: Vec<Case> =
        serde_json::from_str(include_str!("../../utils/portable_path/collisions.json")).unwrap();
    let directory = tempfile::tempdir().unwrap();

    let router = app(&directory).await;

    for (
        index,
        Case {
            left,
            right,
            conflict,
        },
    ) in cases.iter().enumerate()
    {
        for (order, paths) in [[left, right], [right, left]].into_iter().enumerate() {
            for (position, path) in paths.into_iter().enumerate() {
                let (status, reply) = request(
                    router.clone(),
                    &format!(
                        "/vaults/pair-{index}-{order}/documents/{}",
                        uuid::Uuid::new_v4()
                    ),
                    "admin",
                    Some(json!({
                        "requestId": uuid::Uuid::new_v4(), "baseStateTag": "0:empty",
                        "deviceId": "test",
                        "parentVersionId": null, "path": path, "content": ""
                    })),
                )
                .await;

                assert_eq!(status, StatusCode::OK, "{path:?}: {reply}");

                let expected = if position == 1 && *conflict {
                    "Conflict"
                } else {
                    "Accepted"
                };

                assert_eq!(reply["type"], expected, "{left:?} / {right:?}");
            }
        }
    }
}

#[tokio::test]
async fn resolving_an_upload_fences_late_writes_without_advancing_the_snapshot() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let path = format!("/vaults/test/documents/{}", uuid::Uuid::new_v4());
    let [cancelled, committed] = std::array::from_fn(|_| uuid::Uuid::new_v4());

    let resolve = |router: &Router, id, tag: &str| {
        let req = Request::post(format!(
            "{path}/upload-status?requestId={id}&baseStateTag={tag}"
        ))
        .header(header::AUTHORIZATION, "Bearer admin")
        .body(Body::empty())
        .unwrap();

        router.clone().oneshot(req)
    };

    let create = |id| {
        json!({
            "requestId": id, "baseStateTag": "0:empty", "deviceId": "device",
            "parentVersionId": null, "path": "note.md", "content": "hello"
        })
    };

    for _ in 0..2 {
        let response = resolve(&router, cancelled, "0:empty").await.unwrap();
        let body = to_bytes(response.into_body(), 4096).await.unwrap();

        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap(),
            json!({"version": null, "hasHistory": false})
        );
    }

    // Reopen the vault before the delayed PUT reaches the server.
    drop(router);
    let router = app(&directory).await;

    let (_, late) = request(router.clone(), &path, "admin", Some(create(cancelled))).await;
    let (_, accepted) = request(router.clone(), &path, "admin", Some(create(committed))).await;

    assert_eq!(late["type"], "Conflict");
    assert_eq!(accepted["document"]["version"], 1);

    let stale = resolve(&router, committed, "0:empty").await.unwrap();
    let current = resolve(&router, committed, accepted["stateTag"].as_str().unwrap())
        .await
        .unwrap();
    let body = to_bytes(current.into_body(), 4096).await.unwrap();

    assert_eq!(stale.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"version": 1, "hasHistory": true})
    );
}
