use std::{sync::Arc, time::Duration};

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
use tokio::{
    sync::watch,
    time::{Instant, MissedTickBehavior},
};
use tracing::{debug, info};

use crate::{
    app_state::{
        AppState,
        database::Database,
        vault_hubs::{AuthenticatedSession, VaultConnection},
    },
    config::{CorsAllowedOrigins, ServerConfig},
    consts::{CURSOR_RATE_LIMIT_BURST, CURSOR_RATE_LIMIT_INTERVAL, MAX_SOCKET_MESSAGE_BYTES},
    errors::SyncServerError,
    protocol::websocket::{
        CursorPositionFromServer, WebSocketClientMessage, WebSocketHandshake,
        WebSocketServerMessage, parse_client_message,
    },
    server::auth::authenticate_user,
    vault::ids::{DeviceId, UserId, VaultId, VaultUpdateId},
};

struct SocketClose {
    frame: Option<(u16, &'static str)>,
    detail: anyhow::Error,
}

impl SocketClose {
    fn with_frame(code: u16, reason: &'static str, detail: impl Into<anyhow::Error>) -> Self {
        Self {
            frame: Some((code, reason)),
            detail: detail.into(),
        }
    }

    fn policy(reason: &'static str, detail: impl Into<anyhow::Error>) -> Self {
        Self::with_frame(close_code::POLICY, reason, detail)
    }

    fn silent(detail: impl Into<anyhow::Error>) -> Self {
        Self {
            frame: None,
            detail: detail.into(),
        }
    }

