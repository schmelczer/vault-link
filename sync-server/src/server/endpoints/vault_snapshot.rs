use std::sync::Arc;

use axum::{
    Json,
    extract::{FromRequestParts, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use headers::{ETag, Header, HeaderMapExt as _, IfNoneMatch};
use serde::Deserialize;
use tracing::debug;

use crate::{
    app_state::AppState, errors::SyncServerError, server::auth::VaultContext,
    vault::document::VaultSnapshot,
};

#[derive(Debug, Deserialize, FromRequestParts)]
#[from_request(via(Query), rejection(SyncServerError))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SnapshotQuery {
    base_state_tag: Option<String>,
}

#[axum::debug_handler]
pub async fn vault_snapshot(
    ctx: VaultContext,
    headers: HeaderMap,
    query: SnapshotQuery,
    State(state): State<Arc<AppState>>,
) -> Result<Response, SyncServerError> {
    debug!("Fetching vault snapshot for vault `{}`", ctx.vault_id);

    let mut tx = state
        .database
        .create_readonly_transaction(&ctx.vault_id)
        .await?;
    let mut read = tx.queries();
    let head = read.get_vault_head().await?;

    let etag = format!("\"{}\"", head.state_tag)
        .parse::<ETag>()
        .map_err(anyhow::Error::from)?;
    let unchanged = if_none_match_matches(&headers, &etag);
    let mut response_headers = HeaderMap::new();
    response_headers.typed_insert(etag);

    if unchanged {
        return Ok((StatusCode::NOT_MODIFIED, response_headers).into_response());
    }

    let history_reset = match query.base_state_tag {
        Some(base) => {
            Some(base != head.state_tag && read.resolve_state_tag(&base, 0).await?.is_none())
        }
        None => None,
    };

    let snapshot = VaultSnapshot {
        head_event_id: head.event_id,
        state_tag: head.state_tag,
        history_reset,
        documents: read.get_current_documents().await?,
    };

    drop(tx);

    Ok((response_headers, Json(snapshot)).into_response())
}

fn if_none_match_matches(headers: &HeaderMap, etag: &ETag) -> bool {
    headers.get_all(header::IF_NONE_MATCH).iter().any(|value| {
        if value.to_str().is_ok_and(|text| text.trim() == "*") {
            return true;
        }

        IfNoneMatch::decode(&mut std::iter::once(value))
            .is_ok_and(|condition| !condition.precondition_passes(etag))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn if_none_match_respects_quotes_and_rejects_unquoted_tags() {
        let etag = "\"0:empty\"".parse::<ETag>().unwrap();

        for matching in [
            "*",
            " * ",
            " \"0:empty\" ",
            "W/\"0:empty\"",
            "\"other\", \"0:empty\"",
            "\"a,b\", W/\"0:empty\"",
            "\"other\", , \"0:empty\"",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(header::IF_NONE_MATCH, matching.parse().unwrap());

            assert!(
                if_none_match_matches(&headers, &etag),
                "should match: {matching}"
            );
        }

        let mut repeated = HeaderMap::new();
        repeated.append(header::IF_NONE_MATCH, "invalid".parse().unwrap());
        repeated.append(header::IF_NONE_MATCH, "W/\"0:empty\"".parse().unwrap());

        assert!(if_none_match_matches(&repeated, &etag));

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
                !if_none_match_matches(&headers, &etag),
                "should not match: {non_matching}"
            );
        }
    }
}
