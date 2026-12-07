use axum::{
    Json,
    extract::{FromRequest, FromRequestParts, Path, Request, rejection::JsonRejection},
    http::{StatusCode, request::Parts},
};
use reconcile_text::NumberOrText;
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::{
    app_state::database::models::VaultUpdateId, errors::SyncServerError, ids::deserialize_uuid,
};

#[derive(Debug)]
pub struct ValidatedPath<T>(pub T);

impl<S, T> FromRequestParts<S> for ValidatedPath<T>
where
    S: Send + Sync,
    T: DeserializeOwned + Send,
{
    type Rejection = SyncServerError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let Path(value) = Path::<T>::from_request_parts(parts, state)
            .await
            .map_err(|error| SyncServerError::ClientError(error.into()))?;
        Ok(Self(value))
    }
}

#[derive(Debug)]
pub struct ValidatedJson<T>(pub T);

impl<S, T> FromRequest<S> for ValidatedJson<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = SyncServerError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        match Json::<T>::from_request(req, state).await {
            Ok(Json(value)) => Ok(Self(value)),
            Err(JsonRejection::JsonDataError(error)) => {
                Err(SyncServerError::UnprocessableEntity(error.into()))
            }
            Err(JsonRejection::JsonSyntaxError(error)) => {
                Err(SyncServerError::ClientError(error.into()))
            }
            Err(JsonRejection::MissingJsonContentType(error)) => {
                Err(SyncServerError::UnsupportedMediaType(error.into()))
            }
            Err(JsonRejection::BytesRejection(error)) => {
                if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
                    Err(SyncServerError::PayloadTooLarge(error.into()))
                } else {
                    Err(SyncServerError::ClientError(error.into()))
                }
            }
            Err(error) => Err(SyncServerError::ClientError(error.into())),
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct PutDocument {
    #[serde(deserialize_with = "deserialize_uuid")]
    pub request_id: uuid::Uuid,
    pub parent_version_id: Option<VaultUpdateId>,
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub content: Option<PushContent>,
}

#[derive(Debug, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "type", content = "value")]
#[serde(deny_unknown_fields)]
pub enum PushContent {
    Snapshot(String),
    Diff(#[cfg_attr(test, ts(type = "Array<number | string>"))] Vec<NumberOrText>),
}

#[cfg(test)]
mod tests {
    use super::{PushContent, PutDocument};

    #[test]
    fn content_values_must_match_their_tags() {
        for invalid in [
            r#"{"type":"Snapshot","value":[]}"#,
            r#"{"value":"text","type":"Diff"}"#,
            r#"{"type":"Diff","value":[true]}"#,
            r#"{"type":"Delete","value":""}"#,
            r#"{"value":[],"value":[],"type":"Diff"}"#,
        ] {
            assert!(serde_json::from_str::<PushContent>(invalid).is_err());
        }
    }

    #[test]
    fn put_document_deserializes_create_edit_rename_and_delete() {
        let create: PutDocument = serde_json::from_str(
            r#"{
                "requestId": "00000000-0000-0000-0000-000000000001",
                "parentVersionId": null,
                "path": "Notes/Café.md",
                "content": {"type": "Snapshot", "value": ""}
            }"#,
        )
        .unwrap();
        assert_eq!(create.parent_version_id, None);
        assert_eq!(create.path.as_deref(), Some("Notes/Café.md"));
        assert!(create.content.is_some());

        let rename: PutDocument = serde_json::from_str(
            r#"{
                "requestId": "00000000-0000-0000-0000-000000000002",
                "parentVersionId": 3,
                "path": "Notes/Renamed.md"
            }"#,
        )
        .unwrap();
        assert_eq!(rename.parent_version_id, Some(3));
        assert_eq!(rename.path.as_deref(), Some("Notes/Renamed.md"));
        assert!(rename.content.is_none());

        let delete: PutDocument = serde_json::from_str(
            r#"{
                "requestId": "00000000-0000-0000-0000-000000000003",
                "parentVersionId": 4,
                "path": null
            }"#,
        )
        .unwrap();
        assert_eq!(delete.parent_version_id, Some(4));
        assert_eq!(delete.path, None);
        assert!(delete.content.is_none());
    }
}
