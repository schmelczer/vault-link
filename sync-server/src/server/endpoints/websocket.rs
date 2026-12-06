use std::{sync::Arc, time::Duration};

use anyhow::{Context as _, Result, anyhow, bail};
use axum::{
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use futures_util::SinkExt as _;
use serde::{Deserialize, Serialize};
use tokio::time::{Instant, MissedTickBehavior};
use tracing::{debug, info};

use crate::{
    app_state::{
        AppState,
        database::{
            Database,
            models::{DeviceId, VaultUpdateId},
        },
        vault_hubs::{
            AuthenticatedSession, CursorPositionFromServer, DocumentWithCursors, VaultConnection,
        },
    },
    config::CorsAllowedOrigins,
    consts::{MAX_CURSOR_DOCUMENTS, MAX_CURSOR_SPANS, MAX_SOCKET_MESSAGE_BYTES},
    errors::SyncServerError,
    ids::{UserId, VaultId},
    server::auth::authenticate_user,
};

#[derive(Deserialize, Clone, Debug)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
struct WebSocketHandshake {
    token: String,
    device_id: DeviceId,
}

#[derive(Deserialize, Clone, Debug)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
struct CursorPositionFromClient {
    documents_with_cursors: Vec<DocumentWithCursors>,
}

impl CursorPositionFromClient {
    fn validate(&self) -> Result<()> {
        const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
        let documents = &self.documents_with_cursors;
        anyhow::ensure!(
            documents.len() <= MAX_CURSOR_DOCUMENTS
                && documents.iter().map(|d| d.cursors.len()).sum::<usize>() <= MAX_CURSOR_SPANS,
            "Cursor update exceeds the presence limit"
        );
        for document in documents {
            anyhow::ensure!(
                document
                    .vault_update_id
                    .is_none_or(|id| u64::try_from(id).is_ok_and(|id| id <= MAX_SAFE_INTEGER))
                    && document
                        .cursors
                        .iter()
                        .all(|span| span.start <= MAX_SAFE_INTEGER && span.end <= MAX_SAFE_INTEGER),
                "Cursor versions and offsets must be nonnegative JavaScript safe integers"
            );
        }
        Ok(())
    }
}

#[derive(Deserialize, Clone, Debug)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", tag = "type")]
enum WebSocketClientMessage {
    Handshake(WebSocketHandshake),
    CursorPositions(CursorPositionFromClient),
    Ping,
}

#[derive(Serialize, Clone, Debug)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", tag = "type")]
enum WebSocketServerMessage {
    VaultChanged {
        #[serde(rename = "headEventId")]
        head_event_id: VaultUpdateId,
    },
    CursorPositions(CursorPositionFromServer),
    Pong,
}

fn allows_origin(policy: &CorsAllowedOrigins, headers: &HeaderMap, uri: &Uri) -> bool {
    let mut origins = headers.get_all(header::ORIGIN).iter();
    let Some(origin) = origins.next() else {
        return true; // Native clients need no browser origin.
    };
    if origins.next().is_some() {
        return false;
    }
    if matches!(policy, CorsAllowedOrigins::Any)
        || matches!(policy, CorsAllowedOrigins::List(allowed) if allowed.contains(origin))
    {
        return true;
    }

    // Same-origin browsers may connect even when cross-origin access is disabled.
    let scheme = uri.scheme_str().unwrap_or("http");
    let Some(authority) = uri
        .authority()
        .map(axum::http::uri::Authority::as_str)
        .or_else(|| headers.get(header::HOST)?.to_str().ok())
    else {
        return false;
    };
    let default_port = if scheme == "https" { ":443" } else { ":80" };
    let authority = authority.strip_suffix(default_port).unwrap_or(authority);
    origin
        .as_bytes()
        .eq_ignore_ascii_case(format!("{scheme}://{authority}").as_bytes())
}

#[axum::debug_handler]
pub async fn websocket_handler(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    uri: Uri,
    vault_id: VaultId,
    State(state): State<Arc<AppState>>,
) -> Result<Response, SyncServerError> {
    debug!("Upgrading WebSocket connection for vault `{vault_id}`");

    if !allows_origin(&state.config.server.cors_allowed_origins, &headers, &uri) {
        return Err(SyncServerError::PermissionDeniedError(anyhow!(
            "WebSocket origin is not allowed"
        )));
    }

    let Some(connection) = state.vaults.try_admit(&vault_id) else {
        return Ok((
            StatusCode::TOO_MANY_REQUESTS,
            "Vault connection limit reached",
        )
            .into_response());
    };

    Ok(ws
        .max_frame_size(MAX_SOCKET_MESSAGE_BYTES)
        .max_message_size(MAX_SOCKET_MESSAGE_BYTES)
        .on_upgrade(move |socket| async move {
            if let Err(error) = serve_connection(state, socket, vault_id, connection).await {
                debug!("WebSocket disconnected: {error}");
            }
        }))
}

async fn serve_connection(
    state: Arc<AppState>,
    mut socket: WebSocket,
    vault: VaultId,
    mut connection: VaultConnection,
) -> Result<()> {
    let config = &state.config.server;
    let send_timeout = config.websocket_send_timeout;
    let cursor_timeout = state.config.database.cursor_timeout;
    let (handshake, user_name) = authenticate_handshake(&state, &vault, &mut socket).await?;
    let device_id = handshake.device_id;
    let AuthenticatedSession {
        session,
        mut updates,
        mut cursors,
        initial_cursors,
    } = connection.authenticate(device_id.clone());
    info!("WebSocket connected to vault {vault}");

    let initial_head = {
        let mut tx = state.database.create_readonly_transaction(&vault).await?;
        Database::get_latest_event_id(&mut tx).await?
    };
    send_vault_changed(&mut socket, initial_head, send_timeout).await?;
    if !initial_cursors.clients.is_empty() {
        send_other_clients_cursors(&initial_cursors, &device_id, &mut socket, send_timeout).await?;
    }

    let cursor_expiry = tokio::time::sleep(cursor_timeout);
    tokio::pin!(cursor_expiry);
    let mut has_active_cursors = false;

    let mut ping_interval = tokio::time::interval_at(
        Instant::now() + config.websocket_ping_interval,
        config.websocket_ping_interval,
    );
    ping_interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut awaiting_pong = false;

    loop {
        tokio::select! {
            changed = updates.changed() => {
                if changed.is_err() {
                    break;
                }
                let head_event_id = *updates.borrow_and_update();
                // A commit can be visible to the initial read before its notification arrives.
                if head_event_id <= initial_head {
                    continue;
                }
                send_vault_changed(&mut socket, head_event_id, send_timeout).await?;
            }
            changed = cursors.changed() => {
                if changed.is_err() {
                    break;
                }
                let update = cursors.borrow_and_update().clone();
                if update.origin_session != Some(session) {
                    send_other_clients_cursors(&update.positions, &device_id, &mut socket, send_timeout).await?;
                }
            }
            () = &mut cursor_expiry, if has_active_cursors => {
                has_active_cursors = false;
                connection.expire_cursors();
            }
            _ = ping_interval.tick() => {
                if awaiting_pong {
                    bail!("WebSocket keepalive ping timed out");
                }
                send_raw(Message::Ping(axum::body::Bytes::new()), &mut socket, send_timeout).await?;
                awaiting_pong = true;
            }
            incoming = socket.recv() => {
                awaiting_pong = false;
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if handle_client_text(
                            &text,
                            &user_name,
                            &device_id,
                            &connection,
                            &mut socket,
                            send_timeout,
                        )
                        .await?
                        {
                            cursor_expiry.as_mut().reset(Instant::now() + cursor_timeout);
                            has_active_cursors = true;
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) => {
                        flush_control_reply(&mut socket, send_timeout).await?;
                        break;
                    }
                    _ => break,
                }
            }
        }
    }

    Ok(())
}

