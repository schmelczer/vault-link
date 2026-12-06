pub mod database;
pub mod vault_hubs;

use std::sync::{Arc, Mutex, PoisonError};

use anyhow::Result;
use database::Database;
use tokio::sync::{Semaphore, mpsc, watch};
use vault_hubs::VaultHubs;

use crate::config::Config;

#[derive(Debug)]
pub struct AppState {
    pub config: Config,
    pub database: Database,
    pub vaults: VaultHubs,
    pub upload_slots: Arc<Semaphore>,
    pub download_slots: Arc<Semaphore>,
    shutdown: watch::Sender<bool>,
    active_tasks: Mutex<Option<mpsc::Sender<()>>>,
    drain_rx: tokio::sync::Mutex<Option<mpsc::Receiver<()>>>,
}

impl AppState {
    pub async fn try_new(config: Config) -> Result<Arc<Self>> {
        let vaults = VaultHubs::new(config.server.max_clients_per_vault);
        let database = Database::try_new(&config.database).await?;

        let upload_slots = Arc::new(Semaphore::new(config.server.max_concurrent_uploads));
        let download_slots = Arc::new(Semaphore::new(config.server.max_concurrent_uploads));
        let (shutdown, _) = watch::channel(false);
        let (drain_tx, drain_rx) = mpsc::channel(1);
        Ok(Arc::new(Self {
            config,
            database,
            vaults,
            upload_slots,
            download_slots,
            shutdown,
            active_tasks: Mutex::new(Some(drain_tx)),
            drain_rx: tokio::sync::Mutex::new(Some(drain_rx)),
        }))
    }

    pub fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown.subscribe()
    }

    pub fn is_shutting_down(&self) -> bool {
        *self.shutdown.borrow()
    }

    pub fn track_task(&self) -> Option<mpsc::Sender<()>> {
        self.active_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    pub fn begin_shutdown(&self) {
        let _ = self.shutdown.send(true);
    }

    pub async fn drain_background_tasks(&self) {
        self.begin_shutdown();
        self.active_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        let rx = self.drain_rx.lock().await.take();
        if let Some(mut rx) = rx {
            let _ = rx.recv().await;
        }
    }
}
