use anyhow::ensure;
use base64::{Engine as _, engine::general_purpose::STANDARD};

pub(super) fn decode_snapshot(encoded: String, limit: usize) -> anyhow::Result<Vec<u8>> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decoding_respects_byte_boundaries() {
        let snapshot = || STANDARD.encode([0xff, 0, 1, 2]);
        assert_eq!(decode_snapshot(snapshot(), 4).unwrap(), [0xff, 0, 1, 2]);
        assert!(decode_snapshot(snapshot(), 3).is_err());
        assert!(decode_snapshot(STANDARD.encode([0, 1, 2]), 2).is_err());
    }
}
