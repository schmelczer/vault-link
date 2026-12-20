use std::fmt;

use sha2::{Digest, Sha256};
use tracing::{debug, info};

use crate::{
    config::UserConfig,
    vault::ids::{UserId, VaultId},
};

#[derive(Debug)]
pub enum AccessError {
    InvalidToken,
    PermissionDenied(VaultId),
}

impl fmt::Display for AccessError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidToken => f.write_str("Invalid token"),
            Self::PermissionDenied(vault) => write!(f, "Permission denied for vault `{vault}`"),
        }
    }
}

impl std::error::Error for AccessError {}

#[derive(Debug)]
pub struct Principal {
    name: UserId,
    allowed_vaults: Option<Vec<VaultId>>,
}

impl Principal {
    pub fn authorize(&self, vault: &VaultId) -> Result<&UserId, AccessError> {
        if self
            .allowed_vaults
            .as_ref()
            .is_none_or(|allowed| allowed.contains(vault))
        {
            debug!(
                "User `{}` is authenticated and authorised to access vault `{vault}`",
                self.name
            );

            Ok(&self.name)
        } else {
            info!(
                "User `{}` is authenticated but is not authorised to access vault `{vault}`",
                self.name
            );

            Err(AccessError::PermissionDenied(vault.clone()))
        }
    }
}

pub struct AccessControl {
    users: Vec<([u8; 32], Principal)>,
}

impl fmt::Debug for AccessControl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AccessControl")
            .field("user_count", &self.users.len())
            .finish()
    }
}

impl AccessControl {
    pub fn new(users: Vec<UserConfig>) -> Self {
        let users = users
            .into_iter()
            .map(|user| {
                (
                    Sha256::digest(user.token.as_bytes()).into(),
                    Principal {
                        name: user.name,
                        allowed_vaults: user.allowed_vaults,
                    },
                )
            })
            .collect();

        Self { users }
    }

    pub fn authenticate(&self, token: &str) -> Result<&Principal, AccessError> {
        let token = token.trim();
        if token.is_empty() {
            return Err(AccessError::InvalidToken);
        }

        let candidate: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        let mut matched = None;

        for (hash, principal) in &self.users {
            if constant_time_eq(&candidate, hash) {
                matched = Some(principal);
            }
        }

        matched.ok_or(AccessError::InvalidToken)
    }

    pub fn check(&self, token: &str, vault: &VaultId) -> Result<&UserId, AccessError> {
        self.authenticate(token)?.authorize(vault)
    }
}

fn constant_time_eq(left: &[u8; 32], right: &[u8; 32]) -> bool {
    let mut diff = 0u8;

    for (&a, &b) in left.iter().zip(right.iter()) {
        diff |= std::hint::black_box(a ^ b);
    }

    std::hint::black_box(diff) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_invalid_tokens_from_denied_vaults() {
        let allowed = VaultId::parse("notes").unwrap();
        let other = VaultId::parse("other").unwrap();
        let access = AccessControl::new(vec![UserConfig {
            name: UserId::from("alice"),
            token: "secret".to_owned(),
            allowed_vaults: Some(vec![allowed.clone()]),
        }]);

        assert_eq!(
            access.check("  secret  ", &allowed).unwrap().as_ref(),
            "alice"
        );

        for invalid in ["wrong", "   "] {
            assert!(matches!(
                access.check(invalid, &allowed),
                Err(AccessError::InvalidToken)
            ));
        }

        assert!(
            matches!(access.check("secret", &other), Err(AccessError::PermissionDenied(vault)) if vault == other)
        );
    }
}
