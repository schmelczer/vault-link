pub mod auth;
mod endpoints;
mod extractors;
mod websocket;

#[cfg(test)]
mod tests;

use std::{
    fmt,
    future::Future,
    io::{self, IoSlice},
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};

use anyhow::{Context as _, Result, anyhow};
use axum::{
    Router,
    extract::{DefaultBodyLimit, Request},
    http::{HeaderValue, Method, header},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{get, put},
    serve::{Listener, ListenerExt as _},
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    signal,
    sync::oneshot,
    time::{Instant, Sleep},
};
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    trace::{DefaultMakeSpan, DefaultOnRequest, DefaultOnResponse, TraceLayer},
};
use tracing::{Level, info, warn};

use crate::{
    app_state::AppState,
    config::{Config, CorsAllowedOrigins},
    consts::{DEVICE_ID_HEADER_NAME, SHUTDOWN_DRAIN_TIMEOUT},
    errors::SyncServerError,
};

pub async fn create_server(config: Config) -> Result<()> {
    let app_state = AppState::try_new(config)
        .await
        .context("Failed to initialise app state")?;

    let app = build_router(Arc::clone(&app_state));
    start_server(app, app_state).await
}

fn cors_layer(origins: &CorsAllowedOrigins) -> CorsLayer {
    let allow_origin = match origins {
        CorsAllowedOrigins::Any => AllowOrigin::any(),
        CorsAllowedOrigins::List(list) => AllowOrigin::list(list.clone()),
    };
    CorsLayer::new()
        .allow_origin(allow_origin)
        .allow_methods([Method::GET, Method::PUT])
        .allow_headers([
            header::CONTENT_TYPE,
            header::AUTHORIZATION,
            DEVICE_ID_HEADER_NAME,
            header::IF_NONE_MATCH,
        ])
        .expose_headers([header::ETAG])
}

fn build_router(app_state: Arc<AppState>) -> Router {
    let cors = cors_layer(&app_state.config.server.cors_allowed_origins);
    let response_timeout = app_state.config.server.response_timeout;
    Router::new()
        .merge(create_authenticated_routes(app_state.clone()))
        .route(
            "/",
            get(|| async { Html(include_str!("server/assets/index.html")) }),
        )
        .route(
            "/vaults/{vault_id}/config",
            get(endpoints::server_config::get_server_config),
        )
        .route(
            "/vaults/{vault_id}/ws",
            get(endpoints::websocket::websocket_handler),
        )
        .fallback(|| async { SyncServerError::NotFound(anyhow!("Page not found")) })
        .method_not_allowed_fallback(|| async {
            SyncServerError::MethodNotAllowed(anyhow!("Method not allowed"))
        })
        .layer(DefaultBodyLimit::max(
            app_state.config.server.max_body_bytes(),
        ))
        .layer(middleware::from_fn(
            move |req: Request, next: Next| async move {
                match tokio::time::timeout(response_timeout, next.run(req)).await {
                    Ok(response) => response,
                    Err(_) => SyncServerError::RequestTimeout(anyhow!("Request timed out"))
                        .into_response(),
                }
            },
        ))
        .layer(middleware::map_response(
            |mut response: Response| async move {
                response
                    .headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                response.headers_mut().append(
                    header::VARY,
                    HeaderValue::from_static("authorization, if-none-match"),
                );
                response
            },
        ))
        .layer(cors)
        .layer(
            TraceLayer::new_for_http()
                .make_span_with(DefaultMakeSpan::new().level(Level::INFO))
                .on_request(DefaultOnRequest::new().level(Level::INFO))
                .on_response(DefaultOnResponse::new().level(Level::INFO)),
        )
        .with_state(app_state)
}

fn create_authenticated_routes(app_state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/vaults/{vault_id}/vault-snapshot",
            get(endpoints::vault_snapshot::vault_snapshot),
        )
        .route(
            "/vaults/{vault_id}/documents/{document_id}",
            put(endpoints::put_document::put_document),
        )
        .route(
            "/vaults/{vault_id}/documents/{document_id}/history",
            get(endpoints::document_history::document_history),
        )
        .route(
            "/vaults/{vault_id}/documents/{document_id}/versions/{vault_update_id}/content",
            get(endpoints::document_version_content::fetch_document_version_content),
        )
        .layer(middleware::from_fn_with_state(
            app_state,
            auth::auth_middleware,
        ))
}

#[derive(Debug)]
struct TimedWriteListener<L> {
    inner: L,
    write_timeout: Duration,
}

