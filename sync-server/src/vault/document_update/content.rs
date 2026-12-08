use anyhow::{anyhow, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use reconcile_text::apply_diff;

use super::{DocumentMutation, DocumentUpload, PreparedUpload};
use crate::{errors::SyncServerError, protocol::http::PushContent};

impl DocumentUpload {
    pub(super) async fn prepare_content(
        self,
        content: Option<PushContent>,
        parent_bytes: Option<Vec<u8>>,
        max_body_bytes: usize,
        mutation: &DocumentMutation,
    ) -> Result<PreparedUpload, SyncServerError> {
        let Some(content) = content else {
            return Ok(PreparedUpload {
                content: None,
                _admission: self,
            });
        };
        let limit = document_byte_limit(
            max_body_bytes,
            mutation.user_id.as_ref(),
            &mutation.device_id,
        )
        .map_err(SyncServerError::ClientError)?;
        // The blocking task owns admission even if the request is cancelled during decoding.
        tokio::task::spawn_blocking(move || {
            let bytes = decode_content(parent_bytes.as_deref(), content, limit)?;
            Ok(PreparedUpload {
                content: Some(bytes),
                _admission: self,
            })
        })
        .await?
        .map_err(SyncServerError::ClientError)
    }
}

// SQLite caps the whole encoded row. The fixed allowance covers UUID, timestamp,
// integer fields and record headers; the two variable-width metadata fields are charged separately.
fn document_byte_limit(configured: usize, user: &str, device: &str) -> anyhow::Result<usize> {
    let available = (1_000_000_000usize - 128)
        .checked_sub(user.len())
        .and_then(|size| size.checked_sub(device.len()))
        .ok_or_else(|| anyhow!("Document metadata exceeds SQLite's row limit"))?;
    Ok(configured.min(available))
}

fn decode_content(
    parent: Option<&[u8]>,
    content: PushContent,
    limit: usize,
) -> anyhow::Result<Vec<u8>> {
    match content {
        PushContent::Snapshot(encoded) => {
            // For standard padded base64, a valid input of this length decodes
            // to at most two bytes more than the limit. Check the exact result too.
            ensure!(
                encoded.len() <= base64::encoded_len(limit, true).unwrap_or(usize::MAX),
                "Snapshot exceeds decoded byte limit"
            );
            let decoded = STANDARD.decode(encoded)?;
            ensure!(
                decoded.len() <= limit,
                "Snapshot exceeds decoded byte limit"
            );
            Ok(decoded)
        }
        PushContent::Diff(diff) => {
            let text = str::from_utf8(parent.ok_or_else(|| anyhow!("Diff requires a parent"))?)?;
            Ok(apply_diff(text, &diff, limit)?.into_bytes())
        }
    }
}

#[cfg(test)]
mod tests {
    use reconcile_text::NumberOrText;

    use super::*;

    #[test]
    fn storage_budget_includes_variable_length_metadata() {
        let large = usize::MAX;
        assert_eq!(document_byte_limit(8, "alice", "phone").unwrap(), 8);
        assert_eq!(
            document_byte_limit(large, "é", "phone").unwrap(),
            1_000_000_000 - 128 - 7
        );
    }

    #[test]
    fn decoding_respects_byte_boundaries_and_character_counts() {
        let snapshot = || PushContent::Snapshot(STANDARD.encode([0xff, 0, 1, 2]));
        assert_eq!(
            decode_content(None, snapshot(), 4).unwrap(),
            [0xff, 0, 1, 2]
        );
        assert!(decode_content(None, snapshot(), 3).is_err());
        assert!(
            decode_content(None, PushContent::Snapshot(STANDARD.encode([0, 1, 2])), 2).is_err()
        );
        let diff = || {
            PushContent::Diff(vec![
                NumberOrText::Number(1),
                NumberOrText::Number(-1),
                NumberOrText::Text("é".to_owned()),
            ])
        };
        let parent = Some("🌍abc".as_bytes());
        assert_eq!(decode_content(parent, diff(), 6).unwrap(), "🌍é".as_bytes());
        assert!(decode_content(parent, diff(), 5).is_err());
        assert!(
            decode_content(
                Some("é".as_bytes()),
                PushContent::Diff(vec![NumberOrText::Number(2)]),
                4
            )
            .is_err()
        );
        assert_eq!(
            decode_content(parent, PushContent::Diff(vec![]), 0).unwrap(),
            b""
        );
    }
}
