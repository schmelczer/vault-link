use anyhow::anyhow;
use sha2::{Digest, Sha256};
use tracing::error;

use crate::{
    app_state::{
        AppState,
        database::{
            Database, HistoryCheckpoint, Transaction, WriteTransaction, models::VaultUpdateId,
        },
    },
    errors::SyncServerError,
    ids::VaultId,
};

pub(super) async fn find_replayed_request(
    tx: &mut Transaction<'_>,
    request_id: uuid::Uuid,
    fingerprint: &[u8],
) -> Result<Option<HistoryCheckpoint>, SyncServerError> {
    let Some((checkpoint, stored_fingerprint)) =
        Database::find_event_by_request_id(tx, request_id).await?
    else {
        return Ok(None);
    };

    if stored_fingerprint != fingerprint {
        return Err(SyncServerError::ClientError(anyhow!(
            "Request ID was reused with a different payload"
        )));
    }

    Ok(Some(checkpoint))
}

/// Hash the canonical wire payload, including the operation and document ID.
pub(super) fn fingerprint_request(
    payload: &impl serde::Serialize,
) -> Result<[u8; 32], SyncServerError> {
    let mut digest = digest_io::IoWrapper(Sha256::new());
    serde_json::to_writer(&mut digest, payload)
        .map_err(|error| SyncServerError::ServerError(error.into()))?;
    Ok(digest.0.finalize().into())
}

/// Never advertise a write before its event and data are durably committed.
/// Run in a spawned task so an HTTP client disconnect mid-commit cannot drop
/// the post-commit wakeup notification.
pub(super) async fn commit_and_notify(
    tx: WriteTransaction,
    state: &AppState,
    vault: VaultId,
    head_event_id: VaultUpdateId,
) -> Result<(), SyncServerError> {
    let vaults = state.vaults.clone();
    tokio::spawn(async move {
        if let Err(err) = tx.commit().await {
            error!("Failed to commit transaction for vault `{vault}`: {err}");
            return Err(err);
        }
        vaults.notify_about_vault_update(&vault, head_event_id);
        Ok(())
    })
    .await??;

    Ok(())
}
