use thiserror::Error;

#[derive(Debug, Error)]
pub enum QualityError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("tree-sitter language error: {0}")]
    Language(String),
    #[error("parse error for {0}")]
    Parse(String),
    #[error("git diff error: {0}")]
    Git(String),
}

pub type Result<T> = std::result::Result<T, QualityError>;
