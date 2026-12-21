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
    let builder = Request::builder()
        .uri(path)
        .header(http::header::AUTHORIZATION, format!("Bearer {token}"))
        .header("Device-Id", device);
    let request = if let Some(metadata) = body {
        put(builder, metadata)
    } else {
        builder.body(Body::empty()).unwrap()
    };

    let response = app.oneshot(request).await.unwrap();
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

const MULTIPART: &str = "multipart/form-data; boundary=test-boundary";

fn multipart(fields: &[(&str, &[u8])]) -> Vec<u8> {
    let mut body = Vec::new();

    for (name, bytes) in fields {
        let header =
            format!("--test-boundary\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n");

        body.extend_from_slice(header.as_bytes());
        body.extend_from_slice(bytes);
        body.extend_from_slice(b"\r\n");
    }

    body.extend_from_slice(b"--test-boundary--\r\n");
    body
}

fn document_form(mut metadata: Value) -> Vec<u8> {
    use sha2::{Digest as _, Sha256};

    // Leave invalid inline content in the JSON so the server can reject it.
    if !metadata["content"].is_string() {
        return multipart(&[("metadata", metadata.to_string().as_bytes())]);
    }

    let content = metadata.as_object_mut().unwrap().remove("content").unwrap();
    let bytes = content.as_str().unwrap().as_bytes();
    let hash = hex::encode(Sha256::digest(bytes));

    multipart(&[
        ("metadata", metadata.to_string().as_bytes()),
        ("sha256", hash.as_bytes()),
        ("file", bytes),
    ])
}

fn put(builder: http::request::Builder, metadata: Value) -> Request {
    builder
        .method(Method::PUT)
        .header(http::header::CONTENT_TYPE, MULTIPART)
        .body(Body::from(document_form(metadata)))
        .unwrap()
}
