use anyhow::{anyhow, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use reconcile_text::{NumberOrText, apply_diff};

use super::{
    DocumentMutation, DocumentOperation, DocumentUpload, PendingOperation, PreparedOperation,
    PreparedUpload,
};
use crate::errors::SyncServerError;

impl DocumentUpload {
    pub(super) async fn prepare_operation(
        self,
        pending: PendingOperation,
        max_body_bytes: usize,
        mutation: &DocumentMutation,
    ) -> Result<PreparedUpload, SyncServerError> {
        let operation = match pending {
            PendingOperation::Rename { parent_id, path } => {
                return Ok(PreparedUpload {
                    operation: DocumentOperation::Rename { parent_id, path },
                    admission: self,
                });
            }
            PendingOperation::Delete { parent_id } => {
                return Ok(PreparedUpload {
                    operation: DocumentOperation::Delete { parent_id },
                    admission: self,
                });
            }
            other => other,
        };

        let limit = document_byte_limit(
            max_body_bytes,
            mutation.user_id.as_ref(),
            &mutation.device_id,
        )
        .map_err(SyncServerError::ClientError)?;

        // The blocking task owns admission even if the request is cancelled during decoding.
        tokio::task::spawn_blocking(move || {
            let operation = match operation {
                PendingOperation::Create { path, snapshot } => PreparedOperation::Create {
                    path,
                    content: decode_snapshot(snapshot, limit)?,
                },
                PendingOperation::EditSnapshot {
                    parent_id,
                    path,
                    snapshot,
                } => PreparedOperation::Edit {
                    parent_id,
                    path,
                    content: decode_snapshot(snapshot, limit)?,
                },
                PendingOperation::EditDiff {
                    parent_id,
                    path,
                    diff,
                    parent_bytes,
                } => PreparedOperation::Edit {
                    parent_id,
                    path,
                    content: apply_text_diff(&parent_bytes, &diff, limit)?,
                },
                PendingOperation::Rename { .. } | PendingOperation::Delete { .. } => {
                    unreachable!("content-free operations returned early above")
                }
            };
            Ok(PreparedUpload {
                operation,
                admission: self,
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

fn decode_snapshot(encoded: String, limit: usize) -> anyhow::Result<Vec<u8>> {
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

fn apply_text_diff(parent: &[u8], diff: &[NumberOrText], limit: usize) -> anyhow::Result<Vec<u8>> {
    let text = str::from_utf8(parent)?;
    Ok(apply_diff(text, diff, limit)?.into_bytes())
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
        let snapshot = || STANDARD.encode([0xff, 0, 1, 2]);
        assert_eq!(decode_snapshot(snapshot(), 4).unwrap(), [0xff, 0, 1, 2]);
        assert!(decode_snapshot(snapshot(), 3).is_err());
        assert!(decode_snapshot(STANDARD.encode([0, 1, 2]), 2).is_err());

        let diff = [
            NumberOrText::Number(1),
            NumberOrText::Number(-1),
            NumberOrText::Text("é".to_owned()),
        ];
        let parent = "🌍abc".as_bytes();
        assert_eq!(apply_text_diff(parent, &diff, 6).unwrap(), "🌍é".as_bytes());
        assert!(apply_text_diff(parent, &diff, 5).is_err());
        assert!(apply_text_diff("é".as_bytes(), &[NumberOrText::Number(2)], 4).is_err());
        assert_eq!(apply_text_diff(parent, &[], 0).unwrap(), b"");
    }
}
