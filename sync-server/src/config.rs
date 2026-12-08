use std::{
    collections::{HashMap, HashSet},
    fmt, fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use anyhow::{Context as _, Result, ensure};
use axum::http::{HeaderMap, HeaderValue, Uri, header};
use jiff::fmt::serde::unsigned_duration::friendly::compact::required as config_duration;
use rand::distr::{Alphanumeric, SampleString as _};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error};
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

use crate::{
    consts::MAX_CONFIG_DURATION,
    vault::ids::{UserId, VaultId},
};

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(try_from = "ConfigFile")]
pub struct Config {
    pub database: DatabaseConfig,
    pub server: ServerConfig,
    pub users: Vec<User>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConfigFile {
    #[serde(default)]
    database: DatabaseConfigFile,
    #[serde(default)]
    server: ServerConfigFile,
    #[serde(deserialize_with = "validate_users")]
    users: Vec<User>,
}

#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
struct DatabaseConfigFile {
    databases_directory_path: PathBuf,
    max_connections_per_vault: u32,
    // Legacy location supported for older configuration files.
    #[serde(deserialize_with = "read_cursor_timeout")]
    cursor_timeout: Option<Duration>,
}

impl Default for DatabaseConfigFile {
    fn default() -> Self {
        let defaults = DatabaseConfig::default();
        Self {
            databases_directory_path: defaults.databases_directory_path,
            max_connections_per_vault: defaults.max_connections_per_vault,
            cursor_timeout: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
struct ServerConfigFile {
    host: String,
    port: u16,
    max_body_size_mb: usize,
    max_concurrent_uploads: usize,
    max_clients_per_vault: usize,
    #[serde(deserialize_with = "read_cursor_timeout")]
    cursor_timeout: Option<Duration>,
    #[serde(with = "config_duration")]
    response_timeout: Duration,
    #[serde(with = "config_duration")]
    websocket_send_timeout: Duration,
    #[serde(with = "config_duration")]
    websocket_handshake_timeout: Duration,
    #[serde(with = "config_duration")]
    websocket_ping_interval: Duration,
    cors_allowed_origins: CorsAllowedOrigins,
    mergeable_file_extensions: Vec<String>,
}

impl Default for ServerConfigFile {
    fn default() -> Self {
        let defaults = ServerConfig::default();
        Self {
            host: defaults.host,
            port: defaults.port,
            max_body_size_mb: defaults.max_body_size_mb,
            max_concurrent_uploads: defaults.max_concurrent_uploads,
            max_clients_per_vault: defaults.max_clients_per_vault,
            cursor_timeout: None,
            response_timeout: defaults.response_timeout,
            websocket_send_timeout: defaults.websocket_send_timeout,
            websocket_handshake_timeout: defaults.websocket_handshake_timeout,
            websocket_ping_interval: defaults.websocket_ping_interval,
            cors_allowed_origins: defaults.cors_allowed_origins,
            mergeable_file_extensions: defaults.mergeable_file_extensions,
        }
    }
}

fn read_cursor_timeout<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Duration>, D::Error> {
    config_duration::deserialize(deserializer).map(Some)
}

impl TryFrom<ConfigFile> for Config {
    type Error = anyhow::Error;

    fn try_from(file: ConfigFile) -> Result<Self> {
        let cursor_timeout = match (file.server.cursor_timeout, file.database.cursor_timeout) {
            (Some(_), Some(_)) => anyhow::bail!("Set cursor_timeout in only one section"),
            (Some(duration), None) | (None, Some(duration)) => duration,
            (None, None) => ServerConfig::default().cursor_timeout,
        };

        let database = DatabaseConfig {
            databases_directory_path: file.database.databases_directory_path,
            max_connections_per_vault: file.database.max_connections_per_vault,
        };
        let server = ServerConfig {
            host: file.server.host,
            port: file.server.port,
            max_body_size_mb: file.server.max_body_size_mb,
            max_concurrent_uploads: file.server.max_concurrent_uploads,
            max_clients_per_vault: file.server.max_clients_per_vault,
            cursor_timeout,
            response_timeout: file.server.response_timeout,
            websocket_send_timeout: file.server.websocket_send_timeout,
            websocket_handshake_timeout: file.server.websocket_handshake_timeout,
            websocket_ping_interval: file.server.websocket_ping_interval,
            cors_allowed_origins: file.server.cors_allowed_origins,
            mergeable_file_extensions: file.server.mergeable_file_extensions,
        };

        ensure!(
            database.max_connections_per_vault > 0,
            "database.max_connections_per_vault must be at least 1"
        );
        ensure!(
            server.max_body_size_mb > 0,
            "server.max_body_size_mb must be at least 1"
        );
        ensure!(
            server.max_clients_per_vault > 0,
            "server.max_clients_per_vault must be at least 1"
        );
        ensure!(
            (1..=tokio::sync::Semaphore::MAX_PERMITS).contains(&server.max_concurrent_uploads),
            "server.max_concurrent_uploads is out of range"
        );
        for (key, duration) in [
            ("server.cursor_timeout", server.cursor_timeout),
            ("server.response_timeout", server.response_timeout),
            (
                "server.websocket_send_timeout",
                server.websocket_send_timeout,
            ),
            (
                "server.websocket_handshake_timeout",
                server.websocket_handshake_timeout,
            ),
            (
                "server.websocket_ping_interval",
                server.websocket_ping_interval,
            ),
        ] {
            ensure!(!duration.is_zero(), "{key} must be positive");
            ensure!(
                duration <= MAX_CONFIG_DURATION && Instant::now().checked_add(duration).is_some(),
                "{key} is too large"
            );
        }

        Ok(Self {
            database,
            server,
            users: file.users,
        })
    }
}

impl Default for Config {
    fn default() -> Self {
        Self {
            database: DatabaseConfig::default(),
            server: ServerConfig::default(),
            users: vec![User::new(UserId::from("admin"), random_token(), None)],
        }
    }
}

#[derive(Debug, Serialize, Clone)]
pub struct DatabaseConfig {
    pub databases_directory_path: PathBuf,
    pub max_connections_per_vault: u32,
}

impl Default for DatabaseConfig {
    fn default() -> Self {
        Self {
            databases_directory_path: PathBuf::from("databases"),
            max_connections_per_vault: 12,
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

impl CorsAllowedOrigins {
    pub fn allows_websocket_origin(&self, headers: &HeaderMap, uri: &Uri) -> bool {
        let mut origins = headers.get_all(header::ORIGIN).iter();
        let Some(origin) = origins.next() else {
            return true; // Native clients need no browser origin.
        };
        if origins.next().is_some() {
            return false;
        }
        match self {
            Self::Any => return true,
            Self::List(allowed)
                if allowed
                    .iter()
                    .any(|entry| entry.as_bytes().eq_ignore_ascii_case(origin.as_bytes())) =>
            {
                return true;
            }
            Self::List(_) => {}
        }

        // Same-origin browsers may connect even when cross-origin access is disabled.
        let scheme = uri.scheme_str().unwrap_or("http");
        let Some(authority) = uri
            .authority()
            .map(axum::http::uri::Authority::as_str)
            .or_else(|| headers.get(header::HOST)?.to_str().ok())
        else {
            return false;
        };
        let default_port = if scheme.eq_ignore_ascii_case("https") {
            ":443"
        } else {
            ":80"
        };
        let authority = authority.strip_suffix(default_port).unwrap_or(authority);
        origin
            .as_bytes()
            .eq_ignore_ascii_case(format!("{scheme}://{authority}").as_bytes())
    }
}

#[derive(Debug, Serialize, Clone)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    pub max_body_size_mb: usize,
    pub max_concurrent_uploads: usize,
    pub max_clients_per_vault: usize,
    #[serde(with = "config_duration")]
    pub cursor_timeout: Duration,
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

fn default_host_from_env(value: Option<&str>) -> String {
    value
        .filter(|host| !host.trim().is_empty())
        .map_or_else(|| "127.0.0.1".to_owned(), str::to_owned)
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            host: default_host_from_env(std::env::var("VAULT_LINK_DEFAULT_HOST").ok().as_deref()),
            port: 3000,
            max_body_size_mb: 512,
            max_concurrent_uploads: 4,
            max_clients_per_vault: 256,
            cursor_timeout: Duration::from_mins(1),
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UserFile {
    name: UserId,
    token: String,
    #[serde(default)]
    allowed_vaults: Option<Vec<VaultId>>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(from = "UserFile")]
pub struct User {
    pub name: UserId,
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_vaults: Option<Vec<VaultId>>,
    #[serde(skip)]
    token_hash: [u8; 32],
}

impl From<UserFile> for User {
    fn from(file: UserFile) -> Self {
        Self::new(file.name, file.token, file.allowed_vaults)
    }
}

impl fmt::Debug for User {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("User")
            .field("name", &self.name)
            .field("token", &"[REDACTED]")
            .field("allowed_vaults", &self.allowed_vaults)
            .finish_non_exhaustive()
    }
}

impl User {
    fn new(name: UserId, token: String, allowed_vaults: Option<Vec<VaultId>>) -> Self {
        let token_hash = Sha256::digest(token.as_bytes()).into();
        Self {
            name,
            token,
            allowed_vaults,
            token_hash,
        }
    }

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
        match Self::load_optional(path)? {
            Some(config) => Ok((config, false)),
            None => Self::initialize_default(path),
        }
    }

    pub fn load_optional(path: &Path) -> Result<Option<Self>> {
        match fs::read_to_string(path) {
            Ok(contents) => Ok(Some(Self::parse(&contents)?)),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error).with_context(|| format!("Cannot read {}", path.display())),
        }
    }

    pub fn get_user(&self, token: &str) -> Option<&User> {
        let token = token.trim();
        if token.is_empty() {
            return None;
        }
        let candidate: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        let mut matched = None;
        for user in &self.users {
            if constant_time_eq(&candidate, &user.token_hash) {
                matched = Some(user);
            }
        }
        matched
    }

    fn parse(contents: &str) -> Result<Self> {
        yaml_serde::from_str(contents).context("Failed to parse configuration")
    }

    fn initialize_default(path: &Path) -> Result<(Self, bool)> {
        let directory = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let config = Self::default();

        // Publish complete credentials before another process can read them.
        let mut file = NamedTempFile::new_in(directory).with_context(|| {
            format!("Cannot create temporary config in {}", directory.display())
        })?;
        yaml_serde::to_writer(&mut file, &config)?;
        file.as_file().sync_all()?;

        if let Err(error) = file.persist_noclobber(path) {
            return match error.error.kind() {
                ErrorKind::AlreadyExists => Ok((Self::parse(&fs::read_to_string(path)?)?, false)),
                _ => Err(error.error).with_context(|| format!("Cannot create {}", path.display())),
            };
        }

        #[cfg(unix)]
        crate::utils::fs_sync::flush_directory(directory)?;
        Ok((config, true))
    }
}

fn validate_users<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<User>, D::Error> {
    let users = Vec::<User>::deserialize(deserializer)?;

    let mut names = HashSet::with_capacity(users.len());
    let mut tokens = HashMap::with_capacity(users.len());
    for user in &users {
        let name = user.name.as_ref();
        if name.trim().is_empty() || name.chars().any(char::is_control) {
            return Err(D::Error::custom(
                "User name must not be blank or contain control characters",
            ));
        }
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
    // Browsers serialize an origin as a lowercase scheme and host with non-default
    // port, or the literal "null".
    if origin == "null" {
        return Ok(HeaderValue::from_static("null"));
    }

    let uri: Uri = origin.parse()?;
    let scheme = uri
        .scheme_str()
        .context("Expected an origin with a scheme")?;
    let authority = uri.authority().context("Expected an origin with a host")?;
    ensure!(
        !authority.as_str().contains(['@', '*'])
            && !authority.host().is_empty()
            && (authority.as_str() == authority.host() || authority.port_u16().is_some())
            && origin.eq_ignore_ascii_case(&format!("{scheme}://{authority}")),
        "Expected a single origin in scheme://host[:port] form"
    );

    let scheme = scheme.to_ascii_lowercase();
    let host = authority.host().to_ascii_lowercase();
    let port = authority
        .port_u16()
        .filter(|&port| !matches!((scheme.as_str(), port), ("http", 80) | ("https", 443)));
    let normalized = match port {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    };
    Ok(normalized.parse()?)
}

fn constant_time_eq(left: &[u8; 32], right: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for (&a, &b) in left.iter().zip(right.iter()) {
        diff |= std::hint::black_box(a ^ b);
    }
    std::hint::black_box(diff) == 0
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
            assert_eq!(config.server.cursor_timeout, Duration::from_mins(1));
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
            "database: { max_connections_per_vault: 3 }\n\
             server: { cursor_timeout: 2m, response_timeout: 4m, websocket_send_timeout: 250ms,
                       websocket_handshake_timeout: 2s, websocket_ping_interval: 15s }\n\
             users: []",
        )
        .unwrap();
        assert_eq!(config.database.max_connections_per_vault, 3);
        assert_eq!(config.server.cursor_timeout, Duration::from_mins(2));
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
    fn legacy_cursor_timeout_loads_and_serializes_in_the_server_section() {
        let config = Config::parse("database: { cursor_timeout: 13s }\nusers: []").unwrap();
        assert_eq!(config.server.cursor_timeout, Duration::from_secs(13));
        let yaml = yaml_serde::to_value(&config).unwrap();
        assert!(yaml["database"].get("cursor_timeout").is_none());
        assert_eq!(yaml["server"]["cursor_timeout"].as_str(), Some("13s"));
        assert!(
            Config::parse(
                "database: { cursor_timeout: 1m }\nserver: { cursor_timeout: 5s }\nusers: []"
            )
            .is_err()
        );
    }

    #[test]
    fn rejects_unusable_connection_limits_and_intervals() {
        for settings in [
            "database: { max_connections_per_vault: 0 }",
            "database: { unknown: 1 }",
            "database: { cursor_timeout: null }",
            "server: { cursor_timeout: 0s }",
            "database: { cursor_timeout: 0s }",
            "database: { cursor_timeout: 18446744073709551615s }",
            "server: { max_body_size_mb: 0 }",
            "server: { max_clients_per_vault: 0 }",
            "server: { max_concurrent_uploads: 0 }",
            "server: { response_timeout: 0s }",
            "server: { response_timeout: 18446744073709551615s }",
            "server: { websocket_send_timeout: 0s }",
            "server: { websocket_send_timeout: 18446744073709551615s }",
            "server: { websocket_handshake_timeout: 0s }",
            "server: { websocket_handshake_timeout: 18446744073709551615s }",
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
    fn invalid_cors_origins_fail_deserialization_and_valid_origins_normalize() {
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

        let normalized: Config = serde_json::from_value(json!({
            "server": {
                "cors_allowed_origins": [
                    "HTTPS://Notes.Example.ORG:443",
                    "HTTP://Example.ORG:80",
                    "http://[::1]:8080",
                    "app://obsidian.md",
                    "null"
                ]
            },
            "users": []
        }))
        .unwrap();
        assert_eq!(
            normalized.server.cors_allowed_origins,
            CorsAllowedOrigins::List(vec![
                HeaderValue::from_static("https://notes.example.org"),
                HeaderValue::from_static("http://example.org"),
                HeaderValue::from_static("http://[::1]:8080"),
                HeaderValue::from_static("app://obsidian.md"),
                HeaderValue::from_static("null"),
            ])
        );
        let serialized = yaml_serde::to_string(&normalized).unwrap();
        let reparsed = Config::parse(&serialized).unwrap();
        assert_eq!(
            reparsed.server.cors_allowed_origins,
            normalized.server.cors_allowed_origins
        );
    }

    #[test]
    fn rejects_blank_or_control_user_names_and_redacts_tokens_in_debug() {
        for name in ["", "   ", "alice\nbob", "a\0b", "tab\there"] {
            assert!(
                serde_json::from_value::<Config>(json!({
                    "users": [{ "name": name, "token": "secret-token" }]
                }))
                .is_err(),
                "accepted user name {name:?}"
            );
        }

        let config: Config = serde_json::from_value(json!({
            "users": [
                { "name": "alice", "token": "super-secret-token-1" },
                { "name": "bob", "token": "super-secret-token-2" }
            ]
        }))
        .unwrap();
        let debug_output = format!("{config:?}");
        assert!(!debug_output.contains("super-secret-token-1"));
        assert!(!debug_output.contains("super-secret-token-2"));
        assert!(debug_output.contains("[REDACTED]"));

        assert_eq!(
            config.get_user("super-secret-token-1").unwrap().name,
            UserId::from("alice")
        );
        assert_eq!(
            config.get_user("  super-secret-token-2  ").unwrap().name,
            UserId::from("bob")
        );
        assert!(config.get_user("wrong-token").is_none());
        assert!(config.get_user("   ").is_none());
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

    #[test]
    fn empty_default_host_env_falls_back_to_loopback() {
        assert_eq!(default_host_from_env(None), "127.0.0.1");
        assert_eq!(default_host_from_env(Some("")), "127.0.0.1");
        assert_eq!(default_host_from_env(Some("   ")), "127.0.0.1");
        assert_eq!(default_host_from_env(Some("0.0.0.0")), "0.0.0.0");
    }

    #[test]
    fn websocket_origin_policy_matches_allowlist_and_same_origin() {
        let uri = Uri::from_static("/vaults/test/ws");
        let allowed = CorsAllowedOrigins::List(vec!["https://notes.example".parse().unwrap()]);
        let none = CorsAllowedOrigins::List(vec![]);
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "example:80".parse().unwrap());
        assert!(none.allows_websocket_origin(&headers, &uri));
        headers.insert(header::ORIGIN, "http://example".parse().unwrap());
        assert!(none.allows_websocket_origin(&headers, &uri));
        headers.insert(header::ORIGIN, "https://notes.example".parse().unwrap());
        assert!(allowed.allows_websocket_origin(&headers, &uri));
        assert!(!none.allows_websocket_origin(&headers, &uri));
        headers.insert(header::ORIGIN, "https://other.example".parse().unwrap());
        assert!(!allowed.allows_websocket_origin(&headers, &uri));
        headers.insert(header::ORIGIN, "HTTPS://NOTES.EXAMPLE".parse().unwrap());
        assert!(allowed.allows_websocket_origin(&headers, &uri));
        assert!(CorsAllowedOrigins::Any.allows_websocket_origin(&headers, &uri));
    }

    #[test]
    fn json_deserialization_enforces_same_limits_and_timeouts() {
        assert!(
            serde_json::from_value::<Config>(json!({
                "database": { "max_connections_per_vault": 0 },
                "users": []
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<Config>(json!({
                "server": { "cursor_timeout": "0s" },
                "users": []
            }))
            .is_err()
        );
    }
}
