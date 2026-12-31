use super::{MULTIPART, assert_json_error, document_form, multipart, request};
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
use std::{io, num::NonZeroUsize, sync::Arc, time::Duration};
use tokio::sync::oneshot;
use tower::ServiceExt as _;

#[tokio::test]
async fn upload_admission_precedes_reading_the_body() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().to_owned();

    let token = config.users[0].token.clone();
    let state = AppState::try_new(config).await.unwrap();
    let held = state.acquire_transfer().await.unwrap();
    let (read, mut observed) = tokio::sync::oneshot::channel();
    let body = Body::from_stream(futures_util::stream::once(async move {
        read.send(()).unwrap();

        Ok::<_, std::convert::Infallible>(document_form(json!({
            "requestId": uuid::Uuid::new_v4(),
            "deviceId": "test",
            "baseStateTag": "0:empty",
            "parentVersionId": null,
            "path": "a.md",
            "content": "hello"
        })))
    }));
    let request = Request::builder()
        .method(Method::PUT)
        .uri(format!("/vaults/test/documents/{}", uuid::Uuid::new_v4()))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, MULTIPART)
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
            "deviceId": "test",
            "baseStateTag": "0:empty",
            "parentVersionId": null,
            "path": "hello.md",
            "content": "hello"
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
    assert_eq!(state.transfer_slots.available_permits(), 0);

    let bytes = to_bytes(response.into_body(), 1024).await.unwrap();

    assert_eq!(bytes.as_ref(), b"hello");
    assert_eq!(state.transfer_slots.available_permits(), 1);
}

