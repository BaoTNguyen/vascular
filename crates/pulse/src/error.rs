use thiserror::Error;

#[derive(Debug, Error)]
pub enum PulseError {
    #[error("invalid schema name `{0}`: must match ^[a-z][a-z0-9_]{{0,62}}$")]
    InvalidSchemaName(String),

    #[error("invalid artifact hash `{0}`: must match ^sha256:[0-9a-f]{{64}}$")]
    InvalidArtifactHash(String),

    #[error("artifact integrity mismatch for `{expected}`: actual `{actual}`")]
    ArtifactCorrupt { expected: String, actual: String },

    #[error("artifact not found: `{0}`")]
    ArtifactNotFound(String),

    #[error("contract error: {0}")]
    Contract(#[from] vascular_contracts::ContractError),

    #[error("postgres error: {0}")]
    Postgres(#[from] tokio_postgres::Error),

    #[error("postgres unavailable (spool-only mode)")]
    Disconnected,

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

pub type Result<T> = std::result::Result<T, PulseError>;
