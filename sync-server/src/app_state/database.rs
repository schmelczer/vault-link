use core::time::Duration;
use std::{
    collections::HashMap,
    ops::{Deref, DerefMut},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
};

use anyhow::{Context as _, Result};
use sha2::{Digest, Sha256};
use sqlx::{Pool, Sqlite, sqlite::SqliteConnectOptions, sqlite::SqlitePoolOptions};
use tokio::sync::{OnceCell, OwnedMutexGuard};

pub mod models;

mod mutations;
mod queries;

pub use queries::PathMutationError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AllocatedEvent {
    pub event_id: VaultUpdateId,
    pub state_tag: String,
}

pub const EMPTY_STATE_TAG: &str = "0:empty";

pub fn format_state_tag(event_id: VaultUpdateId, token: &str) -> String {
    format!("{event_id}:{token}")
}

#[cfg(test)]
mod tests;

use crate::{
    config::DatabaseConfig,
    consts::{BUSY_TIMEOUT, IDLE_CONNECTION_TIMEOUT},
    vault::ids::{VaultId, VaultUpdateId},
};

const VAULT_DATABASE_DIRECTORY: &str = "vaults";
static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("src/app_state/database/migrations");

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
    empty_vault: Pool<Sqlite>,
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

    pub async fn rollback(self) -> Result<(), sqlx::Error> {
        let Self { tx, write_guard } = self;
        let result = tx.rollback().await;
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

        tokio::fs::create_dir_all(&vault_directory)
            .await
            .with_context(|| {
                format!(
                    "Cannot create vault directory {}",
                    vault_directory.display()
                )
            })?;
        #[cfg(unix)]
        Self::flush_storage_ancestors(&vault_directory).await?;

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

        let empty_vault = SqlitePoolOptions::new()
            .max_connections(config.max_connections_per_vault)
            .idle_timeout(Some(IDLE_CONNECTION_TIMEOUT))
            .after_connect(|conn, _| {
                Box::pin(async move {
                    MIGRATOR.run_direct(None, conn, false).await?;
                    sqlx::query("PRAGMA query_only = ON").execute(conn).await?;
                    Ok(())
                })
            })
            .connect_lazy_with(SqliteConnectOptions::new().in_memory(true));

        Ok(Self {
            config: config.clone(),
            pools,
            empty_vault,
        })
    }

    fn evict_drained_pools(pools: &VaultPools) {
        pools
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .retain(|_, slot| {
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
        MIGRATOR.run_direct(None, &mut *tx, false).await?;
        tx.commit().await?;
        Ok(())
    }

    /// A previous startup may have created the entire tree and stopped before
    /// flushing any of its names. Repeat the child-to-parent flush on every start,
    /// stopping once we leave the filesystem or hit an unopenable/read-only parent.
    #[cfg(unix)]
    async fn flush_storage_ancestors(target: &Path) -> Result<()> {
        use std::{io::ErrorKind, os::unix::fs::MetadataExt as _};

        let canonical = tokio::fs::canonicalize(target)
            .await
            .with_context(|| format!("Cannot resolve directory {}", target.display()))?;
        let device = tokio::fs::metadata(&canonical).await?.dev();

        for (depth, ancestor) in canonical.ancestors().enumerate() {
            if depth > 0 {
                let metadata = match tokio::fs::metadata(ancestor).await {
                    Ok(metadata) => metadata,
                    Err(error) if error.kind() == ErrorKind::PermissionDenied => break,
                    Err(error) => {
                        return Err(error).with_context(|| {
                            format!("Cannot stat directory {}", ancestor.display())
                        });
                    }
                };
                if metadata.dev() != device {
                    break;
                }
            }

            match Self::try_flush_directory(ancestor).await {
                Ok(()) => {}
                Err(error)
                    if depth > 0
                        && matches!(
                            error.kind(),
                            ErrorKind::PermissionDenied
                                | ErrorKind::ReadOnlyFilesystem
                                | ErrorKind::InvalidInput
                                | ErrorKind::Unsupported
                        ) =>
                {
                    break;
                }
                Err(error)
                    if depth == 0
                        && matches!(
                            error.kind(),
                            ErrorKind::InvalidInput | ErrorKind::Unsupported
                        ) =>
                {
                    break;
                }
                Err(error) => {
                    return Err(error)
                        .with_context(|| format!("Cannot flush directory {}", ancestor.display()));
                }
            }
        }
        Ok(())
    }

    #[cfg(unix)]
    async fn try_flush_directory(directory: &Path) -> std::io::Result<()> {
        tokio::fs::File::open(directory).await?.sync_all().await
    }

    #[cfg(unix)]
    async fn flush_directory(directory: &Path) -> Result<()> {
        match Self::try_flush_directory(directory).await {
            Ok(()) => Ok(()),
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::InvalidInput | std::io::ErrorKind::Unsupported
                ) =>
            {
                Ok(())
            }
            Err(error) => Err(error)
                .with_context(|| format!("Cannot flush directory {}", directory.display())),
        }
    }

    async fn existing_vault_pool(&self, vault: &VaultId) -> Result<Option<Arc<VaultPool>>> {
        let cached = {
            let pools = self.pools.lock().unwrap_or_else(PoisonError::into_inner);
            pools.get(vault).and_then(|slot| slot.get()).cloned()
        };

        if cached.is_some() {
            return Ok(cached);
        }

        if !tokio::fs::try_exists(Self::get_database_path(&self.config, vault)).await? {
            return Ok(None);
        }

        Ok(Some(self.get_vault_pool(vault).await?))
    }

    async fn get_vault_pool(&self, vault: &VaultId) -> Result<Arc<VaultPool>> {
        let cell = {
            let mut pools = self.pools.lock().unwrap_or_else(PoisonError::into_inner);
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
                let mut pools = self.pools.lock().unwrap_or_else(PoisonError::into_inner);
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
    /// without creating a file or a per-vault pool.
    pub async fn create_readonly_transaction(
        &self,
        vault: &VaultId,
    ) -> Result<Transaction<'static>> {
        let vault_pool = self.existing_vault_pool(vault).await?;
        vault_pool
            .as_ref()
            .map_or(&self.empty_vault, |vault| &vault.pool)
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