/// Returns `true` when the message updated this connection's cursor presence.
async fn handle_client_text(
    text: &str,
    user_name: &UserId,
    device_id: &str,
    connection: &VaultConnection,
    socket: &mut WebSocket,
    send_timeout: Duration,
) -> Result<bool> {
    let message: WebSocketClientMessage =
        serde_json::from_str(text).context("Invalid client message")?;
    match message {
        WebSocketClientMessage::CursorPositions(positions) => {
            positions.validate()?;
            let snapshot =
                connection.update_cursors(user_name.clone(), positions.documents_with_cursors);
            send_other_clients_cursors(&snapshot, device_id, socket, send_timeout).await?;
            Ok(true)
        }
        WebSocketClientMessage::Ping => {
            send_message(&WebSocketServerMessage::Pong, socket, send_timeout).await?;
            Ok(false)
        }
        WebSocketClientMessage::Handshake(_) => bail!("Unexpected handshake"),
    }
}

async fn authenticate_handshake(
    state: &AppState,
    vault_id: &VaultId,
    socket: &mut WebSocket,
) -> Result<(WebSocketHandshake, UserId)> {
    let message = tokio::time::timeout(state.config.server.websocket_handshake_timeout, async {
        loop {
            match socket.recv().await.transpose()? {
                Some(Message::Text(text)) => return Ok(text),
                Some(Message::Ping(_) | Message::Pong(_)) => {}
                Some(Message::Close(_)) => {
                    flush_control_reply(socket, state.config.server.websocket_send_timeout).await?;
                    bail!("WebSocket closed before authentication");
                }
                _ => bail!("Expected a text handshake"),
            }
        }
    })
    .await
    .context("WebSocket handshake deadline expired")??;

    let message: WebSocketClientMessage =
        serde_json::from_str(&message).context("Failed to parse message")?;

    match message {
        WebSocketClientMessage::Handshake(handshake) => {
            let user_name = authenticate_user(state, &handshake.token, vault_id)
                .map_err(|err| anyhow!("{err}"))?;
            Ok((handshake, user_name.clone()))
        }
        WebSocketClientMessage::CursorPositions(_) | WebSocketClientMessage::Ping => {
            bail!("Expected a handshake message")
        }
    }
}