#[tokio::test]
async fn structured_json_errors_for_extractor_rejections_and_timeouts() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().join("databases");
    config.server.max_body_size_mb = NonZeroUsize::new(1);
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
            .header(header::CONTENT_TYPE, MULTIPART)
            .body(Body::empty())
            .unwrap(),
        StatusCode::BAD_REQUEST,
        "ClientError",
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

    let _held = state.acquire_transfer().await.unwrap();

    assert_json_error(
        router,
        Request::builder()
            .method(Method::PUT)
            .uri(&doc_uri)
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, MULTIPART)
            .body(Body::empty())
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

    let token = config.users[0].token.clone();
    let mut state = AppState::try_new(config).await.unwrap();
    let doc = uuid::Uuid::new_v4();
    let content = "a".repeat(128 * 1024);

    let (status, accepted) = request(
        build_router(Arc::clone(&state)),
        &format!("/vaults/test/documents/{doc}"),
        &token,
        Some(json!({
            "requestId": uuid::Uuid::new_v4(),
            "deviceId": "test",
            "baseStateTag": "0:empty",
            "parentVersionId": null,
            "path": "big.bin",
            "content": content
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
    assert_eq!(state.transfer_slots.available_permits(), 0);

    let mut stream = response.into_body().into_data_stream();
    let first = stream.next().await.unwrap().unwrap();

    assert_eq!(first.len(), 64 * 1024);

    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(stream.next().await.unwrap().is_err());

    drop(stream);
    assert_eq!(state.transfer_slots.available_permits(), 1);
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
    let content = "b".repeat(128 * 1024);

    let (status, accepted) = request(
        router.clone(),
        &format!("/vaults/test/documents/{doc}"),
        &token,
        Some(json!({
            "requestId": uuid::Uuid::new_v4(),
            "deviceId": "test",
            "baseStateTag": "0:empty",
            "parentVersionId": null,
            "path": "stalled.bin",
            "content": content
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
async fn invalid_content_types_are_rejected_before_waiting_for_a_transfer_slot() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().to_owned();
    config.server.response_timeout = Duration::from_secs(5);

    let token = config.users[0].token.clone();
    let state = AppState::try_new(config).await.unwrap();
    let _held = state.acquire_transfer().await.unwrap();

    let router = build_router(state);

    for (content_type, status, kind) in [
        (
            "application/json",
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "UnsupportedMediaType",
        ),
        (
            "application/octet-stream",
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "UnsupportedMediaType",
        ),
        (
            "multipart/form-data",
            StatusCode::BAD_REQUEST,
            "ClientError",
        ),
    ] {
        let req = Request::builder()
            .method(Method::PUT)
            .uri(format!("/vaults/test/documents/{}", uuid::Uuid::new_v4()))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, content_type)
            .body(Body::empty())
            .unwrap();

        assert_json_error(router.clone(), req, status, kind).await;
    }
}

#[tokio::test]
async fn oversized_multipart_requests_are_refused_before_the_body_is_read() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().to_owned();
    config.server.max_body_size_mb = NonZeroUsize::new(1);

    let token = config.users[0].token.clone();
    let router = build_router(AppState::try_new(config).await.unwrap());
    let body = Body::from_stream(futures_util::stream::poll_fn(
        |_| -> std::task::Poll<Option<io::Result<Vec<u8>>>> {
            panic!("the client is still waiting for permission to send its file")
        },
    ));
    let request = Request::builder()
        .method(Method::PUT)
        .uri(format!("/vaults/test/documents/{}", uuid::Uuid::new_v4()))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, MULTIPART)
        .header(header::EXPECT, "100-continue")
        .header(header::CONTENT_LENGTH, 1024 * 1024 + 64 * 1024 + 1)
        .body(body)
        .unwrap();

    assert_json_error(
        router,
        request,
        StatusCode::PAYLOAD_TOO_LARGE,
        "PayloadTooLarge",
    )
    .await;
}

#[tokio::test]
async fn binary_upload_checks_hash_size_and_receipt_before_publishing_chunks() {
    use sha2::{Digest as _, Sha256};

    let directory = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.database.databases_directory_path = directory.path().to_owned();
    config.server.max_body_size_mb = NonZeroUsize::new(1);

    let token = config.users[0].token.clone();
    let state = AppState::try_new(config).await.unwrap();
    let router = build_router(state);
    let path = format!("/vaults/test/documents/{}", uuid::Uuid::new_v4());
    let metadata = json!({
        "requestId": uuid::Uuid::new_v4(),
        "deviceId": "test",
        "path": "café.bin",
        "parentVersionId": null,
        "baseStateTag": "0:empty"
    })
    .to_string();

    let upload = |body: Body| {
        router.clone().oneshot(
            Request::builder()
                .method(Method::PUT)
                .uri(&path)
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, MULTIPART)
                .body(body)
                .unwrap(),
        )
    };

    let data: Vec<u8> = (0..=255).cycle().take(1024 * 1024).collect();
    let hash = hex::encode(Sha256::digest(&data));
    let form = |bytes: &[u8], digest: &str| {
        multipart(&[
            ("metadata", metadata.as_bytes()),
            ("sha256", digest.as_bytes()),
            ("file", bytes),
        ])
    };

    let bad = upload(Body::from(form(b"wrong", &hash))).await.unwrap();

    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);

    let big = upload(Body::from(form(&vec![1; data.len() + 1], &hash)))
        .await
        .unwrap();

    assert_eq!(big.status(), StatusCode::PAYLOAD_TOO_LARGE);

    let bytes = form(&data, &hash);
    let broken = Body::from_stream(futures_util::stream::iter([
        Ok(bytes[..80000].to_vec()),
        Err(io::Error::other("interrupted")),
    ]));

    assert_eq!(
        upload(broken).await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );

    let parts: Vec<_> = bytes
        .chunks(5011)
        .map(|part| Ok::<_, io::Error>(part.to_vec()))
        .collect();

    let accepted = upload(Body::from_stream(futures_util::stream::iter(parts)))
        .await
        .unwrap();

    assert_eq!(accepted.status(), StatusCode::OK);

    let result: serde_json::Value =
        serde_json::from_slice(&to_bytes(accepted.into_body(), 4096).await.unwrap()).unwrap();

    assert_eq!(result["document"]["version"], 1);
    assert_eq!(result["document"]["contentSize"], data.len());

    let retry = upload(Body::from(bytes)).await.unwrap();

    assert_eq!(retry.status(), StatusCode::OK);

    let replayed: serde_json::Value =
        serde_json::from_slice(&to_bytes(retry.into_body(), 4096).await.unwrap()).unwrap();

    assert_eq!(replayed, result);

    let changed = upload(Body::from(form(
        b"other",
        &hex::encode(Sha256::digest(b"other")),
    )))
    .await
    .unwrap();

    assert_eq!(changed.status(), StatusCode::BAD_REQUEST);

    let get = Request::builder()
        .uri(format!(
            "{path}/versions/1/content?baseStateTag={}",
            result["stateTag"].as_str().unwrap()
        ))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();

    let response = router.oneshot(get).await.unwrap();

    assert_eq!(
        response.headers()[header::CONTENT_LENGTH],
        data.len().to_string()
    );
    assert_eq!(
        to_bytes(response.into_body(), data.len()).await.unwrap(),
        data
    );
}

#[tokio::test]
async fn multipart_validates_the_entire_form_before_accepting_an_empty_file() {
    use sha2::{Digest as _, Sha256};

    let directory = tempfile::tempdir().unwrap();
    let router = super::app(&directory).await;
    let path = format!("/vaults/test/documents/{}", uuid::Uuid::new_v4());
    let metadata = json!({
        "requestId": uuid::Uuid::new_v4(),
        "deviceId": "test",
        "baseStateTag": "0:empty",
        "parentVersionId": null,
        "path": "empty.bin"
    })
    .to_string();
    let hash = hex::encode(Sha256::digest([]));
    let meta = ("metadata", metadata.as_bytes());
    let digest = ("sha256", hash.as_bytes());
    let file = ("file", &[][..]);
    let put = |body: Vec<u8>| {
        Request::builder()
            .method(Method::PUT)
            .uri(&path)
            .header(header::AUTHORIZATION, "Bearer admin")
            .header(header::CONTENT_TYPE, MULTIPART)
            .body(Body::from(body))
            .unwrap()
    };

    let mut truncated = multipart(&[meta, digest, file]);
    truncated.truncate(truncated.len() - 4);

    for body in [
        multipart(&[("metadata", b"{")]),
        multipart(&[file, digest]),
        multipart(&[meta, file]),
        multipart(&[meta, digest]),
        multipart(&[meta, ("sha256", b"invalid"), file]),
        multipart(&[meta, file, digest, meta]),
        multipart(&[meta, file, digest, file]),
        multipart(&[meta, file, digest, digest]),
        multipart(&[meta, file, digest, ("unknown", b"x")]),
        truncated,
    ] {
        assert_json_error(
            router.clone(),
            put(body),
            StatusCode::BAD_REQUEST,
            "ClientError",
        )
        .await;
    }

    assert_json_error(
        router.clone(),
        put(multipart(&[("metadata", &vec![b' '; 16 * 1024 + 1])])),
        StatusCode::PAYLOAD_TOO_LARGE,
        "PayloadTooLarge",
    )
    .await;

    let before = request(router.clone(), "/vaults/test/vault-snapshot", "admin", None).await;

    assert_eq!(before.1["headEventId"], 0);

    let response = router
        .oneshot(put(multipart(&[file, digest, meta])))
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
}
