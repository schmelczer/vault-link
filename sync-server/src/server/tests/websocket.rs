use futures_util::{SinkExt as _, StreamExt as _};
use std::time::Duration;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{
        Message,
        protocol::{CloseFrame, frame::coding::CloseCode},
    },
};

use super::{app_state, request};
use crate::server::build_router;
use axum::{Router, http::StatusCode};
use serde_json::{Value, json};
use std::sync::Arc;

async fn start_server(
    router: Router,
    vault: &str,
) -> (String, tokio::task::JoinHandle<std::io::Result<()>>) {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("ws://{}/vaults/{vault}/ws", listener.local_addr().unwrap());
    let server = tokio::spawn(axum::serve(listener, router).into_future());

    (url, server)
}

#[tokio::test]
async fn websocket_control_frames_and_initial_watermark() {
    let directory = tempfile::tempdir().unwrap();
    let state = app_state(&directory).await;
    let vault = crate::vault::ids::VaultId::parse("test").unwrap();
    let router = build_router(Arc::clone(&state));

    for name in ["one.md", "two.md"] {
        let (status, _) = request(
            router.clone(),
            &format!("/vaults/test/documents/{}", uuid::Uuid::new_v4()),
            "admin",
            Some(json!({
                "requestId": uuid::Uuid::new_v4(),
                "deviceId": "test",
                "baseStateTag": "0:empty",
                "parentVersionId": null,
                "path": name,
                "content": ""
            })),
        )
        .await;

        assert_eq!(status, StatusCode::OK);
    }

    let (url, server) = start_server(router.clone(), "test").await;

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
        state.vault_hubs.notify_about_vault_update(&vault, 1);

        assert!(
            tokio::time::timeout(Duration::from_millis(100), socket.next())
                .await
                .is_err()
        );

        let (status, _) = request(
            router,
            &format!("/vaults/test/documents/{}", uuid::Uuid::new_v4()),
            "admin",
            Some(json!({
                "requestId": uuid::Uuid::new_v4(),
                "deviceId": "test",
                "baseStateTag": "0:empty",
                "parentVersionId": null,
                "path": "three.md",
                "content": ""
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
async fn binary_frames_use_the_close_code_for_the_current_handshake_phase() {
    let directory = tempfile::tempdir().unwrap();
    let state = app_state(&directory).await;
    let (url, server) = start_server(build_router(state), "test").await;

    for (authenticated, code, reason) in [
        (false, CloseCode::Policy, "Expected text handshake"),
        (
            true,
            CloseCode::Unsupported,
            "Binary frames are not supported",
        ),
    ] {
        let (mut socket, _) = connect_async(&url).await.unwrap();

        if authenticated {
            socket
                .send(Message::text(
                    r#"{"type":"handshake","deviceId":"desktop","token":"admin"}"#,
                ))
                .await
                .unwrap();

            assert!(matches!(socket.next().await, Some(Ok(Message::Text(_)))));
        }

        socket.send(Message::binary(vec![1])).await.unwrap();

        let Message::Close(Some(frame)) = socket.next().await.unwrap().unwrap() else {
            panic!("expected close frame after binary message");
        };

        assert_eq!(frame.code, code);
        assert_eq!(frame.reason, reason);
    }

    server.abort();
}

#[tokio::test]
async fn websocket_sends_close_frames_on_errors_and_graceful_shutdown() {
    let directory = tempfile::tempdir().unwrap();
    let state = app_state(&directory).await;
    let router = build_router(Arc::clone(&state));

    let (url, server) = start_server(router, "fresh").await;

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

        // Oversized handshake frame -> Message Too Big close frame, not 1011.
        let (mut oversized_hs, _) = connect_async(&url).await.unwrap();

        oversized_hs
            .send(Message::text(
                "x".repeat(crate::consts::MAX_SOCKET_MESSAGE_BYTES + 1),
            ))
            .await
            .unwrap();

        let Message::Close(Some(frame)) = oversized_hs.next().await.unwrap().unwrap() else {
            panic!("expected close frame for oversized handshake");
        };

        assert_eq!(frame.code, CloseCode::Size);

        // Oversized post-handshake frame -> Message Too Big close frame.
        let (mut oversized_msg, _) = connect_async(&url).await.unwrap();

        oversized_msg
            .send(Message::text(
                r#"{"type":"handshake","deviceId":"big","token":"admin"}"#,
            ))
            .await
            .unwrap();

        let _ = oversized_msg.next().await.unwrap().unwrap();

        oversized_msg
            .send(Message::text(
                "x".repeat(crate::consts::MAX_SOCKET_MESSAGE_BYTES + 1),
            ))
            .await
            .unwrap();

        let Message::Close(Some(frame)) = oversized_msg.next().await.unwrap().unwrap() else {
            panic!("expected close frame for oversized post-handshake frame");
        };

        assert_eq!(frame.code, CloseCode::Size);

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

        assert_eq!(
            std::fs::read_dir(vaults_dir)
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect::<Vec<_>>(),
            [".server.lock"]
        );

        // Graceful shutdown closes the WebSocket cleanly and drains background tasks.
        state.shutdown.begin();

        let Message::Close(Some(frame)) = socket.next().await.unwrap().unwrap() else {
            panic!("expected Away close frame on shutdown");
        };

        assert_eq!(frame.code, CloseCode::Away);
        assert_eq!(frame.reason, "Server shutting down");

        drop(socket);
        state.shutdown.drain().await;
    })
    .await
    .unwrap();

    server.abort();
}

#[tokio::test]
async fn cursor_changes_reach_peers_without_echoing_to_the_sender() {
    let directory = tempfile::tempdir().unwrap();
    let (url, server) = start_server(build_router(app_state(&directory).await), "test").await;

    tokio::time::timeout(Duration::from_secs(5), async {
        let (mut sender, _) = connect_async(&url).await.unwrap();
        let (mut peer, _) = connect_async(&url).await.unwrap();

        for (socket, device) in [(&mut sender, "phone"), (&mut peer, "desktop")] {
            socket
                .send(Message::text(
                    json!({
                        "type": "handshake", "deviceId": device, "token": "admin",
                    })
                    .to_string(),
                ))
                .await
                .unwrap();

            let head = socket.next().await.unwrap().unwrap().into_text().unwrap();

            assert_eq!(
                serde_json::from_str::<Value>(&head).unwrap()["type"],
                "vaultChanged"
            );
        }

        let update = Message::text(
            json!({
                "type": "cursorPositions",
                "documentsWithCursors": [{
                    "documentId": uuid::Uuid::new_v4(), "relativePath": "a.md",
                    "vaultUpdateId": null, "cursors": [{"start": 1, "end": 2}],
                }]
            })
            .to_string(),
        );

        sender.send(update.clone()).await.unwrap();

        let received = peer.next().await.unwrap().unwrap().into_text().unwrap();
        let snapshot = serde_json::from_str::<Value>(&received).unwrap();

        assert_eq!(snapshot["type"], "cursorPositions");
        assert_eq!(snapshot["clients"][0]["deviceId"], "phone");

        // A ping acts as a barrier for both the initial update and a duplicate.
        sender.send(update).await.unwrap();

        sender
            .send(Message::text(r#"{"type":"ping"}"#))
            .await
            .unwrap();

        let reply = sender.next().await.unwrap().unwrap().into_text().unwrap();

        assert_eq!(
            serde_json::from_str::<Value>(&reply).unwrap(),
            json!({"type": "pong"})
        );

        sender.close(None).await.unwrap();
        let cleared = peer.next().await.unwrap().unwrap().into_text().unwrap();

        assert_eq!(
            serde_json::from_str::<Value>(&cleared).unwrap(),
            json!({"type": "cursorPositions", "clients": []})
        );
    })
    .await
    .unwrap();

    server.abort();
}