async fn send_vault_changed(
    socket: &mut WebSocket,
    head_event_id: VaultUpdateId,
    send_timeout: Duration,
) -> Result<()> {
    send_message(
        &WebSocketServerMessage::VaultChanged { head_event_id },
        socket,
        send_timeout,
    )
    .await
}

async fn send_other_clients_cursors(
    positions: &CursorPositionFromServer,
    own_device_id: &str,
    socket: &mut WebSocket,
    send_timeout: Duration,
) -> Result<()> {
    let filtered = CursorPositionFromServer {
        clients: positions
            .clients
            .iter()
            .filter(|client| client.device_id != own_device_id)
            .cloned()
            .collect(),
    };
    send_message(
        &WebSocketServerMessage::CursorPositions(filtered),
        socket,
        send_timeout,
    )
    .await
}

async fn send_message(
    update: &WebSocketServerMessage,
    socket: &mut WebSocket,
    send_timeout: Duration,
) -> Result<()> {
    let serialized = serde_json::to_string(update).context("Failed to serialize update")?;
    send_raw(Message::Text(serialized.into()), socket, send_timeout).await
}

async fn send_raw(message: Message, socket: &mut WebSocket, send_timeout: Duration) -> Result<()> {
    tokio::time::timeout(send_timeout, socket.send(message))
        .await
        .context("WebSocket send deadline expired")?
        .context("Failed to send message over websocket")
}

// Tungstenite queued the reply when it read the peer's close frame.
async fn flush_control_reply(socket: &mut WebSocket, send_timeout: Duration) -> Result<()> {
    tokio::time::timeout(send_timeout, socket.flush())
        .await
        .context("WebSocket close deadline expired")?
        .context("Failed to flush WebSocket close reply")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_numbers_must_survive_a_javascript_round_trip() {
        let max = (1_i64 << 53) - 1;
        for (version, start, end, valid) in [
            (None, max, 0, true),
            (Some(max), 0, max, true),
            (Some(-1), 0, 0, false),
            (Some(max + 1), 0, 0, false),
            (None, max + 1, 0, false),
            (None, 0, max + 1, false),
        ] {
            let update: CursorPositionFromClient = serde_json::from_value(serde_json::json!({
                "documentsWithCursors": [{
                    "documentId": uuid::Uuid::nil(), "relativePath": "test.md",
                    "vaultUpdateId": version, "cursors": [{"start": start, "end": end}]
                }]
            }))
            .unwrap();
            assert_eq!(update.validate().is_ok(), valid);
        }
    }

    #[test]
    fn upgrade_applies_the_browser_origin_policy() {
        let uri = Uri::from_static("/vaults/test/ws");
        let allowed = CorsAllowedOrigins::List(vec!["https://notes.example".parse().unwrap()]);
        let none = CorsAllowedOrigins::List(vec![]);
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "example:80".parse().unwrap());
        assert!(allows_origin(&none, &headers, &uri));
        headers.insert(header::ORIGIN, "http://example".parse().unwrap());
        assert!(allows_origin(&none, &headers, &uri));
        headers.insert(header::ORIGIN, "https://notes.example".parse().unwrap());
        assert!(allows_origin(&allowed, &headers, &uri));
        assert!(!allows_origin(&none, &headers, &uri));
        headers.insert(header::ORIGIN, "https://other.example".parse().unwrap());
        assert!(!allows_origin(&allowed, &headers, &uri));
        assert!(allows_origin(&CorsAllowedOrigins::Any, &headers, &uri));
    }
}
