use std::{
    collections::{HashMap, HashSet},
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use anyhow::{Context as _, Result, ensure};
use axum::http::{HeaderValue, Uri};
use jiff::fmt::serde::unsigned_duration::friendly::compact::required as config_duration;
use rand::distr::{Alphanumeric, SampleString as _};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error};
use tempfile::NamedTempFile;

use crate::ids::{UserId, VaultId};

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Config {
    #[serde(default)]
    pub database: DatabaseConfig,
    #[serde(default)]
    pub server: ServerConfig,
    #[serde(deserialize_with = "validate_users")]
    pub users: Vec<User>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            database: DatabaseConfig::default(),
            server: ServerConfig::default(),
            users: vec![User {
                name: UserId::from("admin"),
                token: random_token(),
                allowed_vaults: None,
            }],
        }
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(default, deny_unknown_fields)]
pub struct DatabaseConfig {
    pub databases_directory_path: PathBuf,
    pub max_connections_per_vault: u32,
    #[serde(with = "config_duration")]
    pub cursor_timeout: Duration,
}

impl Default for DatabaseConfig {
    fn default() -> Self {
        Self {
            databases_directory_path: PathBuf::from("databases"),
            max_connections_per_vault: 12,
            cursor_timeout: Duration::from_mins(1),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum CorsAllowedOrigins {
    #[default]
    Any,
    List(Vec<HeaderValue>),
}

impl Serialize for CorsAllowedOrigins {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Any => ["*"].serialize(serializer),
            Self::List(origins) => {
                let strings = origins
                    .iter()
                    .map(|origin| origin.to_str().map_err(serde::ser::Error::custom))
                    .collect::<Result<Vec<_>, _>>()?;
                strings.serialize(serializer)
            }
        }
    }
}

impl<'de> Deserialize<'de> for CorsAllowedOrigins {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let origins = Vec::<String>::deserialize(deserializer)?;
        if origins == ["*"] {
            return Ok(Self::Any);
        }

        origins
            .iter()
            .map(|origin| {
                parse_origin(origin)
                    .with_context(|| {
                        format!("Invalid server.cors_allowed_origins entry {origin:?}")
                    })
                    .map_err(D::Error::custom)
            })
            .collect::<Result<Vec<_>, _>>()
            .map(Self::List)
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(default, deny_unknown_fields)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    pub max_body_size_mb: usize,
    pub max_concurrent_uploads: usize,
    pub max_clients_per_vault: usize,
    #[serde(with = "config_duration")]
    pub response_timeout: Duration,
    #[serde(with = "config_duration")]
    pub websocket_send_timeout: Duration,
    #[serde(with = "config_duration")]
    pub websocket_handshake_timeout: Duration,
    #[serde(with = "config_duration")]
    pub websocket_ping_interval: Duration,
    pub cors_allowed_origins: CorsAllowedOrigins,
    pub mergeable_file_extensions: Vec<String>,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            host: std::env::var("VAULT_LINK_DEFAULT_HOST")
                .unwrap_or_else(|_| "127.0.0.1".to_owned()),
            port: 3000,
            max_body_size_mb: 512,
            max_concurrent_uploads: 4,
            max_clients_per_vault: 256,
            response_timeout: Duration::from_mins(30),
            websocket_send_timeout: Duration::from_secs(10),
            websocket_handshake_timeout: Duration::from_secs(5),
            websocket_ping_interval: Duration::from_secs(30),
            cors_allowed_origins: CorsAllowedOrigins::Any,
            mergeable_file_extensions: vec!["md".to_owned(), "txt".to_owned()],
        }
    }
}

