use std::sync::Arc;

use axum::{
    Extension, Json,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use tracing::debug;

use crate::{
    app_state::AppState,
    errors::SyncServerError,
    server::{auth::VaultContext, extractors::ValidatedQuery},
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotQuery {
    base_state_tag: Option<String>,
}

#[axum::debug_handler]
pub async fn vault_snapshot(
    headers: HeaderMap,
    ValidatedQuery(query): ValidatedQuery<SnapshotQuery>,
    Extension(ctx): Extension<VaultContext>,
    State(state): State<Arc<AppState>>,
) -> Result<Response, SyncServerError> {
    debug!("Fetching vault snapshot for vault `{}`", ctx.vault_id);

    let mut tx = state
        .database
        .create_readonly_transaction(&ctx.vault_id)
        .await?;
    let (head_event_id, state_tag) = tx.get_vault_head().await?;
    let etag = HeaderValue::from_str(&format!("\"{state_tag}\""))
        .map_err(|error| SyncServerError::ServerError(error.into()))?;

    if if_none_match_matches(&headers, &state_tag) {
        return Ok((StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response());
    }

    let history_reset = match query.base_state_tag {
        Some(base) => Some(base != state_tag && !tx.contains_state_tag(&base, 0).await?),
        None => None,
    };
    let snapshot = tx
        .get_vault_snapshot_with_head(head_event_id, state_tag, history_reset)
        .await?;
    Ok(([(header::ETAG, etag)], Json(snapshot)).into_response())
}

fn if_none_match_matches(headers: &HeaderMap, state_tag: &str) -> bool {
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .any(|value| header_if_none_match_matches(value, state_tag))
}

fn header_if_none_match_matches(mut rest: &str, state_tag: &str) -> bool {
    rest = rest.trim();
    if rest == "*" {
        return true;
    }

    while !rest.is_empty() {
        rest = rest.trim_start_matches(|c: char| c.is_ascii_whitespace() || c == ',');
        if rest.is_empty() {
            break;
        }

        if let Some(after_weak) = rest.strip_prefix("W/") {
            rest = after_weak;
        }

        let Some(after_open) = rest.strip_prefix('"') else {
            match rest.split_once(',') {
                Some((_, tail)) => {
                    rest = tail;
                    continue;
                }
                None => break,
            }
        };

        let Some((tag, tail)) = after_open.split_once('"') else {
            break;
        };
        let after_close = tail.trim_start_matches(|c: char| c.is_ascii_whitespace());
        if after_close.is_empty() || after_close.starts_with(',') {
            if tag == state_tag {
                return true;
            }
            rest = after_close.strip_prefix(',').unwrap_or("");
        } else {
            match after_close.split_once(',') {
                Some((_, next)) => rest = next,
                None => break,
            }
        }
    }

    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn if_none_match_respects_quotes_and_rejects_unquoted_tags() {
        for matching in [
            "*",
            " \"0:empty\" ",
            "W/\"0:empty\"",
            "\"other\", \"0:empty\"",
            "\"a,b\", W/\"0:empty\"",
            "\"other\", , \"0:empty\"",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(header::IF_NONE_MATCH, matching.parse().unwrap());
            assert!(
                if_none_match_matches(&headers, "0:empty"),
                "should match: {matching}"
            );
        }

        for non_matching in [
            "0:empty",
            "W/0:empty",
            "w/\"0:empty\"",
            "\"a,0:empty,b\"",
            "\"0:empty\"extra",
            "\"0:empty",
            "\"other\"",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(header::IF_NONE_MATCH, non_matching.parse().unwrap());
            assert!(
                !if_none_match_matches(&headers, "0:empty"),
                "should not match: {non_matching}"
            );
        }
    }
}
