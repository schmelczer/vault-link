use axum::{
    body::{Body, to_bytes},
    extract::Request,
    http::{self, Method, StatusCode},
};
use serde_json::{Value, json};
use tower::ServiceExt;

use super::*;
use crate::consts::{HISTORY_HEADER, HISTORY_MISMATCH_HEADER};

async fn app(directory: &tempfile::TempDir) -> Router {
    build_router(app_state(directory).await)
}

async fn app_state(directory: &tempfile::TempDir) -> Arc<AppState> {
    let mut config: Config = serde_json::from_value(json!({
        "users": [
            { "name": "admin", "token": "admin" },
            { "name": " Mixed Case ", "token": "mixed", "allowed_vaults": [" MyVault "] },
            { "name": "composed", "token": "composed", "allowed_vaults": ["café"] },
            { "name": "decomposed", "token": "decomposed", "allowed_vaults": ["cafe\u{301}"] }
        ]
    }))
    .unwrap();
    config.database.databases_directory_path = directory.path().join("databases");
    AppState::try_new(config).await.unwrap()
}

async fn request(app: Router, path: &str, token: &str, body: Option<Value>) -> (StatusCode, Value) {
    request_with_device(app, path, token, "test", body).await
}

async fn request_with_device(
    app: Router,
    path: &str,
    token: &str,
    device: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let response = app
        .oneshot(
            Request::builder()
                .uri(path)
                .method(if body.is_some() {
                    Method::PUT
                } else {
                    Method::GET
                })
                .header(http::header::AUTHORIZATION, format!("Bearer {token}"))
                .header(http::header::CONTENT_TYPE, "application/json")
                .header("Device-Id", device)
                .body(body.map_or_else(Body::empty, |value| Body::from(value.to_string())))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn checkpoints_follow_the_snapshot_and_delivered_page_under_concurrent_writes() {
    let directory = tempfile::tempdir().unwrap();
    let writer = app(&directory).await;
    let mut config: Config = serde_json::from_value(json!({
        "users": [{ "name": "admin", "token": "admin" }]
    }))
    .unwrap();
    config.database.databases_directory_path = directory.path().join("databases");
    let state = AppState::try_new(config).await.unwrap();
    let path = "/vaults/test/vault-snapshot";
    let manifest = "/vaults/test/file-manifest";
    let push = |parent| {
        json!({
            "requestId": uuid::Uuid::new_v4(), "parentFileManifestId": parent, "changes": {}
        })
    };

    // Force a second connection to commit after the snapshot handler returns
    // to confirm the checkpoint matches the snapshot's transaction, not a later write.
    let other = writer.clone();
    let reader = Router::new()
        .route(
            "/vaults/{vault_id}/vault-snapshot",
            get(endpoints::vault::vault_snapshot),
        )
        .layer(middleware::from_fn(
            move |req: Request, next: middleware::Next| {
                let other = other.clone();
                async move {
                    let response = next.run(req).await;
                    assert_eq!(
                        request(other, manifest, "admin", Some(push(0))).await.0,
                        StatusCode::OK
                    );
                    response
                }
            },
        ))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            auth::auth_and_history_middleware,
        ))
        .with_state(state);
    let get_response = |app: Router, path: &str| {
        app.oneshot(
            Request::builder()
                .uri(path)
                .header(http::header::AUTHORIZATION, "Bearer admin")
                .body(Body::empty())
                .unwrap(),
        )
    };
    let snapshot = get_response(reader, path).await.unwrap();
    assert_eq!(snapshot.headers()[HISTORY_HEADER], "0:empty");
    let body: Value =
        serde_json::from_slice(&to_bytes(snapshot.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(body["headEventId"], 0);

    let first = get_response(writer.clone(), path).await.unwrap();
    let first_checkpoint = first.headers()[HISTORY_HEADER].clone();
    assert_eq!(
        request(writer.clone(), manifest, "admin", Some(push(1)))
            .await
            .0,
        StatusCode::OK
    );
    let page = get_response(
        writer.clone(),
        "/vaults/test/events-since?after=0&page_size=1",
    )
    .await
    .unwrap();
    assert_eq!(page.headers()[HISTORY_HEADER], first_checkpoint);
    let body: Value =
        serde_json::from_slice(&to_bytes(page.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(body["headEventId"], 2);
    assert_eq!(body["endEventId"], 1);
    let second = get_response(writer.clone(), path).await.unwrap();
    let empty = get_response(writer, "/vaults/test/events-since?after=2")
        .await
        .unwrap();
    assert_eq!(
        empty.headers()[HISTORY_HEADER],
        second.headers()[HISTORY_HEADER]
    );
}

#[tokio::test]
async fn manifest_attribution_survives_retries_and_restart() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let path = "/vaults/myvault/file-manifest";
    let snapshot_path = "/vaults/myvault/vault-snapshot";
    let push = json!({
        "requestId": uuid::Uuid::new_v4(),
        "parentFileManifestId": 0,
        "changes": {}
    });
    let (_, empty) = request(router.clone(), snapshot_path, "admin", None).await;
    assert!(
        empty["fileManifest"].get("userId").is_none()
            && empty["fileManifest"].get("deviceId").is_none()
    );
    let (status, body) =
        request_with_device(router.clone(), path, "admin", "", Some(push.clone())).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["errorType"], "ClientError");

    let (status, accepted) =
        request_with_device(router, path, "mixed", "laptop", Some(push.clone())).await;
    assert_eq!(status, StatusCode::OK);
    let reopened = app(&directory).await;
    let (status, retry) =
        request_with_device(reopened.clone(), path, "admin", "phone", Some(push)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(retry, accepted);

    let (_, snapshot) = request(reopened.clone(), snapshot_path, "admin", None).await;
    let current = &snapshot["fileManifest"];
    assert_eq!(current["userId"], " Mixed Case ");
    assert_eq!(current["deviceId"], "laptop");

    let (_, events) = request(
        reopened,
        "/vaults/myvault/events-since?after=0",
        "admin",
        None,
    )
    .await;
    assert_eq!(events["events"].as_array().unwrap().len(), 1);
    let event = &events["events"][0]["fileManifest"];
    assert_eq!(event["fileManifestId"], current["fileManifestId"]);
    assert_eq!(event["userId"], current["userId"]);
    assert_eq!(event["deviceId"], current["deviceId"]);
    assert_eq!(event["parentFileManifestId"], 0);
    assert_eq!(event["changes"], json!({}));
}

#[tokio::test]
async fn empty_directories_survive_reopen_and_history_replay() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let manifest = "/vaults/test/file-manifest";
    let change = |parent, directory_changes| {
        json!({
            "requestId": uuid::Uuid::new_v4(),
            "parentFileManifestId": parent,
            "changes": {},
            "directoryChanges": directory_changes
        })
    };
    let first = change(0, json!({"Notes/Empty": true, "Shared": true}));
    let (status, response) = request(router.clone(), manifest, "admin", Some(first)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(response["fileManifestId"], 1);
    let aliases_parent = change(1, json!({"notes/Nested": true}));
    assert_eq!(
        request(router.clone(), manifest, "admin", Some(aliases_parent))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    let second = change(1, json!({"Notes/Empty": false, "Moved": true}));
    let (status, response) = request(router, manifest, "admin", Some(second)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(response["fileManifestId"], 2);

    let reopened = app(&directory).await;
    let (_, snapshot) = request(
        reopened.clone(),
        "/vaults/test/vault-snapshot",
        "admin",
        None,
    )
    .await;
    assert_eq!(
        snapshot["fileManifest"]["directories"],
        json!(["Moved", "Shared"])
    );
    assert_eq!(snapshot["documents"], json!([]));
    let (_, page) = request(reopened, "/vaults/test/events-since?after=0", "admin", None).await;
    assert_eq!(
        page["events"][0]["fileManifest"]["directoryChanges"],
        json!({"Notes/Empty": true, "Shared": true})
    );
    assert_eq!(page["events"][1]["fileManifest"]["parentFileManifestId"], 1);
    assert_eq!(
        page["events"][1]["fileManifest"]["directoryChanges"],
        json!({"Moved": true, "Notes/Empty": false})
    );
}

#[tokio::test]
async fn http_rejects_encoded_traversal_with_json_error_and_accepts_normalized_allowlists() {
    let directory = tempfile::tempdir().unwrap();
    let app = app(&directory).await;
    for vault in [
        "..%2Fescaped",
        "%2Fabsolute",
        "a%5Cb",
        "%2E%2E",
        "%20",
        "a%00b",
        "%09fresh",
        "fresh%0A",
    ] {
        let (status, body) = request(
            app.clone(),
            &format!("/vaults/{vault}/vault-snapshot"),
            "admin",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "vault: {vault}");
        assert_eq!(body["errorType"], "ClientError", "vault: {vault}");
    }
    assert!(!directory.path().join("escaped.sqlite").exists());
    for vault in ["MyVault", "myvault", "%20MYVAULT%20"] {
        let (status, _) = request(
            app.clone(),
            &format!("/vaults/{vault}/vault-snapshot"),
            "mixed",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "vault: {vault}");
    }
    assert_eq!(
        request(app, "/vaults/other/vault-snapshot", "mixed", None)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn http_rejects_noncanonical_document_and_request_ids() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let id = "12345678-1234-1234-1234-abcdef123456";
    let path = format!("/vaults/test/documents/{id}");
    let alias_path = format!(
        "/vaults/test/documents/{}/metadata",
        id.to_ascii_uppercase()
    );
    let (bad_path_status, bad_path_body) =
        request(router.clone(), &alias_path, "admin", None).await;
    assert_eq!(bad_path_status, StatusCode::BAD_REQUEST);
    assert_eq!(bad_path_body["errorType"], "ClientError");
    let push = json!({
        "requestId": id.replace('-', ""), "parentVersionId": null,
        "content": { "type": "Snapshot", "value": "" }
    });
    let (bad_json_status, bad_json_body) = request(router, &path, "admin", Some(push)).await;
    assert_eq!(bad_json_status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(bad_json_body["errorType"], "UnprocessableEntity");
}

#[tokio::test]
async fn http_keeps_unicode_vaults_separate_across_restart() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let document = uuid::Uuid::new_v4();
    let composed = format!("/vaults/caf%C3%A9/documents/{document}");
    let decomposed = format!("/vaults/cafe%CC%81/documents/{document}");
    let push = json!({
        "requestId": uuid::Uuid::new_v4(), "parentVersionId": null,
        "content": { "type": "Snapshot", "value": "aGVsbG8=" }
    });
    let (status, accepted) = request(router, &composed, "composed", Some(push)).await;
    assert_eq!(status, StatusCode::OK);
    let version_id = accepted["vaultUpdateId"].as_i64().unwrap();

    let reopened = app(&directory).await;
    assert_eq!(
        request(
            reopened.clone(),
            &format!("{composed}/metadata"),
            "decomposed",
            None
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            reopened.clone(),
            &format!("{decomposed}/metadata"),
            "decomposed",
            None
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let (status, meta) = request(
        reopened.clone(),
        &format!("{composed}/metadata"),
        "composed",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(meta["vaultUpdateId"], version_id);
    assert_eq!(meta["contentSize"], 5);

    let response = reopened
        .oneshot(
            Request::builder()
                .uri(format!("{composed}/versions/{version_id}/content"))
                .header(http::header::AUTHORIZATION, "Bearer composed")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let bytes = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(bytes.as_ref(), b"hello");
}

#[tokio::test]
async fn manifest_delta_applies_to_its_parent_atomically_and_can_be_retried() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let path = "/vaults/test/file-manifest";
    let [rename, remove, keep, add] = std::array::from_fn(|_| uuid::Uuid::new_v4().to_string());
    for id in [&rename, &remove, &keep, &add] {
        let push = json!({
            "requestId": uuid::Uuid::new_v4(),
            "content": { "type": "Snapshot", "value": "" }
        });
        let url = format!("/vaults/test/documents/{id}");
        assert_eq!(
            request(router.clone(), &url, "admin", Some(push)).await.0,
            StatusCode::OK
        );
    }

    let initial = json!({
        "requestId": uuid::Uuid::new_v4(), "parentFileManifestId": 0,
        "changes": {&rename: "a.md", &remove: "b.md", &keep: "keep.md"}
    });
    let (_, accepted) = request(router.clone(), path, "admin", Some(initial)).await;
    let parent = accepted["fileManifestId"].as_i64().unwrap();
    let delta = json!({
        "requestId": uuid::Uuid::new_v4(), "parentFileManifestId": parent,
        "changes": {&rename: "b.md", &remove: null, &add: "a.md"}
    });

    for invalid in [
        json!({&add: "keep.md"}),
        json!({&add: "keep.md/child"}),
        json!({uuid::Uuid::new_v4().to_string(): "missing.md"}),
    ] {
        let mut push = delta.clone();
        push["changes"] = invalid;
        assert!(
            request(router.clone(), path, "admin", Some(push))
                .await
                .0
                .is_client_error()
        );
    }

    let (_, receipt) = request(router.clone(), path, "admin", Some(delta.clone())).await;
    assert_eq!(receipt["fileManifestId"], parent + 1);
    let (_, retry) = request(router.clone(), path, "admin", Some(delta.clone())).await;
    assert_eq!(retry, receipt);

    let (_, page) = request(
        router.clone(),
        &format!("/vaults/test/events-since?after={parent}"),
        "admin",
        None,
    )
    .await;
    let replay = &page["events"][0]["fileManifest"];
    assert_eq!(replay["parentFileManifestId"], parent);
    assert_eq!(replay["changes"], delta["changes"]);
    assert!(replay.get("entries").is_none());

    let mut stale = delta;
    stale["requestId"] = json!(uuid::Uuid::new_v4());
    let (_, latest) = request(router.clone(), path, "admin", Some(stale)).await;
    assert_eq!(
        latest,
        json!({"type": "StaleBase", "fileManifestId": parent + 1})
    );
    let entries = json!({rename: "b.md", keep: "keep.md", add: "a.md"});
    assert_eq!(
        request(router, "/vaults/test/vault-snapshot", "admin", None)
            .await
            .1["fileManifest"]["entries"],
        entries
    );
}

#[tokio::test]
async fn configured_cors_controls_preflight_and_response_headers() {
    let directory = tempfile::tempdir().unwrap();
    for allowed_origins in [vec!["app://obsidian.md"], vec![]] {
        let mut config = Config::default();
        config.database.databases_directory_path = directory.path().join("databases");
        config.server.cors_allowed_origins =
            serde_json::from_value(json!(allowed_origins)).unwrap();
        let router = build_router(AppState::try_new(config).await.unwrap());
        for origin in ["app://obsidian.md", "https://other.example"] {
            let send = |method| {
                router.clone().oneshot(
                    Request::builder()
                        .method(method)
                        .uri("/vaults/test/config")
                        .header("origin", origin)
                        .header("access-control-request-method", "GET")
                        .body(Body::empty())
                        .unwrap(),
                )
            };
            let preflight = send(Method::OPTIONS).await.unwrap();
            let headers = preflight.headers();
            assert_eq!(
                headers
                    .get("access-control-allow-origin")
                    .map(|value| value.to_str().unwrap()),
                allowed_origins.contains(&origin).then_some(origin)
            );
            let response = send(Method::GET).await.unwrap();
            assert!(
                response.headers()["access-control-expose-headers"]
                    .to_str()
                    .unwrap()
                    .contains(HISTORY_HEADER.as_str())
            );
        }
    }
}

#[tokio::test]
async fn browser_preflight_and_authenticated_put_use_the_production_router() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let path = "/vaults/test/file-manifest";
    let origin = "https://client.example";
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri(path)
                .header("Origin", origin)
                .header("Access-Control-Request-Method", "PUT")
                .header(
                    "Access-Control-Request-Headers",
                    "authorization,content-type,device-id,x-vault-link-history",
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(response.status().is_success());
    let headers = response.headers();
    assert_eq!(headers["access-control-allow-origin"], "*");
    assert!(
        headers["access-control-allow-methods"]
            .to_str()
            .unwrap()
            .split(',')
            .any(|s| s.trim() == "PUT")
    );
    for header in [
        "authorization",
        "content-type",
        "device-id",
        "x-vault-link-history",
    ] {
        assert!(
            headers["access-control-allow-headers"]
                .to_str()
                .unwrap()
                .split(',')
                .any(|s| s.trim() == header)
        );
    }
    let body = json!({"requestId": uuid::Uuid::new_v4(), "parentFileManifestId": 0, "changes": {}});
    let response = router
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri(path)
                .header("Origin", origin)
                .header("Authorization", "Bearer admin")
                .header("Content-Type", "application/json")
                .header("Device-Id", "browser")
                .header(HISTORY_HEADER, "0:empty")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["access-control-allow-origin"], "*");
    assert!(response.headers().contains_key(HISTORY_HEADER));
    assert!(
        response.headers()["access-control-expose-headers"]
            .to_str()
            .unwrap()
            .contains(HISTORY_MISMATCH_HEADER.as_str())
    );
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1024).await.unwrap()).unwrap();
    assert_eq!(body, json!({"type": "Accepted", "fileManifestId": 1}));
}

#[tokio::test]
async fn event_queries_have_bounded_pages_and_recovery_errors() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let path = "/vaults/test/events-since";
    for query in [
        "",
        "?after=bad",
        "?after=-1",
        "?after=0&page_size=0",
        "?after=0&page_size=257",
        "?after=0&page_siz=1",
    ] {
        let (status, body) =
            request(router.clone(), &format!("{path}{query}"), "admin", None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["errorType"], "ClientError");
    }
    for size in [1, crate::consts::MAX_EVENTS_PAGE_SIZE] {
        let (status, body) = request(
            router.clone(),
            &format!("{path}?after=0&page_size={size}"),
            "admin",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["events"], json!([]));
    }
    for (after, checkpoint) in [(1, "0:empty"), (0, "malformed"), (0, "1:unknown")] {
        let response = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("{path}?after={after}"))
                    .header("Authorization", "Bearer admin")
                    .header(HISTORY_HEADER, checkpoint)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert_eq!(response.headers()[HISTORY_MISMATCH_HEADER], "1");
        let body: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 1024).await.unwrap()).unwrap();
        assert_eq!(body["errorType"], "ServerHistoryChanged");
    }
}

#[tokio::test]
async fn method_not_allowed_returns_405_and_config_trims_bearer_token() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;

    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/vaults/test/file-manifest")
                .header(http::header::AUTHORIZATION, "Bearer admin")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1024).await.unwrap()).unwrap();
    assert_eq!(body["errorType"], "MethodNotAllowed");

    let response = router
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/vaults/test/config")
                .header(http::header::AUTHORIZATION, "Bearer   admin   ")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert!(
        response
            .headers()
            .get_all(header::VARY)
            .iter()
            .any(|v| v.to_str().unwrap().contains("authorization"))
    );
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1024).await.unwrap()).unwrap();
    assert_eq!(body["isAuthenticated"], json!(true));
}

