use core::time::Duration;
use std::{
    collections::HashMap,
    ops::{Deref, DerefMut},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use anyhow::{Context as _, Result};
use sha2::{Digest, Sha256};
use sqlx::{Pool, Sqlite, sqlite::SqliteConnectOptions, sqlite::SqlitePoolOptions};
use tokio::sync::{OnceCell, OwnedMutexGuard};

pub mod models;

mod history;
mod mutations;
mod queries;

pub use history::HistoryCheckpoint;
pub use queries::EventsPage;

#[cfg(test)]
mod tests;

use crate::{
    config::DatabaseConfig,
    consts::{BUSY_TIMEOUT, IDLE_CONNECTION_TIMEOUT},
    ids::VaultId,
};

const VAULT_DATABASE_DIRECTORY: &str = "vaults";

#[derive(Debug)]
struct VaultPool {
    pool: Pool<Sqlite>,
    write_lock: Arc<tokio::sync::Mutex<()>>,
}

type PoolSlot = Arc<OnceCell<Arc<VaultPool>>>;
type VaultPools = Mutex<HashMap<VaultId, PoolSlot>>;

#[derive(Clone, Debug)]
pub struct Database {
    config: DatabaseConfig,
    pools: Arc<VaultPools>,
}

pub type Transaction<'a> = sqlx::Transaction<'a, Sqlite>;

/// Write transaction paired with an in-process per-vault write lock so
/// concurrent writers queue in Tokio instead of exhausting `SQLite` pool slots
/// needed by concurrent WAL readers.
#[derive(Debug)]
pub struct WriteTransaction {
    tx: Transaction<'static>,
    write_guard: OwnedMutexGuard<()>,
}

impl WriteTransaction {
    pub async fn commit(self) -> Result<(), sqlx::Error> {
        let Self { tx, write_guard } = self;
        let result = tx.commit().await;
        drop(write_guard);
        result
    }
}

impl Deref for WriteTransaction {
    type Target = Transaction<'static>;

    fn deref(&self) -> &Self::Target {
        &self.tx
    }
}

impl DerefMut for WriteTransaction {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.tx
    }
}

