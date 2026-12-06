pub mod auth;
mod endpoints;
mod portable_path;
mod requests;
pub(crate) mod responses;

#[cfg(test)]
mod tests;

use anyhow::{Context as _, Result, anyhow};
use axum::{
    Router,
    extract::DefaultBodyLimit,
    http::{Method, header},
    middleware,
    response::Html,
    routing::{get, put},
};
use tokio::signal;
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    timeout::TimeoutLayer,
    trace::{DefaultMakeSpan, DefaultOnRequest, DefaultOnResponse, TraceLayer},
};
use tracing::{Level, info};

use crate::{
    app_state::AppState,
    config::{Config, CorsAllowedOrigins, ServerConfig},
    consts::{DEVICE_ID_HEADER_NAME, HISTORY_HEADER, HISTORY_MISMATCH_HEADER},
    errors::SyncServerError,
};

pub async fn create_server(config: Config) -> Result<()> {
    let app_state = AppState::try_new(config)
        .await
        .context("Failed to initialise app state")?;

    let server_config = app_state.config.server.clone();
    let app = build_router(app_state);
    start_server(app, &server_config).await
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

fn build_router(app_state: AppState) -> Router {
    let cors = cors_layer(&app_state.config.server.cors_allowed_origins);
    Router::new()
        .nest("/", create_authenticated_routes(app_state.clone()))
        .route(
            "/",
            get(|| async { Html(include_str!("server/assets/index.html")) }),
        )
        .route(
            "/vaults/:vault_id/config",
            get(endpoints::vault::get_server_config),
        )
        .route(
            "/vaults/:vault_id/ws",
            get(endpoints::websocket::websocket_handler),
        )
        .fallback(|| async { SyncServerError::NotFound(anyhow!("Page not found")) })
        .method_not_allowed_fallback(|| async {
            SyncServerError::MethodNotAllowed(anyhow!("Method not allowed"))
        })
        .layer(DefaultBodyLimit::max(
            app_state.config.server.max_body_bytes(),
        ))
        .layer(TimeoutLayer::new(app_state.config.server.response_timeout))
        .layer(cors)
        .layer(
            TraceLayer::new_for_http()
                .make_span_with(DefaultMakeSpan::new().level(Level::INFO))
                .on_request(DefaultOnRequest::new().level(Level::INFO))
                .on_response(DefaultOnResponse::new().level(Level::INFO)),
        )
        .with_state(app_state)
}

fn create_authenticated_routes(app_state: AppState) -> Router<AppState> {
    Router::new()
        .route(
            "/vaults/:vault_id/file-manifest",
            put(endpoints::put_file_manifest::put_file_manifest),
        )
        .route(
            "/vaults/:vault_id/vault-snapshot",
            get(endpoints::vault::vault_snapshot),
        )
        .route(
            "/vaults/:vault_id/events-since",
            get(endpoints::vault::events),
        )
        .route(
            "/vaults/:vault_id/documents/:document_id",
            put(endpoints::put_file_content::put_file_content),
        )
        .route(
            "/vaults/:vault_id/documents/:document_id/metadata",
            get(endpoints::documents::fetch_latest_document_metadata),
        )
        .route(
            "/vaults/:vault_id/documents/:document_id/history",
            get(endpoints::documents::document_history),
        )
        .route(
            "/vaults/:vault_id/documents/:document_id/versions/:vault_update_id/content",
            get(endpoints::documents::fetch_document_version_content),
        )
        .layer(middleware::from_fn_with_state(
            app_state,
            auth::auth_and_history_middleware,
        ))
}

async fn start_server(app: Router, config: &ServerConfig) -> Result<()> {
    let address = format!("{}:{}", config.host, config.port);
    let listener = tokio::net::TcpListener::bind(&address)
        .await
        .with_context(|| format!("Failed to bind to address: {address}"))?;

    info!(
        "Listening on http://{}",
        listener
            .local_addr()
            .context("Failed to get local address")?
    );

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .tcp_nodelay(true)
        .await
        .context("Failed to start server")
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