#[tokio::test]
async fn missing_auth_or_device_id_returns_structured_errors() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;

    let unauth = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/vaults/test/vault-snapshot")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
    let body: Value =
        serde_json::from_slice(&to_bytes(unauth.into_body(), 1024).await.unwrap()).unwrap();
    assert_eq!(body["errorType"], "Unauthenticated");

    // Unauthenticated request with invalid vault_id still returns 401 JSON.
    for auth_header in [None, Some("Bearer wrong-token")] {
        let mut builder = Request::builder().uri("/vaults/..%2Fescaped/vault-snapshot");
        if let Some(header) = auth_header {
            builder = builder.header(http::header::AUTHORIZATION, header);
        }
        let unauth_bad_vault = router
            .clone()
            .oneshot(builder.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(unauth_bad_vault.status(), StatusCode::UNAUTHORIZED);
        let body: Value =
            serde_json::from_slice(&to_bytes(unauth_bad_vault.into_body(), 1024).await.unwrap())
                .unwrap();
        assert_eq!(body["errorType"], "Unauthenticated");
    }

    let push = json!({"requestId": uuid::Uuid::new_v4(), "parentFileManifestId": 0, "changes": {}});
    let missing_device = router
        .oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri("/vaults/test/file-manifest")
                .header(http::header::AUTHORIZATION, "Bearer admin")
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Body::from(push.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing_device.status(), StatusCode::BAD_REQUEST);
    let body: Value =
        serde_json::from_slice(&to_bytes(missing_device.into_body(), 1024).await.unwrap()).unwrap();
    assert_eq!(body["errorType"], "ClientError");
}

