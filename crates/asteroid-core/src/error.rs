#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("path is outside the vault: {0}")]
    OutsideVault(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("already exists: {0}")]
    AlreadyExists(String),
    #[error("invalid name: {0}")]
    InvalidName(String),
    #[error("not a vault folder: {0}")]
    NotAVault(String),
}

pub type Result<T> = std::result::Result<T, Error>;