impl<L: Listener> Listener for TimedWriteListener<L> {
    type Io = TimedWriteStream<L::Io>;
    type Addr = L::Addr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        let (io, addr) = self.inner.accept().await;
        (TimedWriteStream::new(io, self.write_timeout), addr)
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.inner.local_addr()
    }
}

#[derive(Debug)]
struct TimedWriteStream<S> {
    inner: S,
    write_timeout: Duration,
    write_deadline: Option<Pin<Box<Sleep>>>,
}

impl<S> TimedWriteStream<S> {
    fn new(inner: S, write_timeout: Duration) -> Self {
        Self {
            inner,
            write_timeout,
            write_deadline: None,
        }
    }
}

impl<S: Unpin> TimedWriteStream<S> {
    fn poll_with_write_timeout<T>(
        &mut self,
        cx: &mut Context<'_>,
        poll_op: impl FnOnce(Pin<&mut S>, &mut Context<'_>) -> Poll<io::Result<T>>,
    ) -> Poll<io::Result<T>> {
        match poll_op(Pin::new(&mut self.inner), cx) {
            Poll::Ready(result) => {
                self.write_deadline = None;
                Poll::Ready(result)
            }
            Poll::Pending => {
                let deadline = self
                    .write_deadline
                    .get_or_insert_with(|| Box::pin(tokio::time::sleep(self.write_timeout)));
                if deadline.as_mut().poll(cx).is_ready() {
                    self.write_deadline = None;
                    Poll::Ready(Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "Socket write timed out",
                    )))
                } else {
                    Poll::Pending
                }
            }
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for TimedWriteStream<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for TimedWriteStream<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.poll_with_write_timeout(cx, |inner, cx| inner.poll_write(cx, buf))
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.poll_with_write_timeout(cx, AsyncWrite::poll_flush)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.poll_with_write_timeout(cx, AsyncWrite::poll_shutdown)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        self.poll_with_write_timeout(cx, |inner, cx| inner.poll_write_vectored(cx, bufs))
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }
}

async fn start_server(app: Router, app_state: Arc<AppState>) -> Result<()> {
    let config = &app_state.config.server;
    let listener = tokio::net::TcpListener::bind((config.host.as_str(), config.port))
        .await
        .with_context(|| {
            format!(
                "Failed to bind to host {} on port {}",
                config.host, config.port
            )
        })?;

    info!(
        "Listening on http://{}",
        listener
            .local_addr()
            .context("Failed to get local address")?
    );

    let listener = TimedWriteListener {
        inner: listener.tap_io(|socket| {
            if let Err(error) = socket.set_nodelay(true) {
                warn!(%error, "Failed to set TCP_NODELAY");
            }
        }),
        write_timeout: config.response_timeout,
    };
    serve_with_shutdown(
        listener,
        app,
        app_state,
        shutdown_signal(),
        SHUTDOWN_DRAIN_TIMEOUT,
    )
    .await
}

async fn serve_with_shutdown<L>(
    listener: L,
    app: Router,
    app_state: Arc<AppState>,
    shutdown: impl Future<Output = ()> + Send + 'static,
    drain_timeout: Duration,
) -> Result<()>
where
    L: Listener,
    L::Addr: fmt::Debug,
{
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let mut server = std::pin::pin!(
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            })
            .into_future()
    );

    let (serve_result, drain_deadline) = tokio::select! {
        result = &mut server => (
            result.context("Failed to start server"),
            Instant::now() + drain_timeout,
        ),
        () = shutdown => {
            app_state.shutdown.begin();
            let _ = shutdown_tx.send(());
            let drain_deadline = Instant::now() + drain_timeout;
            let result = if let Ok(result) = tokio::time::timeout_at(drain_deadline, &mut server).await {
                result.context("Failed to start server")
            } else {
                warn!(
                    "Timed out waiting {}s for active HTTP connections to finish",
                    drain_timeout.as_secs()
                );
                Ok(())
            };
            (result, drain_deadline)
        }
    };

    if tokio::time::timeout_at(drain_deadline, app_state.shutdown.drain())
        .await
        .is_err()
    {
        warn!(
            "Timed out waiting {}s for active WebSockets and commits to finish",
            drain_timeout.as_secs()
        );
    }

    serve_result
}

async fn shutdown_signal() {
    let ctrl_c = async {
        signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        signal::unix::signal(signal::unix::SignalKind::terminate())
            .expect("failed to install signal handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
}
