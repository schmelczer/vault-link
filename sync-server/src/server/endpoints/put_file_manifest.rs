use std::collections::BTreeMap;

use anyhow::anyhow;
use axum::{Extension, Json, extract::State};
use tracing::debug;

use super::utils::{commit_and_notify, find_replayed_request, fingerprint_request};
use crate::{
    app_state::{
        AppState,
        database::{
            Database,
            models::{DocumentId, FileManifest},
        },
    },
    errors::SyncServerError,
    server::{
        auth::{DeviceIdHeader, VaultContext},
        portable_path::{validate_manifest_paths, validate_path},
        requests::PushFileManifest,
        responses::{FileManifestUpdateResponse, HistoryResponse},
    },
};

type ManifestDelta = (
    BTreeMap<DocumentId, Option<String>>,
    BTreeMap<String, bool>,
    Vec<DocumentId>,
);

#[axum::debug_handler]
pub async fn put_file_manifest(
    Extension(ctx): Extension<VaultContext>,
    device: DeviceIdHeader,
    State(state): State<AppState>,
    Json(push): Json<PushFileManifest>,
) -> Result<HistoryResponse<Json<FileManifestUpdateResponse>>, SyncServerError> {
    debug!("Pushing file manifest for vault `{}`", ctx.vault_id);

    // BTreeMap canonicalizes file manifest entries for request fingerprinting.
    let fingerprint = fingerprint_request(&("file_manifest", &push))?;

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

    let latest = Database::get_current_file_manifest(&mut tx).await?;
    let (changes, directory_changes, new_doc_ids) = prepare_delta(latest, &push)?;
    if let Some(missing) = Database::get_missing_document(&mut tx, &new_doc_ids).await? {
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
        &changes,
        &directory_changes,
        &ctx.user_id,
        &device.0,
    )
    .await?;

    let response = FileManifestUpdateResponse::Accepted {
        file_manifest_id: id,
    };
    commit_and_notify(tx, &state, ctx.vault_id, id).await?;
    Ok(HistoryResponse::new(checkpoint, Json(response)))
}

fn prepare_delta(
    latest: FileManifest,
    push: &PushFileManifest,
) -> Result<ManifestDelta, SyncServerError> {
    let mut entries = latest.entries;
    let mut normalized_changes = BTreeMap::new();
    let mut new_doc_ids = Vec::new();

    for (&id, next_path) in &push.changes {
        let current = entries.get(&id);
        if current == next_path.as_ref() {
            continue;
        }
        if let Some(path) = next_path {
            if current.is_none() {
                new_doc_ids.push(id);
            }
            entries.insert(id, path.clone());
            normalized_changes.insert(id, Some(path.clone()));
        } else {
            entries.remove(&id);
            normalized_changes.insert(id, None);
        }
    }

    let mut directories = latest.directories;
    let mut normalized_directories = BTreeMap::new();
    for (path, &present) in &push.directory_changes {
        if present {
            if directories.insert(path.clone()) {
                normalized_directories.insert(path.clone(), true);
            }
        } else {
            validate_path(path).map_err(SyncServerError::ClientError)?;
            if directories.remove(path) {
                normalized_directories.insert(path.clone(), false);
            }
        }
    }

    validate_manifest_paths(&entries, &directories).map_err(SyncServerError::ClientError)?;

    Ok((normalized_changes, normalized_directories, new_doc_ids))
}
