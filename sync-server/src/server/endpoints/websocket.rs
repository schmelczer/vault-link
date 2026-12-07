use std::{fmt, sync::Arc, time::Duration};

use anyhow::{Context as _, Result, anyhow};
use axum::{
    extract::{
        State,
        ws::{
            CloseFrame, Message, WebSocket, WebSocketUpgrade, close_code,
            rejection::WebSocketUpgradeRejection,
        },
    },
    http::{HeaderMap, Uri, header},
    response::Response,
};
use futures_util::SinkExt as _;
use serde::{Deserialize, Serialize};
use tokio::{
    sync::watch,
    time::{Instant, MissedTickBehavior},
};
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
    consts::{
        CURSOR_RATE_LIMIT_BURST, CURSOR_RATE_LIMIT_INTERVAL, MAX_CURSOR_DOCUMENTS,
        MAX_CURSOR_PATH_BYTES, MAX_CURSOR_SPANS, MAX_CURSOR_TOTAL_PATH_BYTES,
        MAX_SOCKET_MESSAGE_BYTES,
    },
    errors::SyncServerError,
    ids::{UserId, VaultId},
    server::auth::authenticate_user,
};

#[derive(Deserialize, Clone)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WebSocketHandshake {
    token: String,
    device_id: DeviceId,
}

impl fmt::Debug for WebSocketHandshake {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebSocketHandshake")
            .field("token", &"[REDACTED]")
            .field("device_id", &self.device_id)
            .finish()
    }
}