#[tokio::test]
async fn websocket_control_frames_and_initial_watermark() {
    use futures_util::{SinkExt as _, StreamExt as _};
    use std::time::Duration;
    use tokio_tungstenite::{
        connect_async,
        tungstenite::{
            Message,
            protocol::{CloseFrame, frame::coding::CloseCode},
        },
    };

    let directory = tempfile::tempdir().unwrap();
    let state = app_state(&directory).await;
    let vault = crate::ids::VaultId::parse("test").unwrap();
    let router = build_router(Arc::clone(&state));
    for id in 0..2 {
        let (status, _) = request(
            router.clone(),
            "/vaults/test/file-manifest",
            "admin",
            Some(json!({
                "requestId": uuid::Uuid::new_v4(), "parentFileManifestId": id, "changes": {}
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("ws://{}/vaults/test/ws", listener.local_addr().unwrap());
    let server = tokio::spawn(axum::serve(listener, router.clone()).into_future());
    tokio::time::timeout(Duration::from_secs(5), async {
        let close = Message::Close(Some(CloseFrame {
            code: CloseCode::Normal,
            reason: "done".into(),
        }));
        let (mut socket, _) = connect_async(&url).await.unwrap();
        socket.send(close.clone()).await.unwrap();
        assert_eq!(socket.next().await.unwrap().unwrap(), close);

        let (mut socket, _) = connect_async(&url).await.unwrap();
        socket.send(Message::Ping("pre-auth".into())).await.unwrap();
        assert_eq!(
            socket.next().await.unwrap().unwrap(),
            Message::Pong("pre-auth".into())
        );
        socket.send(Message::Pong("pre-auth".into())).await.unwrap();
        socket
            .send(Message::text(
                r#"{"type":"handshake","deviceId":"desktop","token":"admin"}"#,
            ))
            .await
            .unwrap();
        let initial = socket.next().await.unwrap().unwrap().into_text().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&initial).unwrap(),
            json!({"type": "vaultChanged", "headEventId": 2})
        );

        // The database read observed commit 2 before the hub delivered commit 1.
        state.vaults.notify_about_vault_update(&vault, 1);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), socket.next())
                .await
                .is_err()
        );
        let (status, _) = request(
            router,
            "/vaults/test/file-manifest",
            "admin",
            Some(json!({
                "requestId": uuid::Uuid::new_v4(), "parentFileManifestId": 2, "changes": {}
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let next = socket.next().await.unwrap().unwrap().into_text().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&next).unwrap(),
            json!({"type": "vaultChanged", "headEventId": 3})
        );
        socket.send(close.clone()).await.unwrap();
        assert_eq!(socket.next().await.unwrap().unwrap(), close);
    })
    .await
    .unwrap();
    server.abort();
}

#[tokio::test]
async fn oversized_manifest_is_a_client_error_and_rolls_back_its_event() {
    let directory = tempfile::tempdir().unwrap();
    let state = app_state(&directory).await;
    let vault = crate::ids::VaultId::parse("test").unwrap();
    let mut tx = state
        .database
        .create_write_transaction(&vault)
        .await
        .unwrap();
    // Exercise SQLite's actual SQLITE_TOOBIG error without allocating a gigabyte.
    sqlx::query(
        "CREATE TRIGGER oversized BEFORE INSERT ON file_manifests
                 WHEN NEW.directory_changes != '{}' BEGIN SELECT zeroblob(1000000001); END",
    )
    .execute(&mut **tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let router = build_router(state);
    let id = uuid::Uuid::new_v4();
    let mut push = json!({"requestId": id, "parentFileManifestId": 0, "changes": {}, "directoryChanges": {"dir": true} });
    let (status, body) = request(
        router.clone(),
        "/vaults/test/file-manifest",
        "admin",
        Some(push.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["errorType"], "ClientError");
    push["directoryChanges"] = json!({});
    let (status, body) = request(router, "/vaults/test/file-manifest", "admin", Some(push)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["fileManifestId"], 1);
}

#[tokio::test]
async fn invalid_directory_removals_are_rejected_even_if_the_path_exists() {
    let directory = tempfile::tempdir().unwrap();
    let state = app_state(&directory).await;
    let vault = crate::ids::VaultId::parse("test").unwrap();
    let mut tx = state
        .database
        .create_write_transaction(&vault)
        .await
        .unwrap();
    let overlong = "é".repeat(128);
    sqlx::query("INSERT INTO current_manifest_directories(path, path_key) VALUES (?, ?)")
        .bind(&overlong)
        .bind(portable_path::manifest_sort_key(&overlong))
        .execute(&mut **tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let router = build_router(state);

    for path in ["../bad", &overlong] {
        let (status, body) = request(
            router.clone(),
            "/vaults/test/file-manifest",
            "admin",
            Some(json!({
                "requestId": uuid::Uuid::new_v4(),
                "parentFileManifestId": 0,
                "changes": {},
                "directoryChanges": { (path): false }
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["errorType"], "ClientError");
    }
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
        &format!("/vaults/test/documents/{missing}/history"),
        "admin",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["errorType"], "NotFound");

    let mut parent = Value::Null;
    let mut version_ids = Vec::new();
    for text in ["first", "second", "third"] {
        let encoded = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, text);
        let (status, body) = request(
            router.clone(),
            &format!("/vaults/test/documents/{doc}"),
            "admin",
            Some(json!({
                "requestId": uuid::Uuid::new_v4(),
                "parentVersionId": parent,
                "content": { "type": "Snapshot", "value": encoded }
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let id = body["vaultUpdateId"].as_i64().unwrap();
        version_ids.push(id);
        parent = json!(id);
    }

    for bad_query in [
        "?before=-1",
        "?before=abc",
        "?befor=1",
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
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["errorType"], "ClientError");
    }

    let first_response = router
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/vaults/test/documents/{doc}/history?page_size=2"))
                .header(http::header::AUTHORIZATION, "Bearer admin")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(first_response.status(), StatusCode::OK);
    assert!(first_response.headers().contains_key(HISTORY_HEADER));
    let first_page: Value =
        serde_json::from_slice(&to_bytes(first_response.into_body(), 4096).await.unwrap()).unwrap();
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
        "/vaults/test/documents/{doc}/history?before={}",
        version_ids[0]
    );
    let (status, empty_page) = request(router, &empty_uri, "admin", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty_page, json!([]));
}

#[tokio::test]
async fn content_upload_admission_precedes_body_buffering() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().to_owned();
    config.server.max_concurrent_uploads = 1;
    let token = config.users[0].token.clone();
    let state = AppState::try_new(config).await.unwrap();
    let held = state.upload_slots.clone().acquire_owned().await.unwrap();
    let (read, mut observed) = tokio::sync::oneshot::channel();
    let body = Body::from_stream(futures_util::stream::once(async move {
        read.send(()).unwrap();
        Ok::<_, std::convert::Infallible>(
            json!({
                "requestId": uuid::Uuid::new_v4(), "parentVersionId": null,
                "content": {"type": "Snapshot", "value": ""}
            })
            .to_string(),
        )
    }));
    let request = Request::builder()
        .method(Method::PUT)
        .uri(format!("/vaults/test/documents/{}", uuid::Uuid::new_v4()))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header("device-id", "test")
        .body(body)
        .unwrap();
    let response = build_router(state).oneshot(request);
    tokio::pin!(response);
    assert!(futures_util::FutureExt::now_or_never(response.as_mut()).is_none());
    assert!(matches!(
        observed.try_recv(),
        Err(tokio::sync::oneshot::error::TryRecvError::Empty)
    ));
    drop(held);
    assert_eq!(response.await.unwrap().status(), StatusCode::OK);
    observed.await.unwrap();
}

#[tokio::test]
async fn manifest_upload_admission_precedes_body_buffering() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().to_owned();
    config.server.max_concurrent_uploads = 1;
    let token = config.users[0].token.clone();
    let state = AppState::try_new(config).await.unwrap();
    let held = state.upload_slots.clone().acquire_owned().await.unwrap();
    let (read, mut observed) = tokio::sync::oneshot::channel();
    let body = Body::from_stream(futures_util::stream::once(async move {
        read.send(()).unwrap();
        Ok::<_, std::convert::Infallible>(
            json!({
                "requestId": uuid::Uuid::new_v4(),
                "parentFileManifestId": 0,
                "changes": {}
            })
            .to_string(),
        )
    }));
    let request = Request::builder()
        .method(Method::PUT)
        .uri("/vaults/test/file-manifest")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header("device-id", "test")
        .body(body)
        .unwrap();
    let response = build_router(state).oneshot(request);
    tokio::pin!(response);
    assert!(futures_util::FutureExt::now_or_never(response.as_mut()).is_none());
    assert!(matches!(
        observed.try_recv(),
        Err(tokio::sync::oneshot::error::TryRecvError::Empty)
    ));
    drop(held);
    assert_eq!(response.await.unwrap().status(), StatusCode::OK);
    observed.await.unwrap();
}

#[tokio::test]
async fn document_download_holds_slot_until_body_is_consumed_or_dropped() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().to_owned();
    config.server.max_concurrent_uploads = 1;
    let token = config.users[0].token.clone();
    let state = AppState::try_new(config).await.unwrap();
    let router = build_router(Arc::clone(&state));
    let doc = uuid::Uuid::new_v4();
    let (status, accepted) = request(
        router.clone(),
        &format!("/vaults/test/documents/{doc}"),
        &token,
        Some(json!({
            "requestId": uuid::Uuid::new_v4(),
            "parentVersionId": null,
            "content": { "type": "Snapshot", "value": "aGVsbG8=" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let version = accepted["vaultUpdateId"].as_i64().unwrap();

    let response = router
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/vaults/test/documents/{doc}/versions/{version}/content"
                ))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "application/octet-stream"
    );
    assert_eq!(response.headers()[header::CONTENT_LENGTH], "5");
    assert_eq!(state.download_slots.available_permits(), 0);

    let bytes = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(bytes.as_ref(), b"hello");
    assert_eq!(state.download_slots.available_permits(), 1);
}

#[tokio::test]
async fn manifest_replays_stale_bases_and_invalid_paths_do_not_wait_for_writer() {
    let directory = tempfile::tempdir().unwrap();
    let state = app_state(&directory).await;
    let router = build_router(Arc::clone(&state));
    let vault = crate::ids::VaultId::parse("test").unwrap();
    let initial_req = json!({
        "requestId": uuid::Uuid::new_v4(),
        "parentFileManifestId": 0,
        "changes": {}
    });
    let (status, accepted) = request(
        router.clone(),
        "/vaults/test/file-manifest",
        "admin",
        Some(initial_req.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let writer = state
        .database
        .create_write_transaction(&vault)
        .await
        .unwrap();

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        let (status, retry) = request(
            router.clone(),
            "/vaults/test/file-manifest",
            "admin",
            Some(initial_req),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(retry, accepted);

        let (status, stale) = request(
            router.clone(),
            "/vaults/test/file-manifest",
            "admin",
            Some(json!({
                "requestId": uuid::Uuid::new_v4(),
                "parentFileManifestId": 0,
                "changes": {}
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(stale["type"], "StaleBase");

        let (status, invalid) = request(
            router.clone(),
            "/vaults/test/file-manifest",
            "admin",
            Some(json!({
                "requestId": uuid::Uuid::new_v4(),
                "parentFileManifestId": 1,
                "changes": {},
                "directoryChanges": { "../escape": true }
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(invalid["errorType"], "ClientError");
    })
    .await
    .expect("manifest pre-checks should not block on an active writer");

    writer.rollback().await.unwrap();
}

async fn assert_json_error(
    router: Router,
    req: Request,
    expected_status: StatusCode,
    expected_type: &str,
) {
    let resp = router.oneshot(req).await.unwrap();
    assert_eq!(resp.status(), expected_status);
    let body: Value =
        serde_json::from_slice(&to_bytes(resp.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(body["errorType"], expected_type);
}

#[tokio::test]
async fn structured_json_errors_for_extractor_rejections_and_timeouts() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().join("databases");
    config.server.max_body_size_mb = 1;
    config.server.response_timeout = std::time::Duration::from_millis(50);
    let token = config.users[0].token.clone();
    let state = AppState::try_new(config).await.unwrap();
    let router = build_router(Arc::clone(&state));

    assert_json_error(
        router.clone(),
        Request::builder()
            .method(Method::PUT)
            .uri("/vaults/test/file-manifest")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header("Device-Id", "test")
            .body(Body::from("{}"))
            .unwrap(),
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        "UnsupportedMediaType",
    )
    .await;

    assert_json_error(
        router.clone(),
        Request::builder()
            .method(Method::PUT)
            .uri("/vaults/test/file-manifest")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .header("Device-Id", "test")
            .body(Body::from("{not json"))
            .unwrap(),
        StatusCode::BAD_REQUEST,
        "ClientError",
    )
    .await;

    assert_json_error(
        router.clone(),
        Request::builder()
            .method(Method::PUT)
            .uri("/vaults/test/file-manifest")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .header("Device-Id", "test")
            .body(Body::from(vec![b' '; 1024 * 1024 + 1]))
            .unwrap(),
        StatusCode::PAYLOAD_TOO_LARGE,
        "PayloadTooLarge",
    )
    .await;

    assert_json_error(
        router.clone(),
        Request::builder()
            .uri("/vaults/test/ws")
            .body(Body::empty())
            .unwrap(),
        StatusCode::BAD_REQUEST,
        "ClientError",
    )
    .await;

    let _held = state
        .upload_slots
        .clone()
        .acquire_many_owned(4)
        .await
        .unwrap();
    assert_json_error(
        router,
        Request::builder()
            .method(Method::PUT)
            .uri("/vaults/test/file-manifest")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .header("Device-Id", "test")
            .body(Body::from(
                json!({
                    "requestId": uuid::Uuid::new_v4(),
                    "parentFileManifestId": 0,
                    "changes": {}
                })
                .to_string(),
            ))
            .unwrap(),
        StatusCode::REQUEST_TIMEOUT,
        "RequestTimeout",
    )
    .await;
}

#[tokio::test]
async fn rejects_duplicate_protocol_headers_and_negative_parents() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let doc = uuid::Uuid::new_v4();

    let (status, body) = request(
        router.clone(),
        "/vaults/test/file-manifest",
        "admin",
        Some(json!({
            "requestId": uuid::Uuid::new_v4(),
            "parentFileManifestId": -1,
            "changes": {}
        })),
    )
    .await;
    assert_eq!(
        (status, body["errorType"].as_str()),
        (StatusCode::BAD_REQUEST, Some("ClientError"))
    );

    let (status, body) = request(
        router.clone(),
        &format!("/vaults/test/documents/{doc}"),
        "admin",
        Some(json!({
            "requestId": uuid::Uuid::new_v4(),
            "parentVersionId": -1,
            "content": { "type": "Snapshot", "value": "" }
        })),
    )
    .await;
    assert_eq!(
        (status, body["errorType"].as_str()),
        (StatusCode::BAD_REQUEST, Some("ClientError"))
    );

    assert_json_error(
        router.clone(),
        Request::builder()
            .uri("/vaults/test/vault-snapshot")
            .header(header::AUTHORIZATION, "Bearer admin")
            .header(header::AUTHORIZATION, "Bearer other")
            .body(Body::empty())
            .unwrap(),
        StatusCode::UNAUTHORIZED,
        "Unauthenticated",
    )
    .await;

    assert_json_error(
        router.clone(),
        Request::builder()
            .uri("/vaults/test/vault-snapshot")
            .header(header::AUTHORIZATION, "Bearer admin")
            .header(HISTORY_HEADER, "0:empty")
            .header(HISTORY_HEADER, "1:stale")
            .body(Body::empty())
            .unwrap(),
        StatusCode::BAD_REQUEST,
        "ClientError",
    )
    .await;

    assert_json_error(
        router,
        Request::builder()
            .method(Method::PUT)
            .uri("/vaults/test/file-manifest")
            .header(header::AUTHORIZATION, "Bearer admin")
            .header(header::CONTENT_TYPE, "application/json")
            .header("Device-Id", "one")
            .header("Device-Id", "two")
            .body(Body::from(
                json!({
                    "requestId": uuid::Uuid::new_v4(),
                    "parentFileManifestId": 0,
                    "changes": {}
                })
                .to_string(),
            ))
            .unwrap(),
        StatusCode::BAD_REQUEST,
        "ClientError",
    )
    .await;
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
            "/vaults/ghost/events-since?after=0".to_owned(),
            None,
            StatusCode::OK,
        ),
        (
            "/vaults/ghost/events-since?after=1".to_owned(),
            None,
            StatusCode::CONFLICT,
        ),
        (
            format!("/vaults/ghost/documents/{doc}/metadata"),
            None,
            StatusCode::NOT_FOUND,
        ),
        (
            format!("/vaults/ghost/documents/{doc}/history"),
            None,
            StatusCode::NOT_FOUND,
        ),
        (
            format!("/vaults/ghost/documents/{doc}/versions/1/content"),
            None,
            StatusCode::NOT_FOUND,
        ),
        (
            format!("/vaults/ghost/documents/{doc}"),
            Some(json!({
                "requestId": uuid::Uuid::new_v4(),
                "parentVersionId": 1,
                "content": { "type": "Snapshot", "value": "" }
            })),
            StatusCode::NOT_FOUND,
        ),
        (
            "/vaults/ghost/file-manifest".to_owned(),
            Some(json!({
                "requestId": uuid::Uuid::new_v4(),
                "parentFileManifestId": 5,
                "changes": {}
            })),
            StatusCode::OK,
        ),
        (
            "/vaults/ghost/file-manifest".to_owned(),
            Some(json!({
                "requestId": uuid::Uuid::new_v4(),
                "parentFileManifestId": 0,
                "changes": {},
                "directoryChanges": { "../bad": true }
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
    assert_eq!(std::fs::read_dir(vaults_dir).unwrap().count(), 0);
}

#[tokio::test]
async fn configured_cors_normalizes_case_and_default_ports() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().join("databases");
    config.server.cors_allowed_origins = serde_json::from_value(json!([
        "HTTPS://Notes.Example.ORG:443",
        "HTTP://Local.Test:80"
    ]))
    .unwrap();
    let router = build_router(AppState::try_new(config).await.unwrap());

    for origin in ["https://notes.example.org", "http://local.test"] {
        let response = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::OPTIONS)
                    .uri("/vaults/test/config")
                    .header("origin", origin)
                    .header("access-control-request-method", "GET")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.headers()["access-control-allow-origin"], origin);
    }
}

#[tokio::test]
async fn websocket_sends_close_frames_on_errors_and_graceful_shutdown() {
    use futures_util::{SinkExt as _, StreamExt as _};
    use std::time::Duration;
    use tokio_tungstenite::{
        connect_async,
        tungstenite::{Message, protocol::frame::coding::CloseCode},
    };

    let directory = tempfile::tempdir().unwrap();
    let state = app_state(&directory).await;
    let router = build_router(Arc::clone(&state));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("ws://{}/vaults/fresh/ws", listener.local_addr().unwrap());
    let server = tokio::spawn(axum::serve(listener, router).into_future());

    tokio::time::timeout(Duration::from_secs(5), async {
        // Invalid token -> Policy Violation close frame with reason.
        let (mut bad_auth, _) = connect_async(&url).await.unwrap();
        bad_auth
            .send(Message::text(
                r#"{"type":"handshake","deviceId":"dev","token":"wrong"}"#,
            ))
            .await
            .unwrap();
        let Message::Close(Some(frame)) = bad_auth.next().await.unwrap().unwrap() else {
            panic!("expected close frame for bad token");
        };
        assert_eq!(frame.code, CloseCode::Policy);
        assert_eq!(frame.reason, "Authentication failed");

        // Forbidden vault -> Policy Violation close frame with permission reason.
        let (mut forbidden, _) = connect_async(&url).await.unwrap();
        forbidden
            .send(Message::text(
                r#"{"type":"handshake","deviceId":"dev","token":"mixed"}"#,
            ))
            .await
            .unwrap();
        let Message::Close(Some(frame)) = forbidden.next().await.unwrap().unwrap() else {
            panic!("expected close frame for forbidden vault");
        };
        assert_eq!(frame.code, CloseCode::Policy);
        assert_eq!(frame.reason, "Permission denied");

        // Valid connection to fresh vault receives head 0 without creating DB file,
        // and receives CloseCode::Away on graceful shutdown.
        let (mut socket, _) = connect_async(&url).await.unwrap();
        socket
            .send(Message::text(
                r#"{"type":"handshake","deviceId":"desktop","token":"admin"}"#,
            ))
            .await
            .unwrap();
        let initial = socket.next().await.unwrap().unwrap().into_text().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&initial).unwrap(),
            json!({"type": "vaultChanged", "headEventId": 0})
        );
        let vaults_dir = directory.path().join("databases").join("vaults");
        assert_eq!(std::fs::read_dir(vaults_dir).unwrap().count(), 0);

        // Graceful shutdown closes the WebSocket cleanly and drains background tasks.
        state.begin_shutdown();
        let Message::Close(Some(frame)) = socket.next().await.unwrap().unwrap() else {
            panic!("expected Away close frame on shutdown");
        };
        assert_eq!(frame.code, CloseCode::Away);
        assert_eq!(frame.reason, "Server shutting down");
        drop(socket);
        state.drain_background_tasks().await;
    })
    .await
    .unwrap();

    server.abort();
}
