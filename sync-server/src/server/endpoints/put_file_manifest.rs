use std::sync::Arc;

use anyhow::anyhow;
use axum::{Extension, Json, extract::State};
use tracing::debug;

use super::utils::{commit_and_notify, find_replayed_request, fingerprint_request};
use crate::{
    app_state::{AppState, database::Database},
    errors::SyncServerError,
    server::{
        auth::{DeviceIdHeader, VaultContext},
        portable_path::validate_path,
        requests::PushFileManifest,
        responses::{FileManifestUpdateResponse, HistoryResponse},
    },
};

#[axum::debug_handler]
pub async fn put_file_manifest(
    Extension(ctx): Extension<VaultContext>,
    device: DeviceIdHeader,
    State(state): State<Arc<AppState>>,
    Json(push): Json<PushFileManifest>,
) -> Result<HistoryResponse<Json<FileManifestUpdateResponse>>, SyncServerError> {
    debug!("Pushing file manifest for vault `{}`", ctx.vault_id);

    // BTreeMap canonicalizes file manifest entries for request fingerprinting.
    let (mut push, fingerprint) = tokio::task::spawn_blocking(move || {
        fingerprint_request(&("file_manifest", &push)).map(|hash| (push, hash))
    })
    .await??;

    let mut tx = state
        .database
        .create_write_transaction(&ctx.vault_id)
        .await?;

    if let Some(checkpoint) = find_replayed_request(&mut tx, push.request_id, &fingerprint).await? {
        let event_id = checkpoint.event_id();
        if !Database::has_file_manifest(&mut tx, event_id).await? {
            return Err(SyncServerError::ServerError(anyhow!(
                "Stored event does not match file manifest request"
            )));
        }
        return Ok(HistoryResponse::new(
            checkpoint,
            Json(FileManifestUpdateResponse::Accepted {
                file_manifest_id: event_id,
            }),
        ));
    }

    let latest_id = Database::get_latest_file_manifest_id(&mut tx).await?;
    if latest_id != push.parent_file_manifest_id {
        return Ok(HistoryResponse::at(
            &mut tx,
            latest_id,
            Json(FileManifestUpdateResponse::StaleBase {
                file_manifest_id: latest_id,
            }),
        )
        .await?);
    }

    for path in push
        .changes
        .values()
        .flatten()
        .chain(push.directory_changes.keys())
    {
        validate_path(path).map_err(SyncServerError::ClientError)?;
    }
    let (entries, directories) =
        Database::get_touched_manifest_paths(&mut tx, &push.changes, &push.directory_changes)
            .await
            .map_err(manifest_database_error)?;
    push.changes
        .retain(|id, path| entries.get(id) != path.as_ref());
    let new_doc_ids: Vec<_> = push
        .changes
        .iter()
        .filter(|(id, path)| path.is_some() && !entries.contains_key(id))
        .map(|(id, _)| *id)
        .collect();
    push.directory_changes
        .retain(|path, present| directories.contains(path) != *present);
    if let Some(missing) = Database::get_missing_document(&mut tx, &new_doc_ids)
        .await
        .map_err(manifest_database_error)?
    {
        return Err(SyncServerError::ClientError(anyhow!(
            "File manifest references missing content: {missing}"
        )));
    }

    let checkpoint = Database::allocate_event(&mut tx, push.request_id, &fingerprint).await?;
    let id = checkpoint.event_id();
    Database::insert_file_manifest_delta(
        &mut tx,
        id,
        push.parent_file_manifest_id,
        &push.changes,
        &push.directory_changes,
        &ctx.user_id,
        &device.0,
    )
    .await
    .map_err(manifest_database_error)?;

    let response = FileManifestUpdateResponse::Accepted {
        file_manifest_id: id,
    };
    commit_and_notify(tx, &state, ctx.vault_id, id).await?;
    Ok(HistoryResponse::new(checkpoint, Json(response)))
}

fn manifest_database_error(error: impl Into<SyncServerError>) -> SyncServerError {
    const SQLITE_TOOBIG: &str = "18";
    let error = error.into();
    if let SyncServerError::ServerError(cause) = &error
        && let Some(sqlx::Error::Database(database)) = cause.downcast_ref::<sqlx::Error>()
        && database.code().as_deref() == Some(SQLITE_TOOBIG)
    {
        return SyncServerError::ClientError(anyhow!("Manifest exceeds SQLite's size limit"));
    }
    error
}
