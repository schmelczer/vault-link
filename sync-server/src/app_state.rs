pub mod database;
pub mod vault_hubs;

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use anyhow::Result;
use database::Database;
use tokio::sync::{Semaphore, mpsc, watch};
use vault_hubs::VaultHubs;

use crate::config::Config;

#[derive(Debug)]
pub struct ShutdownCoordinator {
    signal: watch::Sender<bool>,
    active_tasks: Mutex<Option<mpsc::Sender<()>>>,
    drain_rx: tokio::sync::Mutex<Option<mpsc::Receiver<()>>>,
}

impl ShutdownCoordinator {
    fn new() -> Self {
        let (signal, _) = watch::channel(false);
        let (drain_tx, drain_rx) = mpsc::channel(1);
        Self {
            signal,
            active_tasks: Mutex::new(Some(drain_tx)),
            drain_rx: tokio::sync::Mutex::new(Some(drain_rx)),
        }
    }

    fn lock_active_tasks(&self) -> MutexGuard<'_, Option<mpsc::Sender<()>>> {
        self.active_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    pub fn subscribe(&self) -> watch::Receiver<bool> {
        self.signal.subscribe()
    }

    pub fn is_shutting_down(&self) -> bool {
        *self.signal.borrow()
    }

    pub fn track_task(&self) -> Option<mpsc::Sender<()>> {
        self.lock_active_tasks().clone()
    }

    pub fn begin(&self) {
        let _ = self.signal.send(true);
    }

    pub async fn drain(&self) {
        self.begin();
        self.lock_active_tasks().take();
        let rx = self.drain_rx.lock().await.take();
        if let Some(mut rx) = rx {
            let _ = rx.recv().await;
        }
    }
}

#[derive(Debug)]
pub struct AppState {
    pub config: Config,
    pub database: Database,
    pub vaults: VaultHubs,
    pub upload_slots: Arc<Semaphore>,
    pub download_slots: Arc<Semaphore>,
    pub shutdown: ShutdownCoordinator,
}

impl AppState {
    pub async fn try_new(config: Config) -> Result<Arc<Self>> {
        let vaults = VaultHubs::new(config.server.max_clients_per_vault);
        let database = Database::try_new(&config.database).await?;

        let upload_slots = Arc::new(Semaphore::new(config.server.max_concurrent_uploads));
        let download_slots = Arc::new(Semaphore::new(config.server.max_concurrent_uploads));
        Ok(Arc::new(Self {
            config,
            database,
            vaults,
            upload_slots,
            download_slots,
            shutdown: ShutdownCoordinator::new(),
        }))
    }
}
