use std::{fmt, sync::Arc};

use anyhow::{Context as _, Result};
use serde::{Deserialize, Serialize};

use crate::{
    consts::{
        MAX_CURSOR_DOCUMENTS, MAX_CURSOR_PATH_BYTES, MAX_CURSOR_SPANS, MAX_CURSOR_TOTAL_PATH_BYTES,
    },
    vault::ids::{DeviceId, DocumentId, UserId, VaultUpdateId},
};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentWithCursors {
    // None when the document is locally dirty; clients still render presence
    // and interpolate cursors, while the exact offset is provisional.
    #[cfg_attr(test, ts(as = "Option<f64>"))]
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub vault_update_id: Option<VaultUpdateId>,

    #[serde(deserialize_with = "crate::vault::ids::deserialize_uuid")]
    pub document_id: DocumentId,
    pub relative_path: String,
    pub cursors: Vec<CursorSpan>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CursorSpan {
    pub start: u64,
    pub end: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ClientCursors {
    pub user_name: UserId,
    pub device_id: DeviceId,
    pub documents_with_cursors: Vec<DocumentWithCursors>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CursorPositionFromServer {
    pub clients: Vec<Arc<ClientCursors>>,
}

#[derive(Deserialize, Clone)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebSocketHandshake {
    pub token: String,
    pub device_id: DeviceId,
}

impl fmt::Debug for WebSocketHandshake {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebSocketHandshake")
            .field("token", &"[REDACTED]")
            .field("device_id", &self.device_id)
            .finish()
    }
}

#[derive(Deserialize, Clone, Debug)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CursorPositionFromClient {
    pub documents_with_cursors: Vec<DocumentWithCursors>,
}

impl CursorPositionFromClient {
    pub fn validate(&self) -> Result<()> {
        const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
        let documents = &self.documents_with_cursors;

        anyhow::ensure!(
            documents.len() <= MAX_CURSOR_DOCUMENTS
                && documents.iter().map(|d| d.cursors.len()).sum::<usize>() <= MAX_CURSOR_SPANS,
            "Cursor update exceeds the presence limit"
        );

        let mut total_path_bytes = 0usize;

        for document in documents {
            anyhow::ensure!(
                !document.relative_path.contains('\\')
                    && !matches!(
                        document.relative_path.as_bytes(),
                        [b'a'..=b'z' | b'A'..=b'Z', b':', ..]
                    )
                    && document
                        .relative_path
                        .split('/')
                        .all(|p| !matches!(p, "" | "." | ".."))
                    && document.relative_path.len() <= MAX_CURSOR_PATH_BYTES
                    && !document.relative_path.chars().any(char::is_control),
                "Cursor relativePath must be a nonempty path within the length limit"
            );
            total_path_bytes = total_path_bytes.saturating_add(document.relative_path.len());

            anyhow::ensure!(
                total_path_bytes <= MAX_CURSOR_TOTAL_PATH_BYTES,
                "Cursor update exceeds the path size limit"
            );

            anyhow::ensure!(
                document
                    .vault_update_id
                    .is_none_or(|id| u64::try_from(id).is_ok_and(|id| id <= MAX_SAFE_INTEGER))
                    && document
                        .cursors
                        .iter()
                        .all(|span| span.start <= MAX_SAFE_INTEGER && span.end <= MAX_SAFE_INTEGER),
                "Cursor versions and offsets must be nonnegative JavaScript safe integers"
            );
        }

        Ok(())
    }
}

#[derive(Deserialize, Clone, Debug)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", tag = "type", deny_unknown_fields)]
pub enum WebSocketClientMessage {
    Handshake(WebSocketHandshake),
    CursorPositions(CursorPositionFromClient),
    Ping {},
}

pub fn parse_client_message(text: &str) -> Result<WebSocketClientMessage> {
    let message: WebSocketClientMessage =
        serde_json::from_str(text).context("Invalid client message")?;
    if let WebSocketClientMessage::Handshake(handshake) = &message {
        anyhow::ensure!(!handshake.device_id.trim().is_empty(), "Missing device ID");
    }

    Ok(message)
}

