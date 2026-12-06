//! The one error type of the inspect layer. The API layer maps it to HTTP.

use std::fmt;

#[derive(Debug)]
pub enum Error {
    /// The dataset, version or file asked for does not exist.
    NotFound(String),
    /// The request itself is invalid (for example a bad version number).
    BadRequest(String),
    /// Reading the dataset directory failed.
    Io(std::io::Error),
    /// The lance crate returned an error.
    Lance(lance::Error),
}

pub type Result<T> = std::result::Result<T, Error>;

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::NotFound(what) => write!(f, "not found: {what}"),
            Error::BadRequest(why) => write!(f, "bad request: {why}"),
            Error::Io(e) => write!(f, "io error: {e}"),
            Error::Lance(e) => write!(f, "lance error: {e}"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Error::Io(e) => Some(e),
            Error::Lance(e) => Some(e),
            _ => None,
        }
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e)
    }
}

impl From<lance::Error> for Error {
    fn from(e: lance::Error) -> Self {
        Error::Lance(e)
    }
}
