//! yarimochi-core: the read-only "inspect" layer.
//!
//! Everything that touches a Lance dataset lives in this crate and returns plain
//! data structures that serialize to JSON. It knows nothing about HTTP or the CLI.
//!
//! - [`storage`]: directory scan, no lance calls.
//! - [`dataset`]: overview, versions, diff, fragments and the storage map,
//!   read through the `lance` crate.

pub mod dataset;
pub mod error;
pub mod storage;

pub use error::{Error, Result};
