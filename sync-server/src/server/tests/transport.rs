use super::{assert_json_error, request};
use crate::{
    app_state::AppState,
    config::Config,
    server::{build_router, serve_with_shutdown, timed_write::TimedWriteListener},
};
use axum::{
    body::{Body, to_bytes},
    extract::Request,
    http::{Method, StatusCode, header},
    serve::Listener,
};
use serde_json::json;
use std::{io, sync::Arc, time::Duration};
use tokio::sync::oneshot;
use tower::ServiceExt as _;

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
                "requestId": uuid::Uuid::new_v4(),
                "baseStateTag": "0:empty",
                "parentVersionId": null,
                "path": "a.md",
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
            "baseStateTag": "0:empty",
            "parentVersionId": null,
            "path": "hello.md",
            "content": { "type": "Snapshot", "value": "aGVsbG8=" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let version = accepted["document"]["contentVersion"].as_i64().unwrap();
    let tag = accepted["stateTag"].as_str().unwrap();

    let response = router
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/vaults/test/documents/{doc}/versions/{version}/content?baseStateTag={tag}"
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
async fn structured_json_errors_for_extractor_rejections_and_timeouts() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().join("databases");
    config.server.max_body_size_mb = 1;
    config.server.response_timeout = std::time::Duration::from_millis(50);
    let token = config.users[0].token.clone();
    let state = AppState::try_new(config).await.unwrap();
    let router = build_router(Arc::clone(&state));

    let doc_uri = format!("/vaults/test/documents/{}", uuid::Uuid::new_v4());

    assert_json_error(
        router.clone(),
        Request::builder()
            .method(Method::PUT)
            .uri(&doc_uri)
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
            .uri(&doc_uri)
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
            .uri(&doc_uri)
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
            .uri(&doc_uri)
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .header("Device-Id", "test")
            .body(Body::from(
                json!({
                    "requestId": uuid::Uuid::new_v4(),
                    "baseStateTag": "0:empty",
                    "parentVersionId": null,
                    "path": "a.md",
                    "content": { "type": "Snapshot", "value": "" }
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
async fn stalled_download_times_out_and_releases_slot() {
    use futures_util::StreamExt as _;

    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().to_owned();
    config.server.max_concurrent_uploads = 1;
    let token = config.users[0].token.clone();
    let mut state = AppState::try_new(config).await.unwrap();
    let doc = uuid::Uuid::new_v4();
    let encoded = base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        vec![b'a'; 128 * 1024],
    );
    let (status, accepted) = request(
        build_router(Arc::clone(&state)),
        &format!("/vaults/test/documents/{doc}"),
        &token,
        Some(json!({
            "requestId": uuid::Uuid::new_v4(),
            "baseStateTag": "0:empty",
            "parentVersionId": null,
            "path": "big.bin",
            "content": { "type": "Snapshot", "value": encoded }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let version = accepted["document"]["contentVersion"].as_i64().unwrap();
    let tag = accepted["stateTag"].as_str().unwrap();

    // The vault pool is already open; lower response_timeout so only the stalled body exceeds it.
    Arc::get_mut(&mut state).unwrap().config.response_timeout = Duration::from_millis(150);
    let router = build_router(Arc::clone(&state));
    let response = router
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/vaults/test/documents/{doc}/versions/{version}/content?baseStateTag={tag}"
                ))
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(state.download_slots.available_permits(), 0);

    let mut stream = response.into_body().into_data_stream();
    let first = stream.next().await.unwrap().unwrap();
    assert_eq!(first.len(), 64 * 1024);

    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(stream.next().await.unwrap().is_err());
    drop(stream);
    assert_eq!(state.download_slots.available_permits(), 1);
}

#[tokio::test]
async fn shutdown_bounds_stalled_http() {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, DuplexStream};

    struct DuplexListener {
        rx: tokio::sync::mpsc::Receiver<DuplexStream>,
    }

    impl Listener for DuplexListener {
        type Io = DuplexStream;
        type Addr = &'static str;

        async fn accept(&mut self) -> (Self::Io, Self::Addr) {
            match self.rx.recv().await {
                Some(stream) => (stream, "duplex"),
                None => std::future::pending().await,
            }
        }

        fn local_addr(&self) -> io::Result<Self::Addr> {
            Ok("duplex")
        }
    }

    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().to_owned();
    let token = config.users[0].token.clone();
    let state = AppState::try_new(config).await.unwrap();
    let router = build_router(Arc::clone(&state));
    let doc = uuid::Uuid::new_v4();
    let encoded = base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        vec![b'b'; 128 * 1024],
    );
    let (status, accepted) = request(
        router.clone(),
        &format!("/vaults/test/documents/{doc}"),
        &token,
        Some(json!({
            "requestId": uuid::Uuid::new_v4(),
            "baseStateTag": "0:empty",
            "parentVersionId": null,
            "path": "stalled.bin",
            "content": { "type": "Snapshot", "value": encoded }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let version = accepted["document"]["contentVersion"].as_i64().unwrap();
    let tag = accepted["stateTag"].as_str().unwrap();

    let (conn_tx, conn_rx) = tokio::sync::mpsc::channel(4);
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let server = tokio::spawn(serve_with_shutdown(
        TimedWriteListener::new(DuplexListener { rx: conn_rx }, Duration::from_secs(30)),
        router,
        Arc::clone(&state),
        async move {
            let _ = shutdown_rx.await;
        },
        Duration::from_millis(60),
    ));

    let (mut client, server_io) = tokio::io::duplex(1024);
    conn_tx.send(server_io).await.unwrap();
    client
        .write_all(
            format!(
                "GET /vaults/test/documents/{doc}/versions/{version}/content?baseStateTag={tag} HTTP/1.1\r\n\
                 Host: localhost\r\n\
                 Authorization: Bearer {token}\r\n\r\n"
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    // Read just the start of the response so the server begins writing and stalls on the full buffer.
    let mut prefix = [0u8; 16];
    client.read_exact(&mut prefix).await.unwrap();
    assert!(prefix.starts_with(b"HTTP/1.1 200 OK"));

    shutdown_tx.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(2), server)
        .await
        .expect("shutdown should not hang on stalled HTTP downloads")
        .unwrap()
        .unwrap();
    drop(client);
}

#[tokio::test]
async fn missing_json_content_type_rejects_without_waiting_for_upload_slot() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().to_owned();
    config.server.max_concurrent_uploads = 1;
    config.server.response_timeout = Duration::from_secs(5);
    let token = config.users[0].token.clone();
    let state = AppState::try_new(config).await.unwrap();
    let _held = state.upload_slots.clone().acquire_owned().await.unwrap();

    let router = build_router(state);
    assert_json_error(
        router,
        Request::builder()
            .method(Method::PUT)
            .uri(format!("/vaults/test/documents/{}", uuid::Uuid::new_v4()))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header("Device-Id", "test")
            .body(Body::from("{}"))
            .unwrap(),
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        "UnsupportedMediaType",
    )
    .await;
}