#[derive(Deserialize, Clone, Debug)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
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
        let mut total_path_bytes = 0usize;
        for document in documents {
            anyhow::ensure!(
                !document.relative_path.is_empty()
                    && document.relative_path.len() <= MAX_CURSOR_PATH_BYTES
                    && !document.relative_path.chars().any(char::is_control),
                "Cursor relativePath must be a nonempty path within the length limit"
            );
            total_path_bytes = total_path_bytes.saturating_add(document.relative_path.len());
            anyhow::ensure!(
                total_path_bytes <= MAX_CURSOR_TOTAL_PATH_BYTES,
                "Cursor update exceeds the path size limit"
            );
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
#[serde(rename_all = "camelCase", tag = "type", deny_unknown_fields)]
enum WebSocketClientMessage {
    Handshake(WebSocketHandshake),
    CursorPositions(CursorPositionFromClient),
    Ping,
}

fn parse_client_message(text: &str) -> Result<WebSocketClientMessage> {
    let message: WebSocketClientMessage =
        serde_json::from_str(text).context("Invalid client message")?;
    if matches!(message, WebSocketClientMessage::Ping) {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct StrictPing {
            #[serde(rename = "type")]
            _kind: String,
        }
        serde_json::from_str::<StrictPing>(text).context("Invalid ping message")?;
    }
    Ok(message)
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

struct SocketClose {
    code: u16,
    reason: &'static str,
    detail: anyhow::Error,
}

impl SocketClose {
    fn policy(reason: &'static str, detail: impl Into<anyhow::Error>) -> Self {
        Self {
            code: close_code::POLICY,
            reason,
            detail: detail.into(),
        }
    }

    fn internal(detail: impl Into<anyhow::Error>) -> Self {
        Self {
            code: close_code::ERROR,
            reason: "Internal server error",
            detail: detail.into(),
        }
    }
}

struct CursorRateLimiter {
    tokens: u32,
    last_refill: Instant,
}

impl CursorRateLimiter {
    fn new(now: Instant) -> Self {
        Self {
            tokens: CURSOR_RATE_LIMIT_BURST,
            last_refill: now,
        }
    }

    fn allow(&mut self, now: Instant) -> bool {
        let elapsed = now.saturating_duration_since(self.last_refill);
        if let Some(ticks) = elapsed
            .as_nanos()
            .checked_div(CURSOR_RATE_LIMIT_INTERVAL.as_nanos())
        {
            let replenished = u32::try_from(ticks).unwrap_or(u32::MAX);
            if replenished > 0 {
                self.tokens = self
                    .tokens
                    .saturating_add(replenished)
                    .min(CURSOR_RATE_LIMIT_BURST);
                if let Some(advance) = CURSOR_RATE_LIMIT_INTERVAL.checked_mul(replenished)
                    && let Some(next_refill) = self.last_refill.checked_add(advance)
                {
                    self.last_refill = next_refill.min(now);
                } else {
                    self.last_refill = now;
                }
            }
        }
        if self.tokens == 0 {
            return false;
        }
        self.tokens -= 1;
        true
    }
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
        || matches!(policy, CorsAllowedOrigins::List(allowed)
            if allowed.iter().any(|entry| entry.as_bytes().eq_ignore_ascii_case(origin.as_bytes())))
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
    let default_port = if scheme.eq_ignore_ascii_case("https") {
        ":443"
    } else {
        ":80"
    };
    let authority = authority.strip_suffix(default_port).unwrap_or(authority);
    origin
        .as_bytes()
        .eq_ignore_ascii_case(format!("{scheme}://{authority}").as_bytes())
}

#[axum::debug_handler]
pub async fn websocket_handler(
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
    headers: HeaderMap,
    uri: Uri,
    vault_id: VaultId,
    State(state): State<Arc<AppState>>,
) -> Result<Response, SyncServerError> {
    let ws = ws.map_err(|error| SyncServerError::ClientError(error.into()))?;
    debug!("Upgrading WebSocket connection for vault `{vault_id}`");

    if !allows_origin(&state.config.server.cors_allowed_origins, &headers, &uri) {
        return Err(SyncServerError::PermissionDeniedError(anyhow!(
            "WebSocket origin is not allowed"
        )));
    }

    let Some(connection) = state.vaults.try_admit(&vault_id) else {
        return Err(SyncServerError::TooManyRequests(anyhow!(
            "Vault connection limit reached"
        )));
    };

    let task_guard = state.track_task();
    Ok(ws
        .max_frame_size(MAX_SOCKET_MESSAGE_BYTES)
        .max_message_size(MAX_SOCKET_MESSAGE_BYTES)
        .on_upgrade(move |socket| async move {
            let _task_guard = task_guard;
            if let Err(error) = serve_connection(state, socket, vault_id, connection).await {
                debug!("WebSocket disconnected: {error}");
            }
        }))
}

async fn read_initial_head(state: &AppState, vault: &VaultId) -> Result<VaultUpdateId> {
    let mut tx = state.database.create_readonly_transaction(vault).await?;
    Database::get_latest_event_id(&mut tx).await
}

async fn serve_connection(
    state: Arc<AppState>,
    mut socket: WebSocket,
    vault: VaultId,
    mut connection: VaultConnection,
) -> Result<()> {
    let send_timeout = state.config.server.websocket_send_timeout;
    let close_timeout = send_timeout.min(Duration::from_secs(2));
    let mut shutdown = state.subscribe_shutdown();

    if state.is_shutting_down() {
        close_with_frame(
            &mut socket,
            close_code::AWAY,
            "Server shutting down",
            close_timeout,
        )
        .await;
        return Ok(());
    }

    let (handshake, user_name) =
        match authenticate_handshake(&state, &vault, &mut socket, &mut shutdown).await {
            Ok(Some(auth)) => auth,
            Ok(None) => return Ok(()),
            Err(close) => {
                close_with_frame(&mut socket, close.code, close.reason, close_timeout).await;
                return Err(close.detail);
            }
        };
    let device_id = handshake.device_id;
    let authenticated = connection.authenticate(device_id.clone());
    info!("WebSocket connected to vault {vault}");

    let initial_head = match read_initial_head(&state, &vault).await {
        Ok(head) => head,
        Err(error) => {
            close_with_frame(
                &mut socket,
                close_code::ERROR,
                "Internal server error",
                close_timeout,
            )
            .await;
            return Err(error);
        }
    };
    send_vault_changed(&mut socket, initial_head, send_timeout).await?;
    if !authenticated.initial_cursors.clients.is_empty() {
        send_other_clients_cursors(
            &authenticated.initial_cursors,
            &device_id,
            &mut socket,
            send_timeout,
        )
        .await?;
    }

    run_connection_loop(
        &state,
        &mut socket,
        &connection,
        authenticated,
        &user_name,
        &device_id,
        initial_head,
        &mut shutdown,
    )
    .await
}

#[expect(clippy::too_many_arguments)]
async fn run_connection_loop(
    state: &AppState,
    socket: &mut WebSocket,
    connection: &VaultConnection,
    authenticated: AuthenticatedSession,
    user_name: &UserId,
    device_id: &str,
    initial_head: VaultUpdateId,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<()> {
    let config = &state.config.server;
    let send_timeout = config.websocket_send_timeout;
    let close_timeout = send_timeout.min(Duration::from_secs(2));
    let cursor_timeout = state.config.database.cursor_timeout;
    let AuthenticatedSession {
        session,
        mut updates,
        mut cursors,
        ..
    } = authenticated;

    let mut last_sent_head = initial_head;
    let cursor_expiry = tokio::time::sleep(cursor_timeout);
    tokio::pin!(cursor_expiry);
    let mut has_active_cursors = false;
    let mut cursor_rate_limiter = CursorRateLimiter::new(Instant::now());

    let ping_start = checked_deadline(config.websocket_ping_interval)?;
    let mut ping_interval = tokio::time::interval_at(ping_start, config.websocket_ping_interval);
    ping_interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut awaiting_pong = false;

    loop {
        tokio::select! {
            () = wait_for_shutdown(shutdown) => {
                close_with_frame(socket, close_code::AWAY, "Server shutting down", close_timeout).await;
                break;
            }
            changed = updates.changed() => {
                if changed.is_err() {
                    break;
                }
                let head_event_id = *updates.borrow_and_update();
                // A commit can be visible to the initial read before its notification arrives.
                if head_event_id <= last_sent_head {
                    continue;
                }
                send_vault_changed(socket, head_event_id, send_timeout).await?;
                last_sent_head = head_event_id;
            }
            changed = cursors.changed() => {
                if changed.is_err() {
                    break;
                }
                let update = cursors.borrow_and_update().clone();
                if update.origin_session != Some(session) {
                    send_other_clients_cursors(&update.positions, device_id, socket, send_timeout).await?;
                }
            }
            () = &mut cursor_expiry, if has_active_cursors => {
                has_active_cursors = false;
                connection.expire_cursors();
            }
            _ = ping_interval.tick() => {
                if awaiting_pong {
                    close_with_frame(socket, close_code::POLICY, "Keepalive timeout", close_timeout).await;
                    anyhow::bail!("WebSocket keepalive ping timed out");
                }
                send_raw(Message::Ping(axum::body::Bytes::new()), socket, send_timeout).await?;
                awaiting_pong = true;
            }
            incoming = socket.recv() => {
                awaiting_pong = false;
                match handle_incoming_frame(
                    incoming,
                    user_name,
                    device_id,
                    connection,
                    &mut cursor_rate_limiter,
                    socket,
                    send_timeout,
                    close_timeout,
                )
                .await?
                {
                    IncomingOutcome::Continue => {}
                    IncomingOutcome::UpdatedCursors => {
                        cursor_expiry.as_mut().reset(checked_deadline(cursor_timeout)?);
                        has_active_cursors = true;
                    }
                    IncomingOutcome::Closed => break,
                }
            }
        }
    }

    Ok(())
}

enum IncomingOutcome {
    Continue,
    UpdatedCursors,
    Closed,
}

#[expect(clippy::too_many_arguments)]
async fn handle_incoming_frame(
    incoming: Option<std::result::Result<Message, axum::Error>>,
    user_name: &UserId,
    device_id: &str,
    connection: &VaultConnection,
    cursor_rate_limiter: &mut CursorRateLimiter,
    socket: &mut WebSocket,
    send_timeout: Duration,
    close_timeout: Duration,
) -> Result<IncomingOutcome> {
    match incoming {
        Some(Ok(Message::Text(text))) => {
            match handle_client_text(
                &text,
                user_name,
                device_id,
                connection,
                cursor_rate_limiter,
                socket,
                send_timeout,
            )
            .await
            {
                Ok(true) => Ok(IncomingOutcome::UpdatedCursors),
                Ok(false) => Ok(IncomingOutcome::Continue),
                Err(close) => {
                    close_with_frame(socket, close.code, close.reason, close_timeout).await;
                    Err(close.detail)
                }
            }
        }
        Some(Ok(Message::Ping(_) | Message::Pong(_))) => Ok(IncomingOutcome::Continue),
        Some(Ok(Message::Close(_))) => {
            flush_control_reply(socket, send_timeout).await?;
            Ok(IncomingOutcome::Closed)
        }
        Some(Ok(Message::Binary(_))) => {
            close_with_frame(
                socket,
                close_code::UNSUPPORTED,
                "Binary frames are not supported",
                close_timeout,
            )
            .await;
            Ok(IncomingOutcome::Closed)
        }
        _ => Ok(IncomingOutcome::Closed),
    }
}

fn checked_deadline(duration: Duration) -> Result<Instant> {
    Instant::now()
        .checked_add(duration)
        .ok_or_else(|| anyhow!("Timer deadline overflow"))
}

async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    let _ = shutdown.wait_for(|&shutting_down| shutting_down).await;
}

/// Returns `true` when the message updated this connection's cursor presence.
async fn handle_client_text(
    text: &str,
    user_name: &UserId,
    device_id: &str,
    connection: &VaultConnection,
    rate_limiter: &mut CursorRateLimiter,
    socket: &mut WebSocket,
    send_timeout: Duration,
) -> std::result::Result<bool, SocketClose> {
    let message = parse_client_message(text)
        .map_err(|error| SocketClose::policy("Invalid client message", error))?;
    match message {
        WebSocketClientMessage::CursorPositions(positions) => {
            if !rate_limiter.allow(Instant::now()) {
                return Err(SocketClose::policy(
                    "Cursor update rate limit exceeded",
                    anyhow!("Cursor update rate limit exceeded"),
                ));
            }
            positions
                .validate()
                .map_err(|error| SocketClose::policy("Invalid cursor update", error))?;
            let snapshot =
                connection.update_cursors(user_name.clone(), positions.documents_with_cursors);
            send_other_clients_cursors(&snapshot, device_id, socket, send_timeout)
                .await
                .map_err(SocketClose::internal)?;
            Ok(true)
        }
        WebSocketClientMessage::Ping => {
            send_message(&WebSocketServerMessage::Pong, socket, send_timeout)
                .await
                .map_err(SocketClose::internal)?;
            Ok(false)
        }
        WebSocketClientMessage::Handshake(_) => Err(SocketClose::policy(
            "Unexpected handshake",
            anyhow!("Unexpected handshake"),
        )),
    }
}

async fn authenticate_handshake(
    state: &AppState,
    vault_id: &VaultId,
    socket: &mut WebSocket,
    shutdown: &mut watch::Receiver<bool>,
) -> std::result::Result<Option<(WebSocketHandshake, UserId)>, SocketClose> {
    let send_timeout = state.config.server.websocket_send_timeout;
    let close_timeout = send_timeout.min(Duration::from_secs(2));
    let message = tokio::select! {
        () = wait_for_shutdown(shutdown) => {
            close_with_frame(socket, close_code::AWAY, "Server shutting down", close_timeout).await;
            return Ok(None);
        }
        result = tokio::time::timeout(state.config.server.websocket_handshake_timeout, async {
            loop {
                match socket.recv().await.transpose().map_err(SocketClose::internal)? {
                    Some(Message::Text(text)) => return Ok(Some(text)),
                    Some(Message::Ping(_) | Message::Pong(_)) => {}
                    Some(Message::Close(_)) => {
                        let _ = flush_control_reply(socket, send_timeout).await;
                        return Ok(None);
                    }
                    Some(Message::Binary(_)) => {
                        return Err(SocketClose::policy(
                            "Expected text handshake",
                            anyhow!("Expected a text handshake"),
                        ));
                    }
                    None => return Ok(None),
                }
            }
        }) => {
            match result {
                Ok(Ok(Some(text))) => text,
                Ok(Ok(None)) => return Ok(None),
                Ok(Err(close)) => return Err(close),
                Err(_) => {
                    return Err(SocketClose::policy(
                        "Handshake timeout",
                        anyhow!("WebSocket handshake deadline expired"),
                    ));
                }
            }
        }
    };

    let message = parse_client_message(&message)
        .map_err(|error| SocketClose::policy("Invalid handshake", error))?;

    match message {
        WebSocketClientMessage::Handshake(handshake) => {
            let user_name =
                authenticate_user(state, &handshake.token, vault_id).map_err(|err| {
                    let reason = match err {
                        SyncServerError::PermissionDeniedError(_) => "Permission denied",
                        _ => "Authentication failed",
                    };
                    SocketClose::policy(reason, anyhow!("{err}"))
                })?;
            Ok(Some((handshake, user_name.clone())))
        }
        WebSocketClientMessage::CursorPositions(_) | WebSocketClientMessage::Ping => {
            Err(SocketClose::policy(
                "Expected handshake",
                anyhow!("Expected a handshake message"),
            ))
        }
    }
}

async fn close_with_frame(
    socket: &mut WebSocket,
    code: u16,
    reason: &'static str,
    send_timeout: Duration,
) {
    let frame = CloseFrame {
        code,
        reason: reason.into(),
    };
    let _ = send_raw(Message::Close(Some(frame)), socket, send_timeout).await;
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
        headers.insert(header::ORIGIN, "HTTPS://NOTES.EXAMPLE".parse().unwrap());
        assert!(allows_origin(&allowed, &headers, &uri));
        assert!(allows_origin(&CorsAllowedOrigins::Any, &headers, &uri));
    }

    #[test]
    fn cursor_paths_rate_limit_unknown_fields_and_redacted_debug() {
        let handshake = WebSocketHandshake {
            token: "ws-secret-token".to_owned(),
            device_id: "desktop".to_owned(),
        };
        let debug_output = format!("{handshake:?}");
        assert!(!debug_output.contains("ws-secret-token"));
        assert!(debug_output.contains("[REDACTED]"));

        assert!(matches!(
            parse_client_message(r#"{"type":"ping"}"#).unwrap(),
            WebSocketClientMessage::Ping
        ));
        for invalid_message in [
            r#"{"type":"handshake","token":"t","deviceId":"d","extra":1}"#,
            r#"{"type":"ping","extra":1}"#,
            r#"{"type":"cursorPositions","documentsWithCursors":[],"extra":1}"#,
        ] {
            assert!(
                parse_client_message(invalid_message).is_err(),
                "accepted {invalid_message}"
            );
        }

        let make_update = |paths: Vec<String>| CursorPositionFromClient {
            documents_with_cursors: paths
                .into_iter()
                .map(|relative_path| DocumentWithCursors {
                    vault_update_id: Some(1),
                    document_id: uuid::Uuid::nil(),
                    relative_path,
                    cursors: vec![],
                })
                .collect(),
        };
        assert!(make_update(vec![String::new()]).validate().is_err());
        assert!(
            make_update(vec!["bad\npath.md".to_owned()])
                .validate()
                .is_err()
        );
        assert!(
            make_update(vec!["a".repeat(MAX_CURSOR_PATH_BYTES + 1)])
                .validate()
                .is_err()
        );
        assert!(
            make_update(vec!["a".repeat(MAX_CURSOR_PATH_BYTES); 5])
                .validate()
                .is_err()
        );
        assert!(
            make_update(vec!["a".repeat(MAX_CURSOR_PATH_BYTES); 4])
                .validate()
                .is_ok()
        );

        let start = Instant::now();
        let mut limiter = CursorRateLimiter::new(start);
        for _ in 0..CURSOR_RATE_LIMIT_BURST {
            assert!(limiter.allow(start));
        }
        assert!(!limiter.allow(start));
        assert!(limiter.allow(start + CURSOR_RATE_LIMIT_INTERVAL));
    }
}
