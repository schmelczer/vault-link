pub mod database;
pub mod vault_hubs;

use anyhow::Result;
use database::Database;
use vault_hubs::VaultHubs;

use crate::config::Config;

#[derive(Clone, Debug)]
pub struct AppState {
    pub config: Config,
    pub database: Database,
    pub vaults: VaultHubs,
}

impl AppState {
    pub async fn try_new(config: Config) -> Result<Self> {
        let vaults = VaultHubs::new(config.server.max_clients_per_vault);
        let database = Database::try_new(&config.database).await?;

        Ok(Self {
            config,
            database,
            vaults,
        })
    }
}
