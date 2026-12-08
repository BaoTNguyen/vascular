use thiserror::Error;

#[derive(Debug, Error)]
pub enum CliError {
    #[error("usage: {0}")]
    Usage(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("config error: {0}")]
    Config(#[from] vascular_config::ConfigError),
    #[error("pulse error: {0}")]
    Pulse(#[from] vascular_pulse::PulseError),
    #[error("quality error: {0}")]
    Quality(#[from] vascular_quality::QualityError),
    #[error("workflow failed: {0}")]
    Workflow(String),
    #[error("check failed: {0}")]
    CheckFailed(String),
}

pub type Result<T> = std::result::Result<T, CliError>;
