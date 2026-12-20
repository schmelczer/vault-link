use anyhow::{Context as _, Result, ensure};
use axum::http::{HeaderMap, HeaderValue, Method, Uri, header};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error};
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::consts::{DEVICE_ID_HEADER_NAME, HASH_HEADER, METADATA_HEADER};

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum CorsAllowedOrigins {
    #[default]
    Any,
    List(Vec<HeaderValue>),
}

impl Serialize for CorsAllowedOrigins {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Any => ["*"].serialize(serializer),
            Self::List(origins) => {
                let strings = origins
                    .iter()
                    .map(|origin| origin.to_str().map_err(serde::ser::Error::custom))
                    .collect::<Result<Vec<_>, _>>()?;

                strings.serialize(serializer)
            }
        }
    }
}

impl<'de> Deserialize<'de> for CorsAllowedOrigins {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let origins = Vec::<String>::deserialize(deserializer)?;
        if origins == ["*"] {
            return Ok(Self::Any);
        }

        origins
            .iter()
            .map(|origin| {
                parse_origin(origin)
                    .with_context(|| {
                        format!("Invalid server.cors_allowed_origins entry {origin:?}")
                    })
                    .map_err(D::Error::custom)
            })
            .collect::<Result<Vec<_>, _>>()
            .map(Self::List)
    }
}

impl CorsAllowedOrigins {
    pub(crate) fn cors_layer(&self) -> CorsLayer {
        let allow_origin = match self {
            Self::Any => AllowOrigin::any(),
            Self::List(list) => AllowOrigin::list(list.clone()),
        };

        CorsLayer::new()
            .allow_origin(allow_origin)
            .allow_methods([Method::GET, Method::PUT])
            .allow_headers([
                header::CONTENT_TYPE,
                header::AUTHORIZATION,
                DEVICE_ID_HEADER_NAME,
                METADATA_HEADER,
                HASH_HEADER,
                header::IF_NONE_MATCH,
            ])
            .expose_headers([header::ETAG])
    }

    pub fn allows_websocket_origin(&self, headers: &HeaderMap, uri: &Uri) -> bool {
        let mut origins = headers.get_all(header::ORIGIN).iter();

        let Some(origin) = origins.next() else {
            return true; // Native clients need no browser origin.
        };

        if origins.next().is_some() {
            return false;
        }

        match self {
            Self::Any => return true,
            Self::List(allowed)
                if allowed
                    .iter()
                    .any(|entry| entry.as_bytes().eq_ignore_ascii_case(origin.as_bytes())) =>
            {
                return true;
            }
            Self::List(_) => {}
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
}

fn parse_origin(origin: &str) -> Result<HeaderValue> {
    // Browsers serialize an origin as a lowercase scheme and host with non-default
    // port, or the literal "null".
    if origin == "null" {
        return Ok(HeaderValue::from_static("null"));
    }

    let uri: Uri = origin.parse()?;
    let scheme = uri
        .scheme_str()
        .context("Expected an origin with a scheme")?;
    let authority = uri.authority().context("Expected an origin with a host")?;

    ensure!(
        !authority.as_str().contains(['@', '*'])
            && !authority.host().is_empty()
            && (authority.as_str() == authority.host() || authority.port_u16().is_some())
            && origin.eq_ignore_ascii_case(&format!("{scheme}://{authority}")),
        "Expected a single origin in scheme://host[:port] form"
    );

    let scheme = scheme.to_ascii_lowercase();
    let host = authority.host().to_ascii_lowercase();
    let port = authority
        .port_u16()
        .filter(|&port| !matches!((scheme.as_str(), port), ("http", 80) | ("https", 443)));
    let normalized = match port {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    };

    Ok(normalized.parse()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use serde_json::json;

    #[test]
    fn invalid_cors_origins_fail_deserialization_and_valid_origins_normalize() {
        for origins in [
            vec!["*", "https://example.org"],
            vec!["https://example.org/path"],
            vec!["example.org"],
            vec!["https://example.org:invalid"],
            vec!["https://*.example.org"],
        ] {
            assert!(
                serde_json::from_value::<Config>(json!({
                    "server": { "cors_allowed_origins": origins },
                    "users": []
                }))
                .is_err(),
                "accepted {origins:?}"
            );
        }

        let normalized: Config = serde_json::from_value(json!({
            "server": {
                "cors_allowed_origins": [
                    "HTTPS://Notes.Example.ORG:443",
                    "HTTP://Example.ORG:80",
                    "http://[::1]:8080",
                    "app://obsidian.md",
                    "null"
                ]
            },
            "users": []
        }))
        .unwrap();

        assert_eq!(
            normalized.server.cors_allowed_origins,
            CorsAllowedOrigins::List(vec![
                HeaderValue::from_static("https://notes.example.org"),
                HeaderValue::from_static("http://example.org"),
                HeaderValue::from_static("http://[::1]:8080"),
                HeaderValue::from_static("app://obsidian.md"),
                HeaderValue::from_static("null"),
            ])
        );

        let serialized = yaml_serde::to_string(&normalized).unwrap();
        let reparsed = yaml_serde::from_str::<Config>(&serialized).unwrap();

        assert_eq!(
            reparsed.server.cors_allowed_origins,
            normalized.server.cors_allowed_origins
        );
    }

    #[test]
    fn websocket_origin_policy_matches_allowlist_and_same_origin() {
        let uri = Uri::from_static("/vaults/test/ws");
        let allowed = CorsAllowedOrigins::List(vec!["https://notes.example".parse().unwrap()]);
        let none = CorsAllowedOrigins::List(vec![]);
        let mut headers = HeaderMap::new();

        headers.insert(header::HOST, "example:80".parse().unwrap());
        assert!(none.allows_websocket_origin(&headers, &uri));

        headers.insert(header::ORIGIN, "http://example".parse().unwrap());
        assert!(none.allows_websocket_origin(&headers, &uri));

        headers.insert(header::ORIGIN, "https://notes.example".parse().unwrap());

        assert!(allowed.allows_websocket_origin(&headers, &uri));
        assert!(!none.allows_websocket_origin(&headers, &uri));

        headers.insert(header::ORIGIN, "https://other.example".parse().unwrap());
        assert!(!allowed.allows_websocket_origin(&headers, &uri));

        headers.insert(header::ORIGIN, "HTTPS://NOTES.EXAMPLE".parse().unwrap());

        assert!(allowed.allows_websocket_origin(&headers, &uri));
        assert!(CorsAllowedOrigins::Any.allows_websocket_origin(&headers, &uri));
    }
}