impl Database {
    pub async fn try_new(config: &DatabaseConfig) -> Result<Self> {
        let vault_directory = config
            .databases_directory_path
            .join(VAULT_DATABASE_DIRECTORY);

        if !tokio::fs::try_exists(&vault_directory).await? {
            #[cfg(unix)]
            let dirs_to_flush = Self::missing_directories_and_parent(&vault_directory).await?;

            tokio::fs::create_dir_all(&vault_directory)
                .await
                .with_context(|| {
                    format!(
                        "Failed to create databases directory at `{}`",
                        config.databases_directory_path.to_string_lossy()
                    )
                })?;

            // SQLite flushes its own files, not directories created by this process.
            #[cfg(unix)]
            for dir in &dirs_to_flush {
                Self::flush_directory(dir).await?;
            }
        }

        let pools = Arc::new(VaultPools::default());
        let registry = Arc::downgrade(&pools);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(IDLE_CONNECTION_TIMEOUT).await;
                let Some(pools) = registry.upgrade() else {
                    break;
                };
                Self::evict_drained_pools(&pools);
            }
        });
        Ok(Self {
            config: config.clone(),
            pools,
        })
    }

    fn evict_drained_pools(pools: &VaultPools) {
        pools.lock().unwrap().retain(|_, slot| {
            // An opener holds the slot, a caller acquiring a connection holds
            // the VaultPool, and checked-out transactions count toward size().
            // SQLx drains idle connections down to zero after its idle timeout.
            Arc::strong_count(slot) > 1
                || slot
                    .get()
                    .is_some_and(|pool| Arc::strong_count(pool) > 1 || pool.pool.size() > 0)
        });
    }

    fn get_database_path(config: &DatabaseConfig, vault: &VaultId) -> PathBuf {
        // Hash the normalized vault name into a fixed-length ASCII filename so
        // filesystem case/Unicode aliasing (e.g. composed vs. decomposed é on
        // macOS) cannot make separately authorized vaults share a database.
        let digest = Sha256::digest(vault.as_str().as_bytes());
        config
            .databases_directory_path
            .join(VAULT_DATABASE_DIRECTORY)
            .join(format!("{}.sqlite", hex::encode(digest)))
    }

    async fn open_database(&self, file_name: &Path) -> Result<Pool<Sqlite>> {
        let connection_options = SqliteConnectOptions::new()
            .filename(file_name)
            .create_if_missing(true)
            .busy_timeout(BUSY_TIMEOUT)
            // Keep the SQLite worker from queuing a whole page of large manifest deltas.
            .row_buffer_size(1)
            .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
            .synchronous(sqlx::sqlite::SqliteSynchronous::Full)
            .pragma("fullfsync", "ON")
            .foreign_keys(true);

        let pool = SqlitePoolOptions::new()
            .min_connections(0)
            .max_connections(self.config.max_connections_per_vault)
            .idle_timeout(Some(IDLE_CONNECTION_TIMEOUT))
            .acquire_slow_threshold(Duration::from_secs(30))
            .test_before_acquire(false)
            .connect_with(connection_options)
            .await
            .with_context(|| format!("Cannot open database at `{}`", file_name.display()))?;

        if let Err(error) = Self::run_migrations(&pool).await {
            pool.close().await;
            return Err(error)
                .with_context(|| format!("Cannot migrate vault at `{}`", file_name.display()));
        }

        #[cfg(unix)]
        // A previous opener may have created the file and failed before syncing its name.
        if let Some(directory) = file_name.parent()
            && let Err(error) = Self::flush_directory(directory).await
        {
            pool.close().await;
            return Err(error);
        }

        Ok(pool)
    }

    async fn run_migrations(pool: &Pool<Sqlite>) -> Result<()> {
        // SQLx's SQLite migrator has no lock of its own. Serialize the history
        // check and pending migrations across processes opening the same vault.
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::migrate!("src/app_state/database/migrations")
            .run_direct(None, &mut *tx, false)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Collect missing directories that `create_dir_all` will create, plus the
    /// immediate existing parent whose directory entry will be modified.
    #[cfg(unix)]
    async fn missing_directories_and_parent(target: &Path) -> Result<Vec<PathBuf>> {
        let mut dirs = Vec::new();
        let mut current = target;
        loop {
            let path = if current.as_os_str().is_empty() {
                Path::new(".")
            } else {
                current
            };
            dirs.push(path.to_path_buf());
            if tokio::fs::try_exists(path).await? {
                break;
            }
            let Some(parent) = current.parent() else {
                break;
            };
            current = parent;
        }
        Ok(dirs)
    }

    #[cfg(unix)]
    async fn flush_directory(directory: &Path) -> Result<()> {
        tokio::fs::File::open(directory)
            .await
            .with_context(|| format!("Cannot open directory {}", directory.display()))?
            .sync_all()
            .await
            .with_context(|| format!("Cannot flush directory {}", directory.display()))
    }

    async fn get_vault_pool(&self, vault: &VaultId) -> Result<Arc<VaultPool>> {
        let cell = {
            let mut pools = self.pools.lock().unwrap();
            pools.entry(vault.clone()).or_default().clone()
        };

        let result = cell
            .get_or_try_init(|| async {
                let file_name = Self::get_database_path(&self.config, vault);
                let pool = self.open_database(&file_name).await?;
                Ok::<_, anyhow::Error>(Arc::new(VaultPool {
                    pool,
                    write_lock: Arc::default(),
                }))
            })
            .await;

        match result {
            Ok(vault_pool) => Ok(Arc::clone(vault_pool)),
            Err(error) => {
                // Remove an uninitialized slot if no other caller holds a reference to it.
                let mut pools = self.pools.lock().unwrap();
                if let Some(stored) = pools.get(vault)
                    && Arc::ptr_eq(stored, &cell)
                    && !cell.initialized()
                    && Arc::strong_count(&cell) == 2
                {
                    pools.remove(vault);
                }
                Err(error)
            }
        }
    }

    /// Attempting to write from this transaction might result in a
    /// database locked error. Use this transaction for read-only operations.
    pub async fn create_readonly_transaction(
        &self,
        vault: &VaultId,
    ) -> Result<Transaction<'static>> {
        self.get_vault_pool(vault)
            .await?
            .pool
            .begin()
            .await
            .context("Cannot create transaction")
    }

    pub async fn create_write_transaction(&self, vault: &VaultId) -> Result<WriteTransaction> {
        let vault_pool = self.get_vault_pool(vault).await?;
        let write_guard = Arc::clone(&vault_pool.write_lock).lock_owned().await;
        let tx = vault_pool
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .context("Cannot create write transaction")?;
        Ok(WriteTransaction { tx, write_guard })
    }
}
