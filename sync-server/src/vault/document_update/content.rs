use anyhow::ensure;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use reconcile_text::{NumberOrText, apply_diff};

pub(super) enum EncodedContent {
    Snapshot(String),
    Diff {
        diff: Vec<NumberOrText>,
        parent: Vec<u8>,
    },
}

impl EncodedContent {
    pub(super) fn decode(self, limit: usize) -> anyhow::Result<Vec<u8>> {
        match self {
            Self::Snapshot(encoded) => decode_snapshot(encoded, limit),
            Self::Diff { diff, parent } => apply_text_diff(&parent, &diff, limit),
        }
    }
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
