use std::{
    collections::HashMap,
    ops::{Deref, DerefMut},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use anyhow::{Context as _, Result};
use sha2::{Digest, Sha256};
use sqlx::{Pool, Sqlite, sqlite::SqliteConnectOptions, sqlite::SqlitePoolOptions};
use tokio::sync::{OnceCell, OwnedMutexGuard};

mod mutations;
mod queries;

pub use mutations::document_byte_limit;

#[cfg(test)]
mod tests;

use crate::{
    config::DatabaseConfig,
    consts::{BUSY_TIMEOUT, IDLE_CONNECTION_TIMEOUT},
    vault::ids::{VaultId, VaultUpdateId},
};

const VAULT_DATABASE_DIRECTORY: &str = "vaults";

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("src/storage/migrations");

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AllocatedEvent {
    pub event_id: VaultUpdateId,
    pub state_tag: String,
}

pub const EMPTY_STATE_TAG: &str = "0:empty";

pub fn format_state_tag(event_id: VaultUpdateId, token: &str) -> String {
    format!("{event_id}:{token}")
}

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

/// Read-only snapshot transaction for one vault. When a vault has no database
/// file yet, the inner transaction is `None` and every query reports an empty
/// vault without opening or creating a SQLite database.
#[derive(Debug)]
pub struct ReadTransaction(Option<sqlx::Transaction<'static, Sqlite>>);

/// Write transaction paired with an in-process per-vault write lock so
/// concurrent writers queue in Tokio instead of exhausting `SQLite` pool slots
/// needed by concurrent WAL readers.
#[derive(Debug)]
pub struct WriteTransaction {
    tx: ReadTransaction,
    write_guard: OwnedMutexGuard<()>,
}

impl WriteTransaction {
    fn raw_tx(&mut self) -> &mut sqlx::Transaction<'static, Sqlite> {
        self.tx
            .0
            .as_mut()
            .expect("write transaction always owns an active SQLite transaction")
    }

    #[cfg(test)]
    pub(crate) fn raw_tx_for_test(&mut self) -> &mut sqlx::Transaction<'static, Sqlite> {
        self.raw_tx()
    }

    pub async fn commit(self) -> Result<(), sqlx::Error> {
        let Self { tx, write_guard } = self;
        let result =
            tx.0.expect("write transaction always owns an active SQLite transaction")
                .commit()
                .await;
        drop(write_guard);
        result
    }

    pub async fn rollback(self) -> Result<(), sqlx::Error> {
        let Self { tx, write_guard } = self;
        let result =
            tx.0.expect("write transaction always owns an active SQLite transaction")
                .rollback()
                .await;
        drop(write_guard);
        result
    }
}

impl Deref for WriteTransaction {
    type Target = ReadTransaction;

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

        tokio::fs::create_dir_all(&vault_directory)
            .await
            .with_context(|| {
                format!(
                    "Cannot create vault directory {}",
                    vault_directory.display()
                )
            })?;
        #[cfg(unix)]
        {
            let target = vault_directory.clone();
            tokio::task::spawn_blocking(move || {
                crate::utils::fs_sync::flush_storage_ancestors(&target)
            })
            .await??;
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

    fn lock_pools(pools: &VaultPools) -> MutexGuard<'_, HashMap<VaultId, PoolSlot>> {
        pools.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn evict_drained_pools(pools: &VaultPools) {
        Self::lock_pools(pools).retain(|_, slot| {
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
            // Keep the SQLite worker from queuing a whole page of large rows.
            .row_buffer_size(1)
            .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
            .synchronous(sqlx::sqlite::SqliteSynchronous::Full)
            .pragma("fullfsync", "ON")
            .foreign_keys(true);

        let pool = SqlitePoolOptions::new()
            .min_connections(0)
            .max_connections(self.config.max_connections_per_vault)
            .idle_timeout(Some(IDLE_CONNECTION_TIMEOUT))
            .acquire_timeout(BUSY_TIMEOUT)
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
        if let Some(directory) = file_name.parent().map(Path::to_owned) {
            let flushed = tokio::task::spawn_blocking(move || {
                crate::utils::fs_sync::flush_directory(&directory)
            })
            .await
            .map_err(anyhow::Error::from)
            .and_then(|res| res);
            if let Err(error) = flushed {
                pool.close().await;
                return Err(error);
            }
        }

        Ok(pool)
    }

    async fn run_migrations(pool: &Pool<Sqlite>) -> Result<()> {
        // SQLx's SQLite migrator has no lock of its own. Serialize the history
        // check and pending migrations across processes opening the same vault.
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        MIGRATOR.run_direct(None, &mut *tx, false).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn existing_vault_pool(&self, vault: &VaultId) -> Result<Option<Arc<VaultPool>>> {
        let cached = Self::lock_pools(&self.pools)
            .get(vault)
            .and_then(|slot| slot.get())
            .cloned();

        if cached.is_some() {
            return Ok(cached);
        }

        if !tokio::fs::try_exists(Self::get_database_path(&self.config, vault)).await? {
            return Ok(None);
        }

        Ok(Some(self.get_vault_pool(vault).await?))
    }

    async fn get_vault_pool(&self, vault: &VaultId) -> Result<Arc<VaultPool>> {
        let cell = Self::lock_pools(&self.pools)
            .entry(vault.clone())
            .or_default()
            .clone();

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
                let mut pools = Self::lock_pools(&self.pools);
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

    /// Read a snapshot of the vault. A vault without a database reads as empty
    /// without creating a file or opening a SQLite connection.
    pub async fn create_readonly_transaction(&self, vault: &VaultId) -> Result<ReadTransaction> {
        let Some(vault_pool) = self.existing_vault_pool(vault).await? else {
            return Ok(ReadTransaction(None));
        };
        let tx = vault_pool
            .pool
            .begin()
            .await
            .context("Cannot create transaction")?;
        Ok(ReadTransaction(Some(tx)))
    }

    pub async fn create_write_transaction(&self, vault: &VaultId) -> Result<WriteTransaction> {
        let vault_pool = self.get_vault_pool(vault).await?;
        let write_guard = Arc::clone(&vault_pool.write_lock).lock_owned().await;
        let tx = vault_pool
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .context("Cannot create write transaction")?;
        Ok(WriteTransaction {
            tx: ReadTransaction(Some(tx)),
            write_guard,
        })
    }
}
