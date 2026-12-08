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

fn probe_address(host: &str, port: u16) -> String {
    let unbracketed = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);

    match unbracketed.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) if ip.is_unspecified() => format!("127.0.0.1:{port}"),
        Ok(std::net::IpAddr::V6(ip)) if ip.is_unspecified() => format!("[::1]:{port}"),
        Ok(std::net::IpAddr::V6(ip)) => format!("[{ip}]:{port}"),
        Ok(std::net::IpAddr::V4(ip)) => format!("{ip}:{port}"),
        Err(_) if host.contains(':') && !host.starts_with('[') => format!("[{host}]:{port}"),
        Err(_) => format!("{host}:{port}"),
    }
}

fn probe_health(host: &str, port: u16) -> Result<()> {
    let address = probe_address(host, port);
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

    #[test]
    fn probe_address_rewrites_unspecified_addresses_and_brackets_ipv6() {
        for (host, expected) in [
            ("0.0.0.0", "127.0.0.1:3000"),
            ("::", "[::1]:3000"),
            ("[::]", "[::1]:3000"),
            ("::0", "[::1]:3000"),
            ("[::0]", "[::1]:3000"),
            ("0:0:0:0:0:0:0:0", "[::1]:3000"),
            ("::1", "[::1]:3000"),
            ("[::1]", "[::1]:3000"),
            ("2001:db8::1", "[2001:db8::1]:3000"),
            ("[2001:db8::1]", "[2001:db8::1]:3000"),
            ("127.0.0.1", "127.0.0.1:3000"),
            ("localhost", "localhost:3000"),
        ] {
            assert_eq!(probe_address(host, 3000), expected, "host: {host}");
        }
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