#[derive(Serialize, Clone, Debug)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum WebSocketServerMessage {
    VaultChanged {
        #[serde(rename = "headEventId")]
        head_event_id: VaultUpdateId,
    },
    CursorPositions(CursorPositionFromServer),
    Pong,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_numbers_must_survive_a_javascript_round_trip() {
        let max = (1_i64 << 53) - 1;

        for (version, start, end, valid) in [
            (None, max, 0, true),
            (Some(max), 0, max, true),
            (Some(-1), 0, 0, false),
            (Some(max + 1), 0, 0, false),
            (None, max + 1, 0, false),
            (None, 0, max + 1, false),
        ] {
            let update: CursorPositionFromClient = serde_json::from_value(serde_json::json!({
                "documentsWithCursors": [{
                    "documentId": uuid::Uuid::nil(), "relativePath": "test.md",
                    "vaultUpdateId": version, "cursors": [{"start": start, "end": end}]
                }]
            }))
            .unwrap();

            assert_eq!(update.validate().is_ok(), valid);
        }
    }

    #[test]
    fn cursor_paths_unknown_fields_and_redacted_debug() {
        let handshake = WebSocketHandshake {
            token: "ws-secret-token".to_owned(),
            device_id: "desktop".to_owned(),
        };
        let debug_output = format!("{handshake:?}");

        assert!(!debug_output.contains("ws-secret-token"));
        assert!(debug_output.contains("[REDACTED]"));

        assert!(matches!(
            parse_client_message(r#"{"type":"ping"}"#).unwrap(),
            WebSocketClientMessage::Ping {}
        ));

        for invalid_message in [
            r#"{"type":"handshake","token":"t","deviceId":"d","extra":1}"#,
            r#"{"type":"ping","extra":1}"#,
            r#"{"type":"cursorPositions","documentsWithCursors":[],"extra":1}"#,
        ] {
            assert!(
                parse_client_message(invalid_message).is_err(),
                "accepted {invalid_message}"
            );
        }

        let make_update = |paths: Vec<String>| CursorPositionFromClient {
            documents_with_cursors: paths
                .into_iter()
                .map(|relative_path| DocumentWithCursors {
                    vault_update_id: Some(1),
                    document_id: uuid::Uuid::nil(),
                    relative_path,
                    cursors: vec![],
                })
                .collect(),
        };

        assert!(make_update(vec![String::new()]).validate().is_err());
        assert!(
            make_update(vec!["bad\npath.md".to_owned()])
                .validate()
                .is_err()
        );
        assert!(
            make_update(vec!["a".repeat(MAX_CURSOR_PATH_BYTES + 1)])
                .validate()
                .is_err()
        );
        assert!(
            make_update(vec!["a".repeat(MAX_CURSOR_PATH_BYTES); 5])
                .validate()
                .is_err()
        );
        assert!(
            make_update(vec!["a".repeat(MAX_CURSOR_PATH_BYTES); 4])
                .validate()
                .is_ok()
        );
    }

    #[test]
    fn document_with_cursors_uses_camel_case_wire_fields() {
        let document_id = uuid::Uuid::nil();
        let document = DocumentWithCursors {
            vault_update_id: Some(7),
            document_id,
            relative_path: "note.md".to_owned(),
            cursors: vec![CursorSpan { start: 1, end: 3 }],
        };

        let serialized = serde_json::to_value(&document).unwrap();

        assert_eq!(
            serialized,
            serde_json::json!({
                "vaultUpdateId": 7,
                "documentId": document_id,
                "relativePath": "note.md",
                "cursors": [{ "start": 1, "end": 3 }],
            })
        );

        let deserialized: DocumentWithCursors = serde_json::from_value(serialized).unwrap();
        assert_eq!(deserialized, document);

        let mut draft = serde_json::to_value(&document).unwrap();
        draft["vaultUpdateId"] = serde_json::Value::Null;

        let decoded: DocumentWithCursors = serde_json::from_value(draft.clone()).unwrap();

        assert_eq!(decoded.vault_update_id, None);

        draft.as_object_mut().unwrap().remove("vaultUpdateId");

        assert!(serde_json::from_value::<DocumentWithCursors>(draft).is_err());

        let snake_case = serde_json::json!({
            "vault_update_id": 7,
            "document_id": document_id,
            "relative_path": "note.md",
            "cursors": [],
        });

        assert!(serde_json::from_value::<DocumentWithCursors>(snake_case).is_err());

        let extra_doc_field = serde_json::json!({
            "vaultUpdateId": 7,
            "documentId": document_id,
            "relativePath": "note.md",
            "cursors": [],
            "extra": true,
        });

        assert!(serde_json::from_value::<DocumentWithCursors>(extra_doc_field).is_err());

        let extra_span_field = serde_json::json!({
            "vaultUpdateId": 7,
            "documentId": document_id,
            "relativePath": "note.md",
            "cursors": [{ "start": 1, "end": 2, "extra": 3 }],
        });

        assert!(serde_json::from_value::<DocumentWithCursors>(extra_span_field).is_err());
    }
}