impl ServerConfig {
    pub fn max_body_bytes(&self) -> usize {
        self.max_body_size_mb.saturating_mul(1024 * 1024)
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct User {
    pub name: UserId,
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_vaults: Option<Vec<VaultId>>,
}

impl User {
    pub fn can_access(&self, vault_id: &VaultId) -> bool {
        self.allowed_vaults
            .as_ref()
            .is_none_or(|allowed| allowed.contains(vault_id))
    }
}

impl Config {
    /// Load an existing configuration file or atomically initialize a default one.
    /// Returns `(config, created)`.
    pub fn load_or_create(path: &Path) -> Result<(Self, bool)> {
        match fs::read_to_string(path) {
            Ok(contents) => Ok((Self::parse(&contents)?, false)),
            Err(error) if error.kind() == ErrorKind::NotFound => Self::initialize_default(path),
            Err(error) => Err(error).with_context(|| format!("Cannot read {}", path.display())),
        }
    }

    pub fn get_user(&self, token: &str) -> Option<&User> {
        let token = token.trim();
        if token.is_empty() {
            return None;
        }
        self.users.iter().find(|user| user.token == token)
    }

    fn parse(contents: &str) -> Result<Self> {
        let config: Self =
            yaml_serde::from_str(contents).context("Failed to parse configuration")?;
        ensure!(
            config.database.max_connections_per_vault > 0,
            "database.max_connections_per_vault must be at least 1"
        );
        ensure!(
            !config.server.websocket_ping_interval.is_zero(),
            "server.websocket_ping_interval must be positive"
        );
        ensure!(
            (1..=tokio::sync::Semaphore::MAX_PERMITS)
                .contains(&config.server.max_concurrent_uploads),
            "server.max_concurrent_uploads is out of range"
        );
        for (key, duration) in [
            ("database.cursor_timeout", config.database.cursor_timeout),
            (
                "server.websocket_ping_interval",
                config.server.websocket_ping_interval,
            ),
        ] {
            ensure!(
                Instant::now().checked_add(duration).is_some(),
                "{key} is too large"
            );
        }
        Ok(config)
    }

    fn initialize_default(path: &Path) -> Result<(Self, bool)> {
        let directory = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let config = Self::default();

        // Publish complete credentials before another process can read them.
        let mut file = NamedTempFile::new_in(directory)?;
        yaml_serde::to_writer(&mut file, &config)?;
        file.as_file().sync_all()?;

        if let Err(error) = file.persist_noclobber(path) {
            return match error.error.kind() {
                ErrorKind::AlreadyExists => Ok((Self::parse(&fs::read_to_string(path)?)?, false)),
                _ => Err(error.error).with_context(|| format!("Cannot create {}", path.display())),
            };
        }

        #[cfg(unix)]
        fs::File::open(directory)?.sync_all()?;
        Ok((config, true))
    }
}

fn validate_users<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<User>, D::Error> {
    let users = Vec::<User>::deserialize(deserializer)?;

    let mut names = HashSet::with_capacity(users.len());
    let mut tokens = HashMap::with_capacity(users.len());
    for user in &users {
        if user.token.trim().is_empty() {
            return Err(D::Error::custom(format!(
                "Token for user `{}` must not be blank",
                user.name
            )));
        }
        if user.token != user.token.trim() {
            return Err(D::Error::custom(format!(
                "Token for user `{}` has surrounding whitespace",
                user.name
            )));
        }
        if let Some(existing_name) = tokens.insert(user.token.as_str(), &user.name) {
            return Err(D::Error::custom(format!(
                "Duplicate user token found for users `{existing_name}` and `{}`. User tokens must be unique.",
                user.name
            )));
        }

        if !names.insert(&user.name) {
            return Err(D::Error::custom(format!(
                "Duplicate user name found: `{}`. User names must be unique.",
                user.name
            )));
        }
    }

    Ok(users)
}

fn parse_origin(origin: &str) -> Result<HeaderValue> {
    // Browsers serialize an origin as a scheme and authority, or the literal "null".
    if origin != "null" {
        let uri: Uri = origin.parse()?;
        let scheme = uri
            .scheme_str()
            .context("Expected an origin with a scheme")?;
        let authority = uri.authority().context("Expected an origin with a host")?;
        ensure!(
            !authority.as_str().contains(['@', '*'])
                && !authority.host().is_empty()
                && (authority.as_str() == authority.host() || authority.port_u16().is_some())
                && origin == format!("{scheme}://{authority}"),
            "Expected a single origin in scheme://host[:port] form"
        );
    }
    Ok(origin.parse()?)
}

fn random_token() -> String {
    Alphanumeric.sample_string(&mut rand::rng(), 64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn existing_credentials_are_explicit_and_yaml_is_preserved() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.yml");
        for text in ["{}", "users: {}", "# keep this comment\nusers: []\n"] {
            fs::write(&path, text).unwrap();
            let result = Config::load_or_create(&path);
            if text.contains("users: []") {
                let (config, created) = result.unwrap();
                assert!(!created);
                assert!(config.users.is_empty());
            } else {
                assert!(result.is_err());
            }
            assert_eq!(fs::read_to_string(&path).unwrap(), text);
        }
    }

    #[test]
    fn concurrent_first_runs_use_the_persisted_private_credentials() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.yml");
        let (left, right) = std::thread::scope(|scope| {
            let first = scope.spawn(|| Config::load_or_create(&path));
            let second = scope.spawn(|| Config::load_or_create(&path));
            (first.join().unwrap(), second.join().unwrap())
        });
        let (stored, created) = Config::load_or_create(&path).unwrap();
        assert!(!created);
        for (config, _) in [left.unwrap(), right.unwrap()] {
            assert_eq!(config.users[0].token, stored.users[0].token);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(path).unwrap().permissions().mode() & 0o077, 0);
        }
    }

