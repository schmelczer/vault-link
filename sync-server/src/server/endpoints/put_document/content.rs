use std::path::Path;

use anyhow::anyhow;
use axum::body::Bytes;
use futures_util::{Stream, StreamExt as _};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncSeekExt as _, AsyncWriteExt as _};

use crate::{
    consts::CHUNK_SIZE,
    errors::{ErrorKind, SyncServerError},
};

// Dirty pages count against the same cgroup budget as the server. Let the
// kernel reclaim staged data even when the upload outpaces disk writeback.
const WRITEBACK_INTERVAL: usize = 8 * 1024 * 1024;

#[derive(Debug)]
pub(super) struct StagedContent {
    pub(super) file: tokio::fs::File,
    pub(super) size: usize,
    hash: [u8; 32],
}

impl StagedContent {
    pub(super) fn hash(&self) -> [u8; 32] {
        self.hash
    }

    /// Hash bytes before taking the writer lock. Dropping or cancelling the
    /// request closes the anonymous file on the database volume.
    pub(super) async fn receive(
        dir: &Path,
        mut stream: impl Stream<Item = Result<Bytes, SyncServerError>> + Unpin,
        limit: usize,
    ) -> Result<Self, SyncServerError> {
        let file = tempfile::tempfile_in(dir).map_err(anyhow::Error::from)?;
        let mut file = tokio::fs::File::from_std(file);
        let mut digest = Sha256::new();
        let mut size = 0;
        let mut pending = 0;

        while let Some(frame) = stream.next().await {
            let bytes = frame?;

            if bytes.len() > limit - size {
                return Err(ErrorKind::PayloadTooLarge.error(anyhow!("File exceeds upload limit")));
            }

            size += bytes.len();
            digest.update(&bytes);

            for chunk in bytes.chunks(CHUNK_SIZE) {
                file.write_all(chunk).await.map_err(anyhow::Error::from)?;
                pending += chunk.len();

                if pending >= WRITEBACK_INTERVAL {
                    file.sync_data().await.map_err(anyhow::Error::from)?;
                    pending = 0;
                }
            }
        }

        file.flush().await.map_err(anyhow::Error::from)?;
        file.rewind().await.map_err(anyhow::Error::from)?;

        Ok(Self {
            file,
            size,
            hash: digest.finalize().into(),
        })
    }
}
