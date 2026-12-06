pub mod database;
pub mod vault_hubs;

use std::sync::Arc;

use anyhow::Result;
use database::Database;
use tokio::sync::Semaphore;
use vault_hubs::VaultHubs;

use crate::config::Config;

#[derive(Debug)]
pub struct AppState {
    pub config: Config,
    pub database: Database,
    pub vaults: VaultHubs,
    pub upload_slots: Arc<Semaphore>,
}

impl AppState {
    pub async fn try_new(config: Config) -> Result<Arc<Self>> {
        let vaults = VaultHubs::new(config.server.max_clients_per_vault);
        let database = Database::try_new(&config.database).await?;

        let upload_slots = Arc::new(Semaphore::new(config.server.max_concurrent_uploads));
        Ok(Arc::new(Self {
            config,
            database,
            vaults,
            upload_slots,
        }))
    }
}
