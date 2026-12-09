use std::sync::Arc;

use anyhow::Result;
use tokio::sync::Semaphore;

use crate::{
    access::AccessControl,
    config::{Config, ServerConfig},
    presence::VaultHubs,
    shutdown::ShutdownCoordinator,
    storage::Database,
    vault::document_update::DocumentWriter,
};

#[derive(Debug)]
pub struct AppState {
    pub config: ServerConfig,
    pub access: AccessControl,
    pub database: Database,
    pub vault_hubs: VaultHubs,
    pub upload_slots: Arc<Semaphore>,
    pub download_slots: Arc<Semaphore>,
    pub shutdown: ShutdownCoordinator,
}

impl AppState {
    pub async fn try_new(config: Config) -> Result<Arc<Self>> {
        let vault_hubs = VaultHubs::new(config.server.max_clients_per_vault);
        let database = Database::try_new(&config.database).await?;

        let upload_slots = Arc::new(Semaphore::new(config.server.max_concurrent_uploads));
        let download_slots = Arc::new(Semaphore::new(config.server.max_concurrent_uploads));
        Ok(Arc::new(Self {
            access: AccessControl::new(config.users),
            config: config.server,
            database,
            vault_hubs,
            upload_slots,
            download_slots,
            shutdown: ShutdownCoordinator::new(),
        }))
    }

    pub fn document_writer(&self) -> DocumentWriter<'_> {
        DocumentWriter {
            database: &self.database,
            shutdown: &self.shutdown,
            max_body_bytes: self.config.max_body_bytes(),
            hubs: &self.vault_hubs,
        }
    }
}
