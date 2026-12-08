use std::fmt;

use anyhow::{Result, ensure};
use serde::{Deserialize, Deserializer, Serialize, de::Error};
use uuid::Uuid;

pub type VaultUpdateId = i64;
pub type DocumentId = uuid::Uuid;
pub type DeviceId = String;

/// A validated, normalized vault identifier (trimmed and lowercased; distinct
/// Unicode normalizations remain separate identities).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct VaultId(String);

impl VaultId {
    pub fn parse(raw: &str) -> Result<Self> {
        let normalized = raw.trim().to_lowercase();
        ensure!(
            !normalized.is_empty()
                && normalized != "."
                && normalized != ".."
                && !raw
                    .chars()
                    .any(|c| c.is_control() || matches!(c, '/' | '\\')),
            "Vault names must be nonempty names without path separators, traversal components, or control characters"
        );
        Ok(Self(normalized))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for VaultId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for VaultId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::parse(&raw).map_err(D::Error::custom)
    }
}

/// The user's name exactly as configured.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, sqlx::Type)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(transparent)]
#[sqlx(transparent)]
pub struct UserId(String);

impl AsRef<str> for UserId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl From<&str> for UserId {
    fn from(name: &str) -> Self {
        Self(name.to_owned())
    }
}

impl fmt::Display for UserId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// A lowercase hyphenated UUID as it appears in request paths and JSON map keys.
#[derive(Debug, Deserialize)]
#[serde(transparent)]
pub struct CanonicalUuid(#[serde(deserialize_with = "deserialize_uuid")] pub Uuid);

impl From<CanonicalUuid> for Uuid {
    fn from(CanonicalUuid(id): CanonicalUuid) -> Self {
        id
    }
}

pub fn deserialize_uuid<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Uuid, D::Error> {
    let value = String::deserialize(deserializer)?;
    let expected = "Expected a lowercase hyphenated UUID";
    let id = Uuid::try_parse(&value).map_err(|_| D::Error::custom(expected))?;
    if id.hyphenated().encode_lower(&mut Uuid::encode_buffer()) != value.as_str() {
        return Err(D::Error::custom(expected));
    }
    Ok(id)
}
