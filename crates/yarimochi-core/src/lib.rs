//! yarimochi-core: the read-only "inspect" layer.
//!
//! Everything that touches a Lance dataset lives in this crate and returns plain
//! data structures that serialize to JSON. It knows nothing about HTTP or the CLI.
//!
//! - [`storage`]: directory scan, no lance calls.
//! - [`dataset`]: overview, versions, diff, fragments and the storage map,
//!   read through the `lance` crate.
//! - [`blobs`]: where the values of a blob v2 column are stored.
//! - [`columns`]: columns across the whole version (encodings and sizes summed).
//! - [`map`]: the fragments x columns grid of a version, in one call.
//! - [`files`]: one data file's byte layout, page encodings and column sizes.
//! - [`embed`]: query embeddings with the model a vector column names (ONNX).
//! - [`encodings`]: page encodings parsed into a tree and classified.
//! - [`query`]: runs one query with every read recorded, with its plan.
//! - [`indexes`]: one index: its files, their layouts and rows, lance's statistics.
//! - [`index_figure`]: per-type numbers for the index figure, read from the index files.

pub mod blobs;
pub mod columns;
pub mod dataset;
pub mod embed;
pub mod encodings;
pub mod error;
pub mod files;
pub mod index_figure;
pub mod indexes;
pub mod map;
pub mod query;
pub mod storage;

pub use error::{Error, Result};
