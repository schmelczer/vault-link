use std::{
    collections::HashMap,
    fs::{File, TryLockError},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use anyhow::{Context as _, Result};
use sha2::{Digest, Sha256};
use sqlx::{
    Pool, Sqlite, SqliteConnection, sqlite::SqliteConnectOptions, sqlite::SqlitePoolOptions,
};
use tokio::sync::{OnceCell, OwnedMutexGuard};

mod mutations;
mod queries;

#[cfg(test)]
mod tests;

use crate::{
    config::DatabaseConfig,
    consts::{BUSY_TIMEOUT, IDLE_CONNECTION_TIMEOUT},
    vault::ids::{VaultId, VaultUpdateId},
};

const VAULT_DATABASE_DIRECTORY: &str = "vaults";

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("src/storage/migrations");

fn trash_cutoff(retention_days: u16) -> i64 {
    if retention_days == 0 {
        return i64::MAX;
    }

    time::OffsetDateTime::now_utc().unix_timestamp() - i64::from(retention_days) * 86_400
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultHead {
    pub event_id: VaultUpdateId,
    pub state_tag: String,
}

pub const EMPTY_STATE_TAG: &str = "0:empty";

impl VaultHead {
    fn new(event_id: VaultUpdateId, token: &str) -> Self {
        Self {
            event_id,
            state_tag: format!("{event_id}:{token}"),
        }
    }

    fn empty() -> Self {
        Self {
            event_id: 0,
            state_tag: EMPTY_STATE_TAG.to_owned(),
        }
    }
}

#[derive(Debug, Default)]
struct VaultPool {
    pool: OnceCell<Pool<Sqlite>>,
    write_lock: Arc<tokio::sync::Mutex<()>>,
}

impl VaultPool {
    fn connections(&self) -> &Pool<Sqlite> {
        self.pool
            .get()
            .expect("vault pool was initialized before use")
    }
}

type VaultPools = Mutex<HashMap<VaultId, Arc<VaultPool>>>;

#[derive(Clone, Debug)]
pub struct Database {
    config: DatabaseConfig,
    pools: Arc<VaultPools>,
    directory_lock: Arc<File>,
}

/// Read-only snapshot transaction for one vault. When a vault has no database
/// file yet, the inner transaction is `None` and every query reports an empty
/// vault without opening or creating a SQLite database.
#[derive(Debug)]
pub struct ReadTransaction(Option<sqlx::Transaction<'static, Sqlite>>);

/// Shared query interface for an existing connection or an empty vault snapshot.
#[derive(Debug)]
pub struct VaultRead<'a>(Option<&'a mut SqliteConnection>);

impl ReadTransaction {
    pub fn queries(&mut self) -> VaultRead<'_> {
        VaultRead(self.0.as_deref_mut())
    }
}

/// Writers queue before acquiring a SQLite connection so WAL readers can still proceed.
#[derive(Debug)]
pub struct WriteTransaction {
    tx: sqlx::Transaction<'static, Sqlite>,
    _write_guard: OwnedMutexGuard<()>,
    // A detached commit may outlive the request and the router.
    _directory_lock: Arc<File>,
}

impl WriteTransaction {
    pub fn queries(&mut self) -> VaultRead<'_> {
        VaultRead(Some(&mut self.tx))
    }

    #[cfg(test)]
    pub(crate) fn connection(&mut self) -> &mut SqliteConnection {
        &mut self.tx
    }

    pub async fn commit(self) -> Result<(), sqlx::Error> {
        self.tx.commit().await
    }

    pub async fn rollback(self) -> Result<(), sqlx::Error> {
        self.tx.rollback().await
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

        let directory_lock = tokio::task::spawn_blocking(move || {
            let lock = lock_directory(&vault_directory)?;
            #[cfg(unix)]
            crate::utils::fs_sync::flush_storage_ancestors(&vault_directory)?;

            Ok::<_, anyhow::Error>(Arc::new(lock))
        })
        .await??;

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
            directory_lock,
        })
    }

    fn lock_pools(pools: &VaultPools) -> MutexGuard<'_, HashMap<VaultId, Arc<VaultPool>>> {
        pools.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn evict_drained_pools(pools: &VaultPools) {
        Self::lock_pools(pools).retain(|_, slot| {
            Arc::strong_count(slot) > 1 || slot.pool.get().is_some_and(|pool| pool.size() > 0)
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

    pub fn staging_directory(&self) -> &Path {
        &self.config.databases_directory_path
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
            .pragma("cache_size", "-1024")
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
        // Check history and apply all pending migrations atomically.
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        MIGRATOR.run_direct(None, &mut *tx, false).await?;
        tx.commit().await?;

        Ok(())
    }

    async fn existing_vault_pool(&self, vault: &VaultId) -> Result<Option<Arc<VaultPool>>> {
        let cached = Self::lock_pools(&self.pools)
            .get(vault)
            .filter(|slot| slot.pool.initialized())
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
        let slot = Self::lock_pools(&self.pools)
            .entry(vault.clone())
            .or_default()
            .clone();

        if let Err(error) = slot
            .pool
            .get_or_try_init(|| async {
                self.open_database(&Self::get_database_path(&self.config, vault))
                    .await
            })
            .await
        {
            let mut pools = Self::lock_pools(&self.pools);

            if Arc::strong_count(&slot) == 2 && !slot.pool.initialized() {
                pools.remove(vault);
            }

            return Err(error);
        }

        Ok(slot)
    }

    /// Read a snapshot of the vault. A vault without a database reads as empty
    /// without creating a file or opening a SQLite connection.
    pub async fn create_readonly_transaction(&self, vault: &VaultId) -> Result<ReadTransaction> {
        let Some(vault_pool) = self.existing_vault_pool(vault).await? else {
            return Ok(ReadTransaction(None));
        };

        let tx = vault_pool
            .connections()
            .begin()
            .await
            .context("Cannot create transaction")?;

        Ok(ReadTransaction(Some(tx)))
    }

    /// Only take the fast path if the vault already exists and no writer is waiting.
    pub async fn try_write_existing(&self, vault: &VaultId) -> Result<Option<WriteTransaction>> {
        let Some(pool) = self.existing_vault_pool(vault).await? else {
            return Ok(None);
        };

        let Ok(guard) = Arc::clone(&pool.write_lock).try_lock_owned() else {
            return Ok(None);
        };

        Ok(Some(self.begin_write(&pool, guard).await?))
    }

    pub async fn create_write_transaction(&self, vault: &VaultId) -> Result<WriteTransaction> {
        let pool = self.get_vault_pool(vault).await?;
        let guard = Arc::clone(&pool.write_lock).lock_owned().await;

        self.begin_write(&pool, guard).await
    }

    async fn begin_write(
        &self,
        vault_pool: &VaultPool,
        write_guard: OwnedMutexGuard<()>,
    ) -> Result<WriteTransaction> {
        let tx = vault_pool
            .connections()
            .begin_with("BEGIN IMMEDIATE")
            .await
            .context("Cannot create write transaction")?;

        Ok(WriteTransaction {
            tx,
            _write_guard: write_guard,
            _directory_lock: Arc::clone(&self.directory_lock),
        })
    }
}

// Notifications and presence live in one process. Keep the same lock file across
// restarts so concurrent openers always contend for the same OS lock.
fn lock_directory(directory: &Path) -> Result<File> {
    let path = directory.join(".server.lock");
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .with_context(|| format!("Cannot open {}", path.display()))?;

    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(TryLockError::WouldBlock) => anyhow::bail!(
            "Another sync server is already using {}",
            directory.display()
        ),
        Err(TryLockError::Error(error)) => {
            Err(error).with_context(|| format!("Cannot lock {}", path.display()))
        }
    }
}