    #[test]
    fn fresh_and_omitted_server_configs_use_defaults_and_reject_unknown_fields() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.yml");
        let (fresh, created) = Config::load_or_create(&path).unwrap();
        assert!(created);
        let (reread, created) = Config::load_or_create(&path).unwrap();
        assert!(!created);
        let omitted = Config::parse("users: []").unwrap();
        let explicit = Config::parse("database: {}\nserver: {}\nusers: []").unwrap();
        let defaults = ServerConfig::default();
        for config in [fresh, reread, omitted, explicit] {
            assert_eq!(config.database.max_connections_per_vault, 12);
            assert_eq!(config.database.cursor_timeout, Duration::from_mins(1));
            assert_eq!(config.server.response_timeout, Duration::from_mins(30));
            assert_eq!(
                config.server.websocket_send_timeout,
                Duration::from_secs(10)
            );
            assert_eq!(
                config.server.websocket_handshake_timeout,
                Duration::from_secs(5)
            );
            assert_eq!(
                config.server.websocket_ping_interval,
                Duration::from_secs(30)
            );
            assert_eq!(config.server.host, defaults.host);
            assert_eq!(config.server.port, defaults.port);
            assert_eq!(config.server.max_body_size_mb, defaults.max_body_size_mb);
            assert_eq!(
                config.server.max_clients_per_vault,
                defaults.max_clients_per_vault
            );
            assert_eq!(
                config.server.cors_allowed_origins,
                defaults.cors_allowed_origins
            );
            assert_eq!(
                config.server.mergeable_file_extensions,
                defaults.mergeable_file_extensions
            );
        }
        assert!(Config::parse("users: []\nunknown_key: true").is_err());
        assert!(Config::parse("server: { unknown: 1 }\nusers: []").is_err());
    }

    #[test]
    fn connection_settings_accept_custom_limits_and_durations() {
        let config = Config::parse(
            "database: { max_connections_per_vault: 3, cursor_timeout: 2m }\n\
             server: { response_timeout: 4m, websocket_send_timeout: 250ms,
                       websocket_handshake_timeout: 2s, websocket_ping_interval: 15s }\n\
             users: []",
        )
        .unwrap();
        assert_eq!(config.database.max_connections_per_vault, 3);
        assert_eq!(config.database.cursor_timeout, Duration::from_mins(2));
        assert_eq!(config.server.response_timeout, Duration::from_mins(4));
        assert_eq!(
            config.server.websocket_send_timeout,
            Duration::from_millis(250)
        );
        assert_eq!(
            config.server.websocket_handshake_timeout,
            Duration::from_secs(2)
        );
        assert_eq!(
            config.server.websocket_ping_interval,
            Duration::from_secs(15)
        );
    }

    #[test]
    fn rejects_unusable_connection_limits_and_intervals() {
        for settings in [
            "database: { max_connections_per_vault: 0 }",
            "server: { max_concurrent_uploads: 0 }",
            "server: { websocket_ping_interval: 0s }",
            "server: { websocket_ping_interval: 18446744073709551615s }",
            "server: { websocket_send_timeout: tomorrow }",
        ] {
            assert!(
                Config::parse(&format!("{settings}\nusers: []")).is_err(),
                "accepted {settings}"
            );
        }
    }

    #[test]
    fn invalid_cors_origins_fail_deserialization() {
        for origins in [
            vec!["*", "https://example.org"],
            vec!["https://example.org/path"],
            vec!["example.org"],
            vec!["https://example.org:invalid"],
            vec!["https://*.example.org"],
        ] {
            assert!(
                serde_json::from_value::<Config>(json!({
                    "server": { "cors_allowed_origins": origins },
                    "users": []
                }))
                .is_err(),
                "accepted {origins:?}"
            );
        }

        let roundtrip: Config = serde_json::from_value(json!({
            "server": { "cors_allowed_origins": ["app://obsidian.md", "null"] },
            "users": []
        }))
        .unwrap();
        let serialized = yaml_serde::to_string(&roundtrip).unwrap();
        let reparsed = Config::parse(&serialized).unwrap();
        assert_eq!(
            reparsed.server.cors_allowed_origins,
            roundtrip.server.cors_allowed_origins
        );
    }

    #[test]
    fn allowlists_normalize_case_and_whitespace_but_preserve_unicode_identity() {
        let user: User = serde_json::from_value(json!({
            "name": "alice",
            "token": "t",
            "allowed_vaults": [" MyVault ", "CAFÉ", "CAFE\u{301}"]
        }))
        .unwrap();
        let names: Vec<&str> = user
            .allowed_vaults
            .as_ref()
            .unwrap()
            .iter()
            .map(VaultId::as_str)
            .collect();
        assert_eq!(names, ["myvault", "café", "cafe\u{301}"]);

        for bad in ["", " ", ".", "..", "../escaped", "a/b", "a\\b", "a\0b"] {
            assert!(
                serde_json::from_value::<User>(json!({
                    "name": "alice",
                    "token": "t",
                    "allowed_vaults": [bad]
                }))
                .is_err()
            );
        }
    }

    #[test]
    fn rejects_blank_user_tokens() {
        for token in ["", "  ", "\t", "\u{2003}"] {
            let error = serde_json::from_value::<Config>(json!({
                "users": [{ "name": "alice", "token": token }]
            }))
            .unwrap_err();
            assert!(error.to_string().contains("must not be blank"));
        }
    }

    #[test]
    fn rejects_padded_credentials_before_lookup() {
        for token in [" key", "key ", "\u{2003}key"] {
            let config = json!({"users": [{"name": "one", "token": "key"}, {"name": "two", "token": token}]});
            assert!(
                serde_json::from_value::<Config>(config)
                    .unwrap_err()
                    .to_string()
                    .contains("surrounding whitespace")
            );
        }
    }

    #[test]
    fn validates_unique_user_names_and_tokens() {
        let ok = serde_json::from_value::<Config>(json!({
            "users": [
                { "name": "alice", "token": "token1" },
                { "name": "bob", "token": "token2" }
            ]
        }));
        assert!(ok.is_ok());

        let dup_name = serde_json::from_value::<Config>(json!({
            "users": [
                { "name": "alice", "token": "token1" },
                { "name": "alice", "token": "token2" }
            ]
        }))
        .unwrap_err()
        .to_string();
        assert!(dup_name.contains("Duplicate user name found"));

        let dup_token = serde_json::from_value::<Config>(json!({
            "users": [
                { "name": "alice", "token": "token1" },
                { "name": "bob", "token": "token1" }
            ]
        }))
        .unwrap_err()
        .to_string();
        assert!(dup_token.contains("Duplicate user token found"));
        assert!(!dup_token.contains("token1"));
    }
}