    fn from_recv_error(error: axum::Error) -> Self {
        let mut source = std::error::Error::source(&error);
        while let Some(inner) = source {
            if inner.is::<std::io::Error>() {
                return Self::silent(error);
            }
            source = inner.source();
        }

        let message = error.to_string();
        if message.starts_with("Space limit exceeded:") {
            Self::with_frame(close_code::SIZE, "Message too large", error)
        } else if message.starts_with("UTF-8 encoding error:") {
            Self::with_frame(close_code::INVALID, "Invalid UTF-8 payload", error)
        } else if message == "WebSocket protocol error: Connection reset without closing handshake"
        {
            Self::silent(error)
        } else if message.starts_with("WebSocket protocol error:") {
            Self::with_frame(close_code::PROTOCOL, "WebSocket protocol error", error)
        } else if message == "Attack attempt detected" {
            Self::policy("Policy violation", error)
        } else {
            Self::silent(error)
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
                if let Some((code, reason)) = close.frame {
                    close_with_frame(&mut socket, code, reason, close_timeout).await;
                }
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
    SocketSession {
        socket,
        connection,
        user_name,
        device_id,
        config: &state.config.server,
        cursor_rate_limiter: CursorRateLimiter::new(Instant::now()),
    }
    .run(authenticated, initial_head, shutdown)
    .await
}

enum IncomingOutcome {
    Continue,
    UpdatedCursors,
    Closed,
}

struct SocketSession<'a> {
    socket: WebSocket,
    connection: VaultConnection,
    user_name: UserId,
    device_id: DeviceId,
    config: &'a ServerConfig,
    cursor_rate_limiter: CursorRateLimiter,
}

impl SocketSession<'_> {
    async fn run(
        mut self,
        authenticated: AuthenticatedSession,
        initial_head: VaultUpdateId,
        mut shutdown: watch::Receiver<bool>,
    ) -> Result<()> {
        let send_timeout = self.config.websocket_send_timeout;
        let close_timeout = send_timeout.min(Duration::from_secs(2));
        let cursor_timeout = self.config.cursor_timeout;
        let AuthenticatedSession {
            session,
            mut updates,
            mut cursors,
            initial_cursors,
        } = authenticated;

        self.send(WebSocketServerMessage::VaultChanged {
            head_event_id: initial_head,
        })
        .await?;
        if !initial_cursors.clients.is_empty() {
            self.send_other_clients_cursors(&initial_cursors).await?;
        }
        drop(initial_cursors);

        let mut last_sent_head = initial_head;
        let cursor_expiry = tokio::time::sleep(cursor_timeout);
        tokio::pin!(cursor_expiry);
        let mut has_active_cursors = false;

        let ping_start = checked_deadline(self.config.websocket_ping_interval)?;
        let mut ping_interval =
            tokio::time::interval_at(ping_start, self.config.websocket_ping_interval);
        ping_interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut awaiting_pong = false;

        loop {
            tokio::select! {
                () = wait_for_shutdown(&mut shutdown) => {
                    close_with_frame(&mut self.socket, close_code::AWAY, "Server shutting down", close_timeout).await;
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
                    self.send(WebSocketServerMessage::VaultChanged { head_event_id }).await?;
                    last_sent_head = head_event_id;
                }
                changed = cursors.changed() => {
                    if changed.is_err() {
                        break;
                    }
                    let update = cursors.borrow_and_update().clone();
                    if update.origin_session != Some(session) {
                        self.send_other_clients_cursors(&update.positions).await?;
                    }
                }
                () = &mut cursor_expiry, if has_active_cursors => {
                    has_active_cursors = false;
                    self.connection.expire_cursors();
                }
                _ = ping_interval.tick() => {
                    if awaiting_pong {
                        close_with_frame(&mut self.socket, close_code::POLICY, "Keepalive timeout", close_timeout).await;
                        anyhow::bail!("WebSocket keepalive ping timed out");
                    }
                    send_raw(Message::Ping(axum::body::Bytes::new()), &mut self.socket, send_timeout).await?;
                    awaiting_pong = true;
                }
                incoming = self.socket.recv() => {
                    awaiting_pong = false;
                    match self.handle_incoming_frame(incoming).await? {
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

    async fn handle_incoming_frame(
        &mut self,
        incoming: Option<Result<Message, axum::Error>>,
    ) -> Result<IncomingOutcome> {
        let send_timeout = self.config.websocket_send_timeout;
        let close_timeout = send_timeout.min(Duration::from_secs(2));
        match incoming {
            Some(Ok(Message::Text(text))) => match self.handle_client_text(&text).await {
                Ok(outcome) => Ok(outcome),
                Err(close) => {
                    if let Some((code, reason)) = close.frame {
                        close_with_frame(&mut self.socket, code, reason, close_timeout).await;
                    }
                    Err(close.detail)
                }
            },
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => Ok(IncomingOutcome::Continue),
            Some(Ok(Message::Close(_))) => {
                flush_control_reply(&mut self.socket, send_timeout).await?;
                Ok(IncomingOutcome::Closed)
            }
            Some(Ok(Message::Binary(_))) => {
                close_with_frame(
                    &mut self.socket,
                    close_code::UNSUPPORTED,
                    "Binary frames are not supported",
                    close_timeout,
                )
                .await;
                Ok(IncomingOutcome::Closed)
            }
            Some(Err(error)) => {
                let close = SocketClose::from_recv_error(error);
                if let Some((code, reason)) = close.frame {
                    close_with_frame(&mut self.socket, code, reason, close_timeout).await;
                }
                Err(close.detail)
            }
            None => Ok(IncomingOutcome::Closed),
        }
    }

    async fn handle_client_text(&mut self, text: &str) -> Result<IncomingOutcome, SocketClose> {
        let message = parse_client_message(text)
            .map_err(|error| SocketClose::policy("Invalid client message", error))?;
        match message {
            WebSocketClientMessage::CursorPositions(positions) => {
                if !self.cursor_rate_limiter.allow(Instant::now()) {
                    return Err(SocketClose::policy(
                        "Cursor update rate limit exceeded",
                        anyhow!("Cursor update rate limit exceeded"),
                    ));
                }
                positions
                    .validate()
                    .map_err(|error| SocketClose::policy("Invalid cursor update", error))?;
                let snapshot = self
                    .connection
                    .update_cursors(self.user_name.clone(), positions.documents_with_cursors);
                self.send_other_clients_cursors(&snapshot)
                    .await
                    .map_err(SocketClose::silent)?;
                Ok(IncomingOutcome::UpdatedCursors)
            }
            WebSocketClientMessage::Ping => {
                self.send(WebSocketServerMessage::Pong)
                    .await
                    .map_err(SocketClose::silent)?;
                Ok(IncomingOutcome::Continue)
            }
            WebSocketClientMessage::Handshake(_) => Err(SocketClose::policy(
                "Unexpected handshake",
                anyhow!("Unexpected handshake"),
            )),
        }
    }
    async fn send_other_clients_cursors(
        &mut self,
        positions: &CursorPositionFromServer,
    ) -> Result<()> {
        let filtered = CursorPositionFromServer {
            clients: positions
                .clients
                .iter()
                .filter(|client| client.device_id != self.device_id)
                .cloned()
                .collect(),
        };
        self.send(WebSocketServerMessage::CursorPositions(filtered))
            .await
    }

    async fn send(&mut self, update: WebSocketServerMessage) -> Result<()> {
        let serialized = serde_json::to_string(&update).context("Failed to serialize update")?;
        send_raw(
            Message::Text(serialized.into()),
            &mut self.socket,
            self.config.websocket_send_timeout,
        )
        .await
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
                match socket.recv().await.transpose().map_err(SocketClose::from_recv_error)? {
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
    fn cursor_rate_limit_recovers_after_the_burst() {
        let start = Instant::now();
        let mut limiter = CursorRateLimiter::new(start);
        for _ in 0..CURSOR_RATE_LIMIT_BURST {
            assert!(limiter.allow(start));
        }
        assert!(!limiter.allow(start));
        assert!(limiter.allow(start + CURSOR_RATE_LIMIT_INTERVAL));
    }

    #[test]
    fn recv_errors_map_to_expected_close_frames() {
        use tokio_tungstenite::tungstenite::error::{
            CapacityError, Error as WsError, ProtocolError,
        };

        let cases = [
            (
                WsError::Capacity(CapacityError::MessageTooLong {
                    size: MAX_SOCKET_MESSAGE_BYTES + 1,
                    max_size: MAX_SOCKET_MESSAGE_BYTES,
                }),
                Some((close_code::SIZE, "Message too large")),
            ),
            (
                WsError::Utf8("invalid utf-8".to_owned()),
                Some((close_code::INVALID, "Invalid UTF-8 payload")),
            ),
            (
                WsError::Protocol(ProtocolError::UnmaskedFrameFromClient),
                Some((close_code::PROTOCOL, "WebSocket protocol error")),
            ),
            (
                WsError::Protocol(ProtocolError::ResetWithoutClosingHandshake),
                None,
            ),
            (
                WsError::Io(std::io::Error::new(
                    std::io::ErrorKind::ConnectionReset,
                    "reset",
                )),
                None,
            ),
            (
                WsError::AttackAttempt,
                Some((close_code::POLICY, "Policy violation")),
            ),
        ];

        for (ws_error, expected_frame) in cases {
            let close = SocketClose::from_recv_error(axum::Error::new(ws_error));
            assert_eq!(close.frame, expected_frame);
        }
    }
}
