//! yarimochi-core: the read-only "inspect" layer.
//!
//! Everything that touches a Lance dataset lives in this crate and returns plain
//! data structures that serialize to JSON. It knows nothing about HTTP or the CLI.
//!
//! - [`storage`]: directory scan, no lance calls.
//! - [`dataset`]: overview, versions, diff, fragments and the storage map,
//!   read through the `lance` crate.
//! - [`columns`]: columns across the whole version (encodings and sizes summed).
//! - [`map`]: the fragments x columns grid of a version, in one call.
//! - [`files`]: one data file's byte layout, page encodings and column sizes.
//! - [`encodings`]: page encodings parsed into a tree and classified.

pub mod columns;
pub mod dataset;
pub mod encodings;
pub mod error;
pub mod files;
pub mod map;
pub mod storage;

pub use error::{Error, Result};
