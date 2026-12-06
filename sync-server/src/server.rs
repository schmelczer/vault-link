pub mod auth;
mod endpoints;
pub(crate) mod portable_path;
mod requests;
pub(crate) mod responses;

#[cfg(test)]
mod tests;

use std::sync::Arc;

use anyhow::{Context as _, Result, anyhow};
use axum::{
    Router,
    extract::{DefaultBodyLimit, Request},
    http::{HeaderValue, Method, header},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{get, put},
    serve::ListenerExt as _,
};
use tokio::signal;
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    trace::{DefaultMakeSpan, DefaultOnRequest, DefaultOnResponse, TraceLayer},
};
use tracing::{Level, info, warn};

use crate::{
    app_state::AppState,
    config::{Config, CorsAllowedOrigins},
    consts::{
        DEVICE_ID_HEADER_NAME, HISTORY_HEADER, HISTORY_MISMATCH_HEADER, SHUTDOWN_DRAIN_TIMEOUT,
    },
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
            HISTORY_HEADER,
        ])
        .expose_headers([HISTORY_HEADER, HISTORY_MISMATCH_HEADER])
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
            get(endpoints::vault::get_server_config),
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
                    HeaderValue::from_static("authorization, x-vault-link-history"),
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
            "/vaults/{vault_id}/file-manifest",
            put(endpoints::put_file_manifest::put_file_manifest),
        )
        .route(
            "/vaults/{vault_id}/vault-snapshot",
            get(endpoints::vault::vault_snapshot),
        )
        .route(
            "/vaults/{vault_id}/events-since",
            get(endpoints::vault::events),
        )
        .route(
            "/vaults/{vault_id}/documents/{document_id}",
            put(endpoints::put_file_content::put_file_content),
        )
        .route(
            "/vaults/{vault_id}/documents/{document_id}/metadata",
            get(endpoints::documents::fetch_latest_document_metadata),
        )
        .route(
            "/vaults/{vault_id}/documents/{document_id}/history",
            get(endpoints::documents::document_history),
        )
        .route(
            "/vaults/{vault_id}/documents/{document_id}/versions/{vault_update_id}/content",
            get(endpoints::documents::fetch_document_version_content),
        )
        .layer(middleware::from_fn_with_state(
            app_state,
            auth::auth_and_history_middleware,
        ))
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

    let listener = listener.tap_io(|socket| {
        if let Err(error) = socket.set_nodelay(true) {
            warn!(%error, "Failed to set TCP_NODELAY");
        }
    });
    let shutdown_state = Arc::clone(&app_state);
    let serve_result = axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            shutdown_state.begin_shutdown();
        })
        .await
        .context("Failed to start server");

    if tokio::time::timeout(SHUTDOWN_DRAIN_TIMEOUT, app_state.drain_background_tasks())
        .await
        .is_err()
    {
        warn!(
            "Timed out waiting {}s for active WebSockets and commits to finish",
            SHUTDOWN_DRAIN_TIMEOUT.as_secs()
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
