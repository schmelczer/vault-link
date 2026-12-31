use std::sync::Arc;

use axum::{Router, http::header, routing::get};

use crate::app_state::AppState;

pub(super) fn routes() -> Router<Arc<AppState>> {
    const FILES: &[(&str, &str, &[u8])] = include!(concat!(env!("OUT_DIR"), "/website.rs"));

    FILES
        .iter()
        .fold(Router::new(), |router, &(path, content_type, body)| {
            let headers = [
                (header::CONTENT_TYPE, content_type),
                (header::CACHE_CONTROL, cache_policy(path)),
            ];

            router.route(path, get(move || async move { (headers, body) }))
        })
}

fn cache_policy(path: &str) -> &'static str {
    // Match webpack's content hashes, including the shorter font hashes.
    let mut parts = path.rsplit('.');
    let extension = parts.next();
    let hash = parts.next().unwrap_or_default();

    if matches!(
        (extension, hash.len()),
        (Some("js" | "css"), 10) | (Some("woff2"), 8)
    ) && hash.bytes().all(|b| b.is_ascii_hexdigit())
    {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_fingerprinted_assets_are_immutable() {
        for path in [
            "/",
            "/index.html",
            "/sw.js",
            "/app.js",
            "/logo.svg",
            "/app.012345678z.js",
        ] {
            assert_eq!(cache_policy(path), "no-cache");
        }

        for path in [
            "/app.0123456789.css",
            "/syntax.12.0123456789.js",
            "/fonts/sans.1abcdef0.woff2",
        ] {
            assert_eq!(cache_policy(path), "public, max-age=31536000, immutable");
        }
    }
}
