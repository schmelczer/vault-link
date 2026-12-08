use reconcile_text::NumberOrText;
use serde::Serialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    protocol::http::{PushContent, PutDocument},
    vault::ids::{DocumentId, VaultUpdateId},
};

/// Persisted receipt format. Field order, JSON names, and omitted content
/// must match existing vaults, including receipts from before this type existed.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReceiptPayload<'a> {
    request_id: Uuid,
    parent_version_id: Option<VaultUpdateId>,
    path: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<ReceiptContent<'a>>,
}

#[derive(Serialize)]
#[serde(tag = "type", content = "value")]
enum ReceiptContent<'a> {
    Snapshot(&'a str),
    Diff(&'a [NumberOrText]),
}

pub(super) fn request_fingerprint(
    document_id: DocumentId,
    push: &PutDocument,
) -> serde_json::Result<[u8; 32]> {
    let PutDocument {
        request_id,
        parent_version_id,
        path,
        content,
        // A retry may use a newer checkpoint on the same history.
        // The checkpoint is a precondition, independent of the stored payload.
        base_state_tag: _,
    } = push;
    let payload = ReceiptPayload {
        request_id: *request_id,
        parent_version_id: *parent_version_id,
        path: path.as_deref(),
        content: content.as_ref().map(|input| match input {
            PushContent::Snapshot(encoded) => ReceiptContent::Snapshot(encoded),
            PushContent::Diff(diff) => ReceiptContent::Diff(diff),
        }),
    };
    let mut digest = digest_io::IoWrapper(Sha256::new());
    serde_json::to_writer(&mut digest, &("document", document_id, payload))?;
    Ok(digest.0.finalize().into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine as _, engine::general_purpose::STANDARD};

    #[test]
    fn request_fingerprints_match_stored_receipts() {
        let document_id = uuid::Uuid::from_u128(1);
        let request_id = uuid::Uuid::from_u128(2);
        let cases = [
            PutDocument {
                base_state_tag: String::from("0:empty"),
                request_id,
                parent_version_id: None,
                path: Some("note.md".to_owned()),
                content: Some(PushContent::Snapshot(STANDARD.encode("hello"))),
            },
            PutDocument {
                base_state_tag: String::from("0:empty"),
                request_id,
                parent_version_id: Some(3),
                path: Some("note.md".to_owned()),
                content: Some(PushContent::Snapshot(STANDARD.encode("world"))),
            },
            PutDocument {
                base_state_tag: String::from("0:empty"),
                request_id,
                parent_version_id: Some(3),
                path: Some("note.md".to_owned()),
                content: Some(PushContent::Diff(vec![
                    NumberOrText::Number(2),
                    NumberOrText::Text("!".to_owned()),
                ])),
            },
            PutDocument {
                base_state_tag: String::from("0:empty"),
                request_id,
                parent_version_id: Some(3),
                path: Some("renamed.md".to_owned()),
                content: None,
            },
            PutDocument {
                base_state_tag: String::from("0:empty"),
                request_id,
                parent_version_id: Some(3),
                path: None,
                content: None,
            },
        ];

        let stored = [
            "1898c82293cc6f949a7c69e656ac441d175f2a0513584e025d6bf408bec5d663",
            "0379c103dc71e2650a6d57370036ef13bd92745c36ec883feeedfb15d0ad0d95",
            "e791b9e884afcc982f3443bec7bff6decc65181be0bdf0b85b631606daaa123d",
            "ac923c3bcac5db6f65d5209539e38002a67404b8de86391ac0e8a3b6d795b71c",
            "f1d4f7992ce66a28e8210afc1c91968a7d422ed580deab7ac46fec17653d7c77",
        ];
        for (push, expected) in cases.into_iter().zip(stored) {
            let actual = request_fingerprint(document_id, &push).unwrap();
            assert_eq!(hex::encode(actual), expected);
        }
    }
}
