use std::{sync::Arc, time::Duration};

use anyhow::{Context as _, Result, anyhow};
use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, close_code};
use futures_util::SinkExt as _;
use tokio::{
    sync::watch,
    time::{Instant, MissedTickBehavior},
};
use tracing::{debug, info};

use crate::{
    app_state::{
        AppState,
        vault_hubs::{AuthenticatedConnection, VaultConnection, VaultSubscriptions},
    },
    config::ServerConfig,
    consts::{CURSOR_RATE_LIMIT_BURST, CURSOR_RATE_LIMIT_INTERVAL},
    errors::SyncServerError,
    protocol::websocket::{
        CursorPositionFromServer, WebSocketClientMessage, WebSocketHandshake,
        WebSocketServerMessage, parse_client_message,
    },
    server::auth::authenticate_user,
    vault::ids::{UserId, VaultId, VaultUpdateId},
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

    fn internal(detail: impl Into<anyhow::Error>) -> Self {
        Self::with_frame(close_code::ERROR, "Internal server error", detail)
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

/// GCRA leaky-bucket rate limiter equivalent to a token bucket with capacity
/// [`CURSOR_RATE_LIMIT_BURST`] refilling at [`CURSOR_RATE_LIMIT_INTERVAL`].
struct CursorRateLimiter {
    next_ready: Instant,
}

impl CursorRateLimiter {
    fn new(now: Instant) -> Self {
        Self { next_ready: now }
    }

    fn allow(&mut self, now: Instant) -> bool {
        let horizon = CURSOR_RATE_LIMIT_INTERVAL * (CURSOR_RATE_LIMIT_BURST - 1);
        if self.next_ready.saturating_duration_since(now) > horizon {
            return false;
        }
        self.next_ready = self.next_ready.max(now) + CURSOR_RATE_LIMIT_INTERVAL;
        true
    }
}

enum IncomingFrame {
    Text(Utf8Bytes),
    Control,
    Binary,
}

struct SocketIo {
    socket: WebSocket,
    send_timeout: Duration,
    close_timeout: Duration,
}

impl SocketIo {
    fn new(socket: WebSocket, send_timeout: Duration) -> Self {
        Self {
            socket,
            send_timeout,
            close_timeout: send_timeout.min(Duration::from_secs(2)),
        }
    }

    async fn recv_raw(&mut self) -> Option<Result<Message, axum::Error>> {
        self.socket.recv().await
    }

    async fn process_frame(
        &mut self,
        incoming: Option<Result<Message, axum::Error>>,
    ) -> Result<Option<IncomingFrame>, SocketClose> {
        match incoming {
            Some(Ok(Message::Text(text))) => Ok(Some(IncomingFrame::Text(text))),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => Ok(Some(IncomingFrame::Control)),
            Some(Ok(Message::Binary(_))) => Ok(Some(IncomingFrame::Binary)),
            Some(Ok(Message::Close(_))) => {
                self.flush_control_reply().await?;
                Ok(None)
            }
            Some(Err(error)) => Err(SocketClose::from_recv_error(error)),
            None => Ok(None),
        }
    }

    async fn send_json(&mut self, update: WebSocketServerMessage) -> Result<(), SocketClose> {
        let serialized = serde_json::to_string(&update)
            .context("Failed to serialize update")
            .map_err(SocketClose::silent)?;
        self.send_raw(Message::Text(serialized.into())).await
    }

    async fn send_ping(&mut self) -> Result<(), SocketClose> {
        self.send_raw(Message::Ping(axum::body::Bytes::new())).await
    }

    async fn close_with_frame(&mut self, code: u16, reason: &'static str) {
        let frame = CloseFrame {
            code,
            reason: reason.into(),
        };
        let _ = tokio::time::timeout(
            self.close_timeout,
            self.socket.send(Message::Close(Some(frame))),
        )
        .await;
    }

    async fn close_for_shutdown(&mut self) {
        self.close_with_frame(close_code::AWAY, "Server shutting down")
            .await;
    }

    async fn send_raw(&mut self, message: Message) -> Result<(), SocketClose> {
        tokio::time::timeout(self.send_timeout, self.socket.send(message))
            .await
            .context("WebSocket send deadline expired")
            .map_err(SocketClose::silent)?
            .context("Failed to send message over websocket")
            .map_err(SocketClose::silent)
    }

    // Tungstenite queued the reply when it read the peer's close frame.
    async fn flush_control_reply(&mut self) -> Result<(), SocketClose> {
        tokio::time::timeout(self.send_timeout, self.socket.flush())
            .await
            .context("WebSocket close deadline expired")
            .map_err(SocketClose::silent)?
            .context("Failed to flush WebSocket close reply")
            .map_err(SocketClose::silent)
    }
}

pub async fn serve_connection(
    state: Arc<AppState>,
    socket: WebSocket,
    vault: VaultId,
    connection: VaultConnection,
) {
    let mut io = SocketIo::new(socket, state.config.server.websocket_send_timeout);
    if let Err(close) = run_connection(&state, &mut io, vault, connection).await {
        if let Some((code, reason)) = close.frame {
            io.close_with_frame(code, reason).await;
        }
        debug!("WebSocket disconnected: {}", close.detail);
    }
}

async fn run_connection(
    state: &AppState,
    io: &mut SocketIo,
    vault: VaultId,
    connection: VaultConnection,
) -> Result<(), SocketClose> {
    let mut shutdown = state.shutdown.subscribe();
    if state.shutdown.is_shutting_down() {
        io.close_for_shutdown().await;
        return Ok(());
    }

    let Some((handshake, user_name)) =
        authenticate_handshake(state, &vault, io, &mut shutdown).await?
    else {
        return Ok(());
    };

    let (connection, subscriptions) = connection.authenticate(handshake.device_id);
    info!("WebSocket connected to vault {vault}");

    let initial_head = read_initial_head(state, &vault)
        .await
        .map_err(SocketClose::internal)?;

    SocketSession {
        io,
        connection,
        user_name,
        config: &state.config.server,
        cursor_rate_limiter: CursorRateLimiter::new(Instant::now()),
    }
    .run(subscriptions, initial_head, shutdown)
    .await
}

async fn read_initial_head(state: &AppState, vault: &VaultId) -> Result<VaultUpdateId> {
    let mut tx = state.database.create_readonly_transaction(vault).await?;
    tx.get_latest_event_id().await
}

async fn authenticate_handshake(
    state: &AppState,
    vault_id: &VaultId,
    io: &mut SocketIo,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<Option<(WebSocketHandshake, UserId)>, SocketClose> {
    let text = tokio::select! {
        () = wait_for_shutdown(shutdown) => {
            io.close_for_shutdown().await;
            return Ok(None);
        }
        result = tokio::time::timeout(state.config.server.websocket_handshake_timeout, async {
            loop {
                let raw = io.recv_raw().await;
                match io.process_frame(raw).await? {
                    Some(IncomingFrame::Text(text)) => return Ok(Some(text)),
                    Some(IncomingFrame::Control) => {}
                    Some(IncomingFrame::Binary) => {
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

    let message = parse_client_message(&text)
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

enum ClientTextOutcome {
    Continue,
    UpdatedCursors,
}

struct SocketSession<'a> {
    io: &'a mut SocketIo,
    connection: AuthenticatedConnection,
    user_name: UserId,
    config: &'a ServerConfig,
    cursor_rate_limiter: CursorRateLimiter,
}

impl SocketSession<'_> {
    async fn run(
        mut self,
        subscriptions: VaultSubscriptions,
        initial_head: VaultUpdateId,
        mut shutdown: watch::Receiver<bool>,
    ) -> Result<(), SocketClose> {
        let cursor_timeout = self.config.cursor_timeout;
        let session = self.connection.session();
        let VaultSubscriptions {
            mut updates,
            mut cursors,
            initial_cursors,
        } = subscriptions;

        self.io
            .send_json(WebSocketServerMessage::VaultChanged {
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

        let ping_interval_duration = self.config.websocket_ping_interval;
        let mut ping_interval = tokio::time::interval_at(
            Instant::now() + ping_interval_duration,
            ping_interval_duration,
        );
        ping_interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut awaiting_pong = false;

        loop {
            tokio::select! {
                () = wait_for_shutdown(&mut shutdown) => {
                    self.io.close_for_shutdown().await;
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
                    self.io.send_json(WebSocketServerMessage::VaultChanged { head_event_id }).await?;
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
                        return Err(SocketClose::policy(
                            "Keepalive timeout",
                            anyhow!("WebSocket keepalive ping timed out"),
                        ));
                    }
                    self.io.send_ping().await?;
                    awaiting_pong = true;
                }
                incoming = self.io.recv_raw() => {
                    awaiting_pong = false;
                    match self.io.process_frame(incoming).await? {
                        Some(IncomingFrame::Text(text)) => {
                            if matches!(
                                self.handle_client_text(&text).await?,
                                ClientTextOutcome::UpdatedCursors
                            ) {
                                cursor_expiry.as_mut().reset(Instant::now() + cursor_timeout);
                                has_active_cursors = true;
                            }
                        }
                        Some(IncomingFrame::Control) => {}
                        Some(IncomingFrame::Binary) => {
                            self.io
                                .close_with_frame(
                                    close_code::UNSUPPORTED,
                                    "Binary frames are not supported",
                                )
                                .await;
                            break;
                        }
                        None => break,
                    }
                }
            }
        }

        Ok(())
    }

    async fn handle_client_text(&mut self, text: &str) -> Result<ClientTextOutcome, SocketClose> {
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
                self.send_other_clients_cursors(&snapshot).await?;
                Ok(ClientTextOutcome::UpdatedCursors)
            }
            WebSocketClientMessage::Ping => {
                self.io.send_json(WebSocketServerMessage::Pong).await?;
                Ok(ClientTextOutcome::Continue)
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
    ) -> Result<(), SocketClose> {
        let device_id = self.connection.device_id();
        let filtered = CursorPositionFromServer {
            clients: positions
                .clients
                .iter()
                .filter(|client| client.device_id != device_id)
                .cloned()
                .collect(),
        };
        self.io
            .send_json(WebSocketServerMessage::CursorPositions(filtered))
            .await
    }
}

async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    let _ = shutdown.wait_for(|&shutting_down| shutting_down).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::consts::MAX_SOCKET_MESSAGE_BYTES;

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
