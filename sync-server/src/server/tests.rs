mod access;
mod documents;
mod transport;
mod websocket;

use axum::{
    body::{Body, to_bytes},
    extract::Request,
    http::{self, Method, StatusCode},
};
use serde_json::{Value, json};
use tower::ServiceExt;

use crate::{app_state::AppState, config::Config, server::build_router};
use axum::Router;
use std::sync::Arc;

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
