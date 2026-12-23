use std::sync::Arc;

use anyhow::Result;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::{
    access::AccessControl,
    config::{Config, ServerConfig},
    presence::VaultHubs,
    shutdown::ShutdownCoordinator,
    storage::Database,
};

#[derive(Debug)]
pub struct AppState {
    pub config: ServerConfig,
    pub access: AccessControl,
    pub database: Database,
    pub vault_hubs: VaultHubs,
    pub transfer_slots: Arc<Semaphore>,
    pub shutdown: ShutdownCoordinator,
}

impl AppState {
    /// Uploads and downloads share one limit for the lifetime of each transfer.
    pub async fn acquire_transfer(&self) -> Result<OwnedSemaphorePermit> {
        Ok(self.transfer_slots.clone().acquire_owned().await?)
    }

    pub async fn try_new(config: Config) -> Result<Arc<Self>> {
        let vault_hubs = VaultHubs::new(config.server.max_clients_per_vault);
        let database = Database::try_new(&config.database).await?;

        let transfer_slots = Arc::new(Semaphore::new(config.server.max_concurrent_transfers));

        Ok(Arc::new(Self {
            access: AccessControl::new(config.users),
            config: config.server,
            database,
            vault_hubs,
            transfer_slots,
            shutdown: ShutdownCoordinator::new(),
        }))
    }
}
