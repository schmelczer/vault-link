//! Checkpoints distinguish restored histories even when numeric event IDs are reused.
use std::fmt;

use anyhow::Result;

use super::{Database, Transaction, models::VaultUpdateId};
use crate::ids::VaultId;

const EMPTY_HISTORY_CHECKPOINT: &str = "0:empty";

#[derive(Debug)]
pub enum HistoryCheckpoint {
    Empty,
    Event {
        event_id: VaultUpdateId,
        token: String,
    },
}

impl HistoryCheckpoint {
    pub fn parse(value: &str) -> Option<Self> {
        if value == EMPTY_HISTORY_CHECKPOINT {
            return Some(Self::Empty);
        }
        let (id, token) = value.split_once(':')?;
        if id.starts_with('0') || !id.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        Some(Self::Event {
            event_id: id.parse().ok()?,
            token: token.to_owned(),
        })
    }

    pub fn event_id(&self) -> VaultUpdateId {
        match self {
            Self::Empty => 0,
            Self::Event { event_id, .. } => *event_id,
        }
    }
}

impl fmt::Display for HistoryCheckpoint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str(EMPTY_HISTORY_CHECKPOINT),
            Self::Event { event_id, token } => write!(f, "{event_id}:{token}"),
        }
    }
}

impl Database {
    /// Read the incarnation of the event whose data is being returned.
    pub async fn checkpoint_at(
        tx: &mut Transaction<'_>,
        event_id: VaultUpdateId,
    ) -> Result<HistoryCheckpoint> {
        if event_id == 0 {
            return Ok(HistoryCheckpoint::Empty);
        }
        let token = sqlx::query_scalar("SELECT event_token FROM events WHERE event_id = ?")
            .bind(event_id)
            .fetch_one(&mut **tx)
            .await?;
        Ok(HistoryCheckpoint::Event { event_id, token })
    }

    pub async fn contains_checkpoint(
        &self,
        vault: &VaultId,
        checkpoint: &HistoryCheckpoint,
    ) -> Result<bool> {
        let HistoryCheckpoint::Event { event_id, token } = checkpoint else {
            return Ok(true);
        };

        // Avoid creating an empty vault database file just to reject a stale checkpoint.
        if !tokio::fs::try_exists(Self::get_database_path(&self.config, vault)).await? {
            return Ok(false);
        }

        let vault_pool = self.get_vault_pool(vault).await?;
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM events WHERE event_id = ? AND event_token = ?)",
        )
        .bind(event_id)
        .bind(token)
        .fetch_one(&vault_pool.pool)
        .await?;

        Ok(exists)
    }
}
