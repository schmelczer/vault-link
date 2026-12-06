use std::time::Duration;

use anyhow::{Context as _, Result, anyhow, bail};
use axum::{
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::StatusCode,
    response::{IntoResponse, Response},
};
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
        #[cfg_attr(test, ts(as = "f64"))]
        head_event_id: VaultUpdateId,
    },
    CursorPositions(CursorPositionFromServer),
    Pong,
}

#[axum::debug_handler]
pub async fn websocket_handler(
    ws: WebSocketUpgrade,
    vault_id: VaultId,
    State(state): State<AppState>,
) -> Result<Response, SyncServerError> {
    debug!("Upgrading WebSocket connection for vault `{vault_id}`");

    let Some(connection) = state.vaults.try_admit(&vault_id) else {
        return Ok((
            StatusCode::TOO_MANY_REQUESTS,
            "Vault connection limit reached",
        )
            .into_response());
    };

    Ok(ws.on_upgrade(move |socket| async move {
        if let Err(error) = serve_connection(state, socket, vault_id, connection).await {
            debug!("WebSocket disconnected: {error}");
        }
    }))
}

async fn serve_connection(
    state: AppState,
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
    send_message(
        &WebSocketServerMessage::VaultChanged {
            head_event_id: initial_head,
        },
        &mut socket,
        send_timeout,
    )
    .await?;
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
                send_message(
                    &WebSocketServerMessage::VaultChanged { head_event_id },
                    &mut socket,
                    send_timeout,
                )
                .await?;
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
                send_raw(Message::Ping(Vec::new()), &mut socket, send_timeout).await?;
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
    let message = tokio::time::timeout(
        state.config.server.websocket_handshake_timeout,
        socket.recv(),
    )
    .await
    .context("WebSocket handshake deadline expired")?
    .transpose()?;

    let Some(Message::Text(message)) = message else {
        bail!("Failed to authenticate due to invalid message");
    };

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
    send_raw(Message::Text(serialized), socket, send_timeout).await
}

async fn send_raw(message: Message, socket: &mut WebSocket, send_timeout: Duration) -> Result<()> {
    tokio::time::timeout(send_timeout, socket.send(message))
        .await
        .context("WebSocket send deadline expired")?
        .context("Failed to send message over websocket")
}
