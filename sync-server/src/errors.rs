use std::fmt;

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use tracing::{debug, error};

use crate::protocol::http::SerializedError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub enum ErrorKind {
    ClientError,
    UnprocessableEntity,
    PayloadTooLarge,
    UnsupportedMediaType,
    RequestTimeout,
    HistoryReset,
    TooManyRequests,
    ServerError,
    NotFound,
    MethodNotAllowed,
    Unauthenticated,
    PermissionDeniedError,
}

impl ErrorKind {
    pub fn error(self, cause: impl Into<anyhow::Error>) -> SyncServerError {
        SyncServerError {
            kind: self,
            cause: cause.into(),
        }
    }

    fn status(self) -> StatusCode {
        match self {
            Self::ClientError => StatusCode::BAD_REQUEST,
            Self::UnprocessableEntity => StatusCode::UNPROCESSABLE_ENTITY,
            Self::PayloadTooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            Self::UnsupportedMediaType => StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Self::HistoryReset => StatusCode::CONFLICT,
            Self::RequestTimeout => StatusCode::REQUEST_TIMEOUT,
            Self::TooManyRequests => StatusCode::TOO_MANY_REQUESTS,
            Self::ServerError => StatusCode::INTERNAL_SERVER_ERROR,
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::MethodNotAllowed => StatusCode::METHOD_NOT_ALLOWED,
            Self::Unauthenticated => StatusCode::UNAUTHORIZED,
            Self::PermissionDeniedError => StatusCode::FORBIDDEN,
        }
    }
}

#[derive(Debug)]
pub struct SyncServerError {
    pub kind: ErrorKind,
    cause: anyhow::Error,
}

// Infrastructure failures are server errors. Request validation and missing
// resources opt into their HTTP status explicitly at the point of validation.
impl From<anyhow::Error> for SyncServerError {
    fn from(error: anyhow::Error) -> Self {
        ErrorKind::ServerError.error(error)
    }
}

impl From<std::io::Error> for SyncServerError {
    fn from(error: std::io::Error) -> Self {
        ErrorKind::ServerError.error(error)
    }
}

impl From<sqlx::Error> for SyncServerError {
    fn from(error: sqlx::Error) -> Self {
        ErrorKind::ServerError.error(error)
    }
}

impl From<tokio::task::JoinError> for SyncServerError {
    fn from(error: tokio::task::JoinError) -> Self {
        ErrorKind::ServerError.error(error)
    }
}

impl SyncServerError {
    fn serialize(&self) -> SerializedError {
        if self.kind == ErrorKind::ServerError {
            return SerializedError {
                error_type: self.kind,
                message: "Internal server error".into(),
                causes: Vec::new(),
            };
        }

        SerializedError {
            error_type: self.kind,
            message: self.cause.to_string(),
            causes: self
                .cause
                .chain()
                .skip(1)
                .map(ToString::to_string)
                .collect(),
        }
    }
}

impl fmt::Display for SyncServerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.cause)
    }
}

impl IntoResponse for SyncServerError {
    fn into_response(self) -> Response {
        let status = self.kind.status();
        if status.is_server_error() {
            error!("{self:?}");
        } else {
            debug!("{self:?}");
        }

        let body = Json(self.serialize());
        (status, body).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::anyhow;

    #[test]
    fn serializes_variant_error_type_status_and_redacts_server_errors() {
        let root = std::io::Error::other("disk offline");
        let wrapped = anyhow::Error::new(root).context("read failed");
        let serialized = ErrorKind::ServerError.error(wrapped).serialize();

        assert_eq!(serialized.error_type, ErrorKind::ServerError);
        assert_eq!(serialized.message, "Internal server error");
        assert_eq!(serialized.causes, Vec::<String>::new());

        let client_root = std::io::Error::other("bad byte");
        let client_wrapped = anyhow::Error::new(client_root).context("invalid input");
        let client_serialized = ErrorKind::ClientError.error(client_wrapped).serialize();

        assert_eq!(client_serialized.error_type, ErrorKind::ClientError);
        assert_eq!(client_serialized.message, "invalid input");
        assert_eq!(client_serialized.causes, ["bad byte"]);

        for (error, expected_status, expected_type) in [
            (
                ErrorKind::ClientError.error(anyhow!("b")),
                StatusCode::BAD_REQUEST,
                "ClientError",
            ),
            (
                ErrorKind::UnprocessableEntity.error(anyhow!("u")),
                StatusCode::UNPROCESSABLE_ENTITY,
                "UnprocessableEntity",
            ),
            (
                ErrorKind::PayloadTooLarge.error(anyhow!("p")),
                StatusCode::PAYLOAD_TOO_LARGE,
                "PayloadTooLarge",
            ),
            (
                ErrorKind::UnsupportedMediaType.error(anyhow!("m")),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "UnsupportedMediaType",
            ),
            (
                ErrorKind::RequestTimeout.error(anyhow!("t")),
                StatusCode::REQUEST_TIMEOUT,
                "RequestTimeout",
            ),
            (
                ErrorKind::TooManyRequests.error(anyhow!("r")),
                StatusCode::TOO_MANY_REQUESTS,
                "TooManyRequests",
            ),
            (
                ErrorKind::ServerError.error(anyhow!("f")),
                StatusCode::INTERNAL_SERVER_ERROR,
                "ServerError",
            ),
            (
                ErrorKind::NotFound.error(anyhow!("g")),
                StatusCode::NOT_FOUND,
                "NotFound",
            ),
            (
                ErrorKind::MethodNotAllowed.error(anyhow!("h")),
                StatusCode::METHOD_NOT_ALLOWED,
                "MethodNotAllowed",
            ),
            (
                ErrorKind::Unauthenticated.error(anyhow!("i")),
                StatusCode::UNAUTHORIZED,
                "Unauthenticated",
            ),
            (
                ErrorKind::PermissionDeniedError.error(anyhow!("j")),
                StatusCode::FORBIDDEN,
                "PermissionDeniedError",
            ),
        ] {
            assert_eq!(
                serde_json::to_value(error.serialize()).unwrap()["errorType"],
                expected_type
            );
            assert_eq!(error.into_response().status(), expected_status);
        }
    }
}
