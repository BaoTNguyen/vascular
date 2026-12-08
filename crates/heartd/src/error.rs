use thiserror::Error;

#[derive(Debug, Error)]
pub enum HeartdError {
    #[error("contract error: {0}")]
    Contract(#[from] vascular_contracts::ContractError),

    #[error("policy error: {0}")]
    Policy(#[from] vascular_policy::PolicyError),

    #[error("pulse error: {0}")]
    Pulse(#[from] vascular_pulse::PulseError),

    #[error("docker error: {0}")]
    Docker(String),

    #[error("git error: {0}")]
    Git(String),

    #[error("postgres error: {0}")]
    Postgres(#[from] tokio_postgres::Error),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

pub type Result<T> = std::result::Result<T, HeartdError>;
