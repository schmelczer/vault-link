use std::{io::ErrorKind, path::Path, time::Duration};

use anyhow::{Context as _, Result, ensure};
use ureq::http::{StatusCode, Uri};

use crate::config::{Config, ServerConfig};

pub(crate) fn run(config_path: &Path) -> Result<()> {
    let server = match Config::load(config_path) {
        Ok(config) => config.server,
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|io_error| io_error.kind() == ErrorKind::NotFound) =>
        {
            ServerConfig::default()
        }
        Err(error) => return Err(error).context("Failed to load config for healthcheck"),
    };
    probe_health(&server.host, server.port)
}

fn probe_health(host: &str, port: u16) -> Result<()> {
    let address = match host {
        "0.0.0.0" => format!("127.0.0.1:{port}"),
        "::" | "[::]" => format!("[::1]:{port}"),
        _ if host.contains(':') && !host.starts_with('[') => format!("[{host}]:{port}"),
        _ => format!("{host}:{port}"),
    };
    let uri = Uri::builder()
        .scheme("http")
        .authority(address)
        .path_and_query("/vaults/healthcheck/config")
        .build()
        .context("Invalid healthcheck address")?;
    let status = ureq::get(&uri)
        .config()
        .proxy(None)
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(5)))
        .build()
        .call()
        .with_context(|| format!("Failed to probe {uri}"))?
        .status();
    ensure!(status == StatusCode::OK, "Unhealthy response: {status}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use axum::{Router, routing::get};

    use super::*;

    #[test]
    fn healthcheck_fails_when_config_is_invalid() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.yml");
        std::fs::write(&path, "not valid: [").unwrap();
        assert!(run(&path).is_err());
    }

    #[tokio::test]
    async fn probe_health_accepts_only_200() {
        for status in [
            StatusCode::OK,
            StatusCode::NO_CONTENT,
            StatusCode::SERVICE_UNAVAILABLE,
        ] {
            let app = Router::new().route(
                "/vaults/healthcheck/config",
                get(move || async move { status }),
            );
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(axum::serve(listener, app).into_future());
            let result = tokio::task::spawn_blocking(move || probe_health("0.0.0.0", port))
                .await
                .unwrap();
            assert_eq!(
                result.is_ok(),
                status == StatusCode::OK,
                "{status}: {result:?}"
            );
            server.abort();
        }
    }
}
