use super::{app, assert_json_error, request};
use crate::{app_state::AppState, config::Config, server::build_router};
use axum::{
    body::{Body, to_bytes},
    extract::Request,
    http::{self, Method, StatusCode, header},
};
use serde_json::{Value, json};
use tower::ServiceExt as _;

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
async fn http_keeps_unicode_vaults_separate_across_restart() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let document = uuid::Uuid::new_v4();
    let composed = format!("/vaults/caf%C3%A9/documents/{document}");
    let decomposed = format!("/vaults/cafe%CC%81/documents/{document}");
    let push = json!({
        "requestId": uuid::Uuid::new_v4(),
        "deviceId": "test",
        "baseStateTag": "0:empty",
        "parentVersionId": null,
        "path": "hello.md",
        "content": "hello"
    });

    let (status, accepted) = request(router, &composed, "composed", Some(push)).await;
    assert_eq!(status, StatusCode::OK);

    let version_id = accepted["document"]["contentVersion"].as_i64().unwrap();

    let reopened = app(&directory).await;

    assert_eq!(
        request(
            reopened.clone(),
            &format!("{composed}/history?page_size=1"),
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
            &format!("{decomposed}/history?page_size=1"),
            "decomposed",
            None
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );

    let (status, history) = request(
        reopened.clone(),
        &format!("{composed}/history?page_size=1"),
        "composed",
        None,
    )
    .await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(history[0]["vaultUpdateId"], version_id);
    assert_eq!(history[0]["contentSize"], 5);

    let response = reopened
        .oneshot(
            Request::builder()
                .uri(format!(
                    "{composed}/versions/{version_id}/content?baseStateTag={}",
                    history[0]["stateTag"].as_str().unwrap()
                ))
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
async fn configured_cors_controls_preflight_and_response_headers() {
    let directory = tempfile::tempdir().unwrap();

    for allowed_origins in [vec!["app://notes.example"], vec![]] {
        let mut config = Config::default();
        config.database.databases_directory_path = directory.path().join("databases");
        config.server.cors_allowed_origins =
            serde_json::from_value(json!(allowed_origins)).unwrap();

        let router = build_router(AppState::try_new(config).await.unwrap());

        for origin in ["app://notes.example", "https://other.example"] {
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
                    .contains("etag")
            );
        }
    }
}

#[tokio::test]
async fn browser_preflight_and_authenticated_put_use_the_production_router() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let doc = uuid::Uuid::new_v4();
    let path = format!("/vaults/test/documents/{doc}");
    let origin = "https://client.example";

    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri(&path)
                .header("Origin", origin)
                .header("Access-Control-Request-Method", "PUT")
                .header(
                    "Access-Control-Request-Headers",
                    "authorization,content-type,if-none-match",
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

    let mut allowed_headers: Vec<_> = headers["access-control-allow-headers"]
        .to_str()
        .unwrap()
        .split(',')
        .map(str::trim)
        .collect();
    allowed_headers.sort_unstable();

    assert_eq!(
        allowed_headers,
        ["authorization", "content-type", "if-none-match"]
    );

    let body = json!({
        "requestId": uuid::Uuid::new_v4(),
        "deviceId": "browser",
        "baseStateTag": "0:empty",
        "parentVersionId": null,
        "path": "a.md",
        "content": ""
    });

    let response = router
        .oneshot(super::put(
            Request::builder()
                .uri(&path)
                .header("Origin", origin)
                .header("Authorization", "Bearer admin"),
            body,
        ))
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["access-control-allow-origin"], "*");
    assert!(
        response.headers()["access-control-expose-headers"]
            .to_str()
            .unwrap()
            .contains("etag")
    );

    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();

    assert_eq!(body["type"], "Accepted");
    assert_eq!(body["document"]["deviceId"], "browser");
    assert_eq!(body["document"]["version"], 1);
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
                .uri(format!("/vaults/test/documents/{}", uuid::Uuid::new_v4()))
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
    assert!((1..=15_000).contains(&body["cursorHeartbeatMs"].as_u64().unwrap()));
    assert_eq!(
        body["supportedApiVersion"],
        json!(crate::consts::SUPPORTED_API_VERSION)
    );
}

#[tokio::test]
async fn missing_auth_returns_structured_errors() {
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
}

#[tokio::test]
async fn uploads_require_a_nonblank_device_id_in_metadata() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let path = format!("/vaults/test/documents/{}", uuid::Uuid::new_v4());
    let mut push = json!({
        "requestId": uuid::Uuid::new_v4(),
        "baseStateTag": "0:empty",
        "parentVersionId": null,
        "path": "a.md",
        "content": ""
    });

    let (status, body) = request(router.clone(), &path, "admin", Some(push.clone())).await;

    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(body["errorType"], "UnprocessableEntity");

    for id in ["", "  \t"] {
        push["deviceId"] = json!(id);

        let (status, body) = request(router.clone(), &path, "admin", Some(push.clone())).await;

        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["errorType"], "ClientError");
    }
}

#[tokio::test]
async fn rejects_duplicate_protocol_headers_and_negative_parents() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;
    let doc = uuid::Uuid::new_v4();

    let (status, body) = request(
        router.clone(),
        &format!("/vaults/test/documents/{doc}"),
        "admin",
        Some(json!({
            "requestId": uuid::Uuid::new_v4(),
            "deviceId": "test",
            "baseStateTag": "0:empty",
            "parentVersionId": -1,
            "path": "a.md",
            "content": ""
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
        router,
        super::put(
            Request::builder()
                .uri(format!("/vaults/test/documents/{doc}"))
                .header(header::AUTHORIZATION, "Bearer admin")
                .header(header::CONTENT_TYPE, super::MULTIPART),
            json!({
                "requestId": uuid::Uuid::new_v4(),
                "deviceId": "test",
                "baseStateTag": "0:empty",
                "parentVersionId": null,
                "path": "a.md",
                "content": ""
            }),
        ),
        StatusCode::BAD_REQUEST,
        "ClientError",
    )
    .await;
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
async fn snapshot_query_rejects_unknown_fields() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;

    for query in ["base_state_tag=0:empty", "baseStateTag=0:empty&extra=1"] {
        let (status, body) = request(
            router.clone(),
            &format!("/vaults/test/vault-snapshot?{query}"),
            "admin",
            None,
        )
        .await;

        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["errorType"], "ClientError");
    }
}

#[tokio::test]
async fn every_protected_route_authenticates_before_validating_inputs() {
    let directory = tempfile::tempdir().unwrap();
    let router = app(&directory).await;

    for (method, path) in [
        (Method::GET, "vault-snapshot?bad=1"),
        (Method::GET, "documents/invalid/history?page_size=bad"),
        (Method::GET, "documents/invalid/upload-status?requestId=bad"),
        (Method::GET, "documents/invalid/versions/bad/content"),
        (Method::PUT, "documents/invalid"),
    ] {
        assert_json_error(
            router.clone(),
            Request::builder()
                .method(method)
                .uri(format!("/vaults/test/{path}"))
                .body(Body::from("not JSON"))
                .unwrap(),
            StatusCode::UNAUTHORIZED,
            "Unauthenticated",
        )
        .await;
    }
}
