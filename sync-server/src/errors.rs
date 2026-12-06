use std::fmt;

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Serialize;
use tracing::{debug, error};

use crate::consts::HISTORY_MISMATCH_HEADER;

#[derive(Debug)]
pub enum SyncServerError {
    ClientError(anyhow::Error),
    ServerError(anyhow::Error),
    ServerHistoryChanged(anyhow::Error),
    NotFound(anyhow::Error),
    MethodNotAllowed(anyhow::Error),
    Unauthenticated(anyhow::Error),
    PermissionDeniedError(anyhow::Error),
}

// Infrastructure failures are server errors. Request validation and missing
// resources opt into their HTTP status explicitly at the point of validation.
impl From<anyhow::Error> for SyncServerError {
    fn from(error: anyhow::Error) -> Self {
        Self::ServerError(error)
    }
}

impl From<sqlx::Error> for SyncServerError {
    fn from(error: sqlx::Error) -> Self {
        Self::ServerError(error.into())
    }
}

impl From<tokio::task::JoinError> for SyncServerError {
    fn from(error: tokio::task::JoinError) -> Self {
        Self::ServerError(error.into())
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SerializedError {
    pub error_type: &'static str,
    pub message: String,
    pub causes: Vec<String>,
}

impl SyncServerError {
    fn metadata(&self) -> (StatusCode, &'static str, &anyhow::Error) {
        match self {
            Self::ClientError(e) => (StatusCode::BAD_REQUEST, "ClientError", e),
            Self::ServerError(e) => (StatusCode::INTERNAL_SERVER_ERROR, "ServerError", e),
            Self::ServerHistoryChanged(e) => (StatusCode::CONFLICT, "ServerHistoryChanged", e),
            Self::NotFound(e) => (StatusCode::NOT_FOUND, "NotFound", e),
            Self::MethodNotAllowed(e) => (StatusCode::METHOD_NOT_ALLOWED, "MethodNotAllowed", e),
            Self::Unauthenticated(e) => (StatusCode::UNAUTHORIZED, "Unauthenticated", e),
            Self::PermissionDeniedError(e) => (StatusCode::FORBIDDEN, "PermissionDeniedError", e),
        }
    }

    pub fn serialize(&self) -> SerializedError {
        let (_, error_type, error) = self.metadata();
        SerializedError {
            error_type,
            message: error.to_string(),
            causes: error.chain().skip(1).map(ToString::to_string).collect(),
        }
    }
}

impl fmt::Display for SyncServerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.metadata().2)
    }
}

impl IntoResponse for SyncServerError {
    fn into_response(self) -> Response {
        let (status, _, _) = self.metadata();
        if status.is_server_error() {
            error!("{self:?}");
        } else {
            debug!("{self:?}");
        }

        let body = Json(self.serialize());
        if matches!(self, Self::ServerHistoryChanged(_)) {
            (status, [(HISTORY_MISMATCH_HEADER, "1")], body).into_response()
        } else {
            (status, body).into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::anyhow;

    #[test]
    fn serializes_variant_error_type_status_and_cause_chain() {
        let root = std::io::Error::other("disk offline");
        let wrapped = anyhow::Error::new(root).context("read failed");
        let serialized = SyncServerError::ServerError(wrapped).serialize();
        assert_eq!(serialized.error_type, "ServerError");
        assert_eq!(serialized.message, "read failed");
        assert_eq!(serialized.causes, ["disk offline"]);

        for (error, expected_status, expected_type) in [
            (
                SyncServerError::ClientError(anyhow!("b")),
                StatusCode::BAD_REQUEST,
                "ClientError",
            ),
            (
                SyncServerError::ServerHistoryChanged(anyhow!("e")),
                StatusCode::CONFLICT,
                "ServerHistoryChanged",
            ),
            (
                SyncServerError::ServerError(anyhow!("f")),
                StatusCode::INTERNAL_SERVER_ERROR,
                "ServerError",
            ),
            (
                SyncServerError::NotFound(anyhow!("g")),
                StatusCode::NOT_FOUND,
                "NotFound",
            ),
            (
                SyncServerError::MethodNotAllowed(anyhow!("h")),
                StatusCode::METHOD_NOT_ALLOWED,
                "MethodNotAllowed",
            ),
            (
                SyncServerError::Unauthenticated(anyhow!("i")),
                StatusCode::UNAUTHORIZED,
                "Unauthenticated",
            ),
            (
                SyncServerError::PermissionDeniedError(anyhow!("j")),
                StatusCode::FORBIDDEN,
                "PermissionDeniedError",
            ),
        ] {
            assert_eq!(error.serialize().error_type, expected_type);
            assert_eq!(error.into_response().status(), expected_status);
        }
    }
}
