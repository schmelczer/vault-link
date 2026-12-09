pub mod auth;
mod endpoints;
mod extractors;
mod timed_write;
mod websocket;

#[cfg(test)]
mod tests;

use std::{fmt, future::Future, sync::Arc, time::Duration};

use anyhow::{Context as _, Result, anyhow};
use axum::{
    Router,
    extract::{DefaultBodyLimit, Request},
    http::{HeaderValue, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, put},
    serve::{Listener, ListenerExt as _},
};
use tokio::{signal, sync::oneshot, time::Instant};
use tower_http::trace::{DefaultMakeSpan, DefaultOnRequest, DefaultOnResponse, TraceLayer};
use tracing::{Level, info, warn};

use crate::{
    app_state::AppState, config::Config, consts::SHUTDOWN_DRAIN_TIMEOUT, errors::SyncServerError,
};

pub async fn create_server(config: Config) -> Result<()> {
    let app_state = AppState::try_new(config)
        .await
        .context("Failed to initialise app state")?;

    let app = build_router(Arc::clone(&app_state));
    start_server(app, app_state).await
}

fn build_router(app_state: Arc<AppState>) -> Router {
    let cors = app_state.config.cors_allowed_origins.cors_layer();
    let response_timeout = app_state.config.response_timeout;
    website_routes()
        .merge(create_authenticated_routes(app_state.clone()))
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
        .layer(DefaultBodyLimit::max(app_state.config.max_body_bytes()))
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

fn website_routes() -> Router<Arc<AppState>> {
    const FILES: &[(&str, &str, &[u8])] = include!(concat!(env!("OUT_DIR"), "/website.rs"));
    FILES
        .iter()
        .fold(Router::new(), |router, &(path, content_type, body)| {
            router.route(
                path,
                get(move || async move { ([(header::CONTENT_TYPE, content_type)], body) }),
            )
        })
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

async fn start_server(app: Router, app_state: Arc<AppState>) -> Result<()> {
    let config = &app_state.config;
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

    let listener = timed_write::TimedWriteListener::new(
        listener.tap_io(|socket| {
            if let Err(error) = socket.set_nodelay(true) {
                warn!(%error, "Failed to set TCP_NODELAY");
            }
        }),
        config.response_timeout,
    );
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
