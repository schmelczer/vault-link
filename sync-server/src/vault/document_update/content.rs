use std::path::Path;

use anyhow::anyhow;
use axum::body::Body;
use futures_util::StreamExt as _;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncSeekExt as _, AsyncWriteExt as _};

use crate::{
    consts::CHUNK_SIZE,
    errors::{ErrorKind, SyncServerError},
};

#[derive(Debug)]
pub struct StagedContent {
    pub(super) file: tokio::fs::File,
    pub(super) size: usize,
    pub(super) hash: [u8; 32],
}

impl StagedContent {
    /// Verify bytes before taking the writer lock. Dropping or cancelling the
    /// request closes the anonymous file on the database volume.
    pub async fn receive(
        dir: &Path,
        body: Body,
        limit: usize,
        expected: [u8; 32],
    ) -> Result<Self, SyncServerError> {
        let file = tempfile::tempfile_in(dir).map_err(anyhow::Error::from)?;
        let mut file = tokio::fs::File::from_std(file);
        let mut digest = Sha256::new();
        let mut stream = body.into_data_stream();
        let mut size = 0;

        while let Some(frame) = stream.next().await {
            let bytes = frame.map_err(|e| ErrorKind::ClientError.error(e))?;
            if bytes.len() > limit - size {
                return Err(ErrorKind::PayloadTooLarge.error(anyhow!("File exceeds upload limit")));
            }

            size += bytes.len();
            digest.update(&bytes);

            for chunk in bytes.chunks(CHUNK_SIZE) {
                file.write_all(chunk).await.map_err(anyhow::Error::from)?;
            }
        }

        if <[u8; 32]>::from(digest.finalize()) != expected {
            return Err(ErrorKind::ClientError.error(anyhow!("Upload SHA-256 mismatch")));
        }

        file.flush().await.map_err(anyhow::Error::from)?;
        file.rewind().await.map_err(anyhow::Error::from)?;

        Ok(Self {
            file,
            size,
            hash: expected,
        })
    }
}
