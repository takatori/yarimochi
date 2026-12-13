//! Blob v2 columns: where the bytes of each value live.
//!
//! A blob v2 column stores one small descriptor per row in the data file
//! (`kind`, `position`, `size`, `blob_id`, `blob_uri`). The bytes themselves
//! are in one of four places, chosen by size when the row is written:
//!
//! - inline: in the data file itself, outside the pages; `position` is an
//!   absolute offset in that file.
//! - packed: in a sidecar file shared by several values,
//!   `data/<data file key>/<blob_id, bit-reversed, binary>.blob`; `position`
//!   is the offset in that file.
//! - dedicated: in a sidecar file of its own (same naming); the whole file.
//! - external: not stored by lance; `blob_uri` names it.
//!
//! The descriptors are read with an ordinary scan (lance returns blob v2
//! columns as descriptors by default), so deleted rows are not seen: sidecar
//! bytes that only deleted rows used show up as unused.

use std::collections::BTreeMap;
use std::path::Path;

use futures::TryStreamExt;
use lance::deps::arrow_array::cast::AsArray;
use lance::deps::arrow_array::types::{UInt32Type, UInt64Type, UInt8Type};
use lance::deps::arrow_array::{Array, RecordBatch};
use serde::Serialize;

use crate::dataset::open;
use crate::error::{Error, Result};

/// Rows listed per data file; the totals still cover every row.
const ROW_LIMIT: usize = 200;

/// lance's defaults when the field metadata sets no threshold
/// (lance-table-runtime `blob/thresholds.rs`).
const INLINE_MAX: u64 = 64 * 1024;
const DEDICATED_THRESHOLD: u64 = 4 * 1024 * 1024;
const INLINE_KEY: &str = "lance-encoding:blob-inline-size-threshold";
const DEDICATED_KEY: &str = "lance-encoding:blob-dedicated-size-threshold";

/// Kinds in display order. The first four are lance's `BlobKind` values 0..3.
const KINDS: [&str; 6] = ["inline", "packed", "dedicated", "external", "empty", "null"];

#[derive(Debug, Serialize)]
pub struct BlobColumn {
    /// Values up to this many bytes stay in the data file.
    pub inline_threshold: u64,
    /// Values above this many bytes get a sidecar file of their own.
    pub dedicated_threshold: u64,
    /// Whether each threshold comes from the field metadata (else lance's default).
    pub inline_set: bool,
    pub dedicated_set: bool,
    /// Live rows and their bytes per kind, in [`KINDS`] order, all kinds included.
    pub kinds: Vec<KindTotal>,
    pub files: Vec<BlobFile>,
}

#[derive(Debug, Serialize)]
pub struct KindTotal {
    pub kind: &'static str,
    pub rows: u64,
    pub bytes: u64,
}

/// One data file that holds the column, with the sidecar files next to it.
#[derive(Debug, Serialize)]
pub struct BlobFile {
    pub fragment: u64,
    pub path: String,
    /// Size of the data file on disk.
    pub bytes: Option<u64>,
    pub live_rows: u64,
    /// Rows in the data file, deleted ones included; `None` if the manifest
    /// does not record it.
    pub physical_rows: Option<u64>,
    /// The range of the data file that inline values occupy, if any.
    pub inline: Option<Span>,
    pub sidecars: Vec<Sidecar>,
    /// The first [`ROW_LIMIT`] live rows, in row order.
    pub rows: Vec<BlobRow>,
    /// Live rows not listed in `rows`.
    pub more_rows: u64,
}

#[derive(Debug, Serialize)]
pub struct Span {
    pub start: u64,
    pub end: u64,
    pub rows: u64,
    /// Bytes of the inline values (the span may hold gaps).
    pub bytes: u64,
}

#[derive(Debug, Serialize)]
pub struct Sidecar {
    pub path: String,
    pub blob_id: u32,
    /// `packed` or `dedicated` from the rows that point at it, or `unused`
    /// when no live row does (its rows were deleted).
    pub kind: &'static str,
    /// Size on disk; `None` if the file is missing.
    pub bytes: Option<u64>,
    pub rows: u64,
    /// Bytes that live rows point at.
    pub used_bytes: u64,
}

#[derive(Debug, Serialize)]
pub struct BlobRow {
    /// Row offset within the fragment.
    pub offset: u64,
    pub kind: &'static str,
    pub position: u64,
    pub size: u64,
    pub blob_id: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
}

/// Name of the sidecar file for `blob_id`, as lance-core `utils::blob::blob_path` builds it.
pub fn sidecar_name(blob_id: u32) -> String {
    format!("{:032b}.blob", blob_id.reverse_bits())
}

/// The blob id a sidecar file name stands for.
fn sidecar_id(name: &str) -> Option<u32> {
    let bits = name.strip_suffix(".blob")?;
    (bits.len() == 32)
        .then(|| u32::from_str_radix(bits, 2).ok().map(u32::reverse_bits))
        .flatten()
}

/// Where the values of blob v2 column `name` are stored. `None` if the column
/// is not a blob v2 column.
pub async fn blob_column(
    root: &Path,
    version: Option<u64>,
    name: &str,
) -> Result<Option<BlobColumn>> {
    let ds = open(root, version).await?;
    let field = ds
        .schema()
        .field(name)
        .ok_or_else(|| Error::NotFound(format!("column {name}")))?;
    if !field.is_blob_v2() {
        return Ok(None);
    }
    let threshold = |key: &str| field.metadata.get(key).and_then(|v| v.parse::<u64>().ok());
    let (inline_t, dedicated_t) = (threshold(INLINE_KEY), threshold(DEDICATED_KEY));

    // Descriptors of every live row, grouped by fragment.
    let mut scan = ds.scan();
    scan.project(&[name])?;
    scan.with_row_address();
    let batches: Vec<RecordBatch> = scan.try_into_stream().await?.try_collect().await?;
    let mut by_frag: BTreeMap<u64, Vec<(u64, Option<Desc>)>> = BTreeMap::new();
    for b in &batches {
        let addr = b
            .column_by_name("_rowaddr")
            .and_then(|a| a.as_primitive_opt::<UInt64Type>())
            .ok_or_else(|| unexpected("scan returned no _rowaddr"))?;
        let col = b
            .column_by_name(name)
            .and_then(|a| a.as_struct_opt())
            .ok_or_else(|| unexpected(format!("{name} is not read as a descriptor struct")))?;
        let descs = descriptors(col)?;
        for (i, d) in descs.into_iter().enumerate() {
            let a = addr.value(i);
            by_frag
                .entry(a >> 32)
                .or_default()
                .push((a & 0xffff_ffff, d));
        }
    }

    let mut totals = [(0u64, 0u64); KINDS.len()];
    let mut files = Vec::new();
    for frag in ds.manifest().fragments.iter() {
        // The data file that holds the field; sidecars sit in a directory named after it.
        let Some(df) = frag.files.iter().find(|f| f.fields.contains(&field.id)) else {
            continue;
        };
        let path = format!("data/{}", df.path);
        let key = df.path.strip_suffix(".lance").unwrap_or(&df.path);
        let dir = root.join("data").join(key);
        let mut rows = by_frag.remove(&frag.id).unwrap_or_default();
        rows.sort_by_key(|r| r.0);

        let mut inline: Option<Span> = None;
        let mut sidecars: BTreeMap<u32, Sidecar> = BTreeMap::new();
        // Sidecar files on disk, also those no live row points at.
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for e in entries.flatten() {
                let n = e.file_name().to_string_lossy().into_owned();
                if let Some(id) = sidecar_id(&n) {
                    sidecars.insert(id, sidecar(key, id, e.metadata().ok().map(|m| m.len())));
                }
            }
        }
        let mut listed = Vec::new();
        for (offset, d) in &rows {
            let k = d.as_ref().map_or(5, Desc::kind_index);
            totals[k].0 += 1;
            if let Some(d) = d {
                totals[k].1 += d.size;
                match k {
                    0 => {
                        let s = inline.get_or_insert(Span {
                            start: d.position,
                            end: d.position,
                            rows: 0,
                            bytes: 0,
                        });
                        s.start = s.start.min(d.position);
                        s.end = s.end.max(d.position + d.size);
                        s.rows += 1;
                        s.bytes += d.size;
                    }
                    1 | 2 => {
                        let sc = sidecars.entry(d.blob_id).or_insert_with(|| {
                            let p = dir.join(sidecar_name(d.blob_id));
                            sidecar(key, d.blob_id, std::fs::metadata(p).ok().map(|m| m.len()))
                        });
                        sc.kind = KINDS[k];
                        sc.rows += 1;
                        sc.used_bytes += d.size;
                    }
                    _ => {}
                }
            }
            if listed.len() < ROW_LIMIT {
                listed.push(match d {
                    Some(d) => BlobRow {
                        offset: *offset,
                        kind: KINDS[k],
                        position: d.position,
                        size: d.size,
                        blob_id: d.blob_id,
                        uri: (!d.uri.is_empty()).then(|| d.uri.clone()),
                    },
                    None => BlobRow {
                        offset: *offset,
                        kind: "null",
                        position: 0,
                        size: 0,
                        blob_id: 0,
                        uri: None,
                    },
                });
            }
        }
        files.push(BlobFile {
            fragment: frag.id,
            bytes: std::fs::metadata(root.join(&path)).ok().map(|m| m.len()),
            path,
            live_rows: rows.len() as u64,
            physical_rows: frag.physical_rows.map(|n| n as u64),
            inline,
            sidecars: sidecars.into_values().collect(),
            more_rows: (rows.len() - listed.len()) as u64,
            rows: listed,
        });
    }

    Ok(Some(BlobColumn {
        inline_threshold: inline_t.unwrap_or(INLINE_MAX),
        dedicated_threshold: dedicated_t.unwrap_or(DEDICATED_THRESHOLD),
        inline_set: inline_t.is_some(),
        dedicated_set: dedicated_t.is_some(),
        kinds: KINDS
            .iter()
            .zip(totals)
            .map(|(kind, (rows, bytes))| KindTotal { kind, rows, bytes })
            .collect(),
        files,
    }))
}

/// A descriptor that is not shaped as lance 15.0.0 writes it.
fn unexpected(message: impl Into<String>) -> Error {
    Error::Lance(lance::Error::internal(message))
}

fn sidecar(key: &str, blob_id: u32, bytes: Option<u64>) -> Sidecar {
    Sidecar {
        path: format!("data/{key}/{}", sidecar_name(blob_id)),
        blob_id,
        kind: "unused",
        bytes,
        rows: 0,
        used_bytes: 0,
    }
}

struct Desc {
    kind: u8,
    position: u64,
    size: u64,
    blob_id: u32,
    uri: String,
}

impl Desc {
    /// Index into [`KINDS`].
    fn kind_index(&self) -> usize {
        match self.kind {
            0 if self.position == 0 && self.size == 0 => 4,
            k @ 0..=3 => k as usize,
            // An unknown kind; count it with external so it is not lost.
            _ => 3,
        }
    }
}

/// The descriptors of one batch; `None` for a null row.
fn descriptors(col: &lance::deps::arrow_array::StructArray) -> Result<Vec<Option<Desc>>> {
    let child = |n: &str| {
        col.column_by_name(n)
            .ok_or_else(|| unexpected(format!("blob descriptor has no {n}")))
    };
    let kind = child("kind")?.as_primitive_opt::<UInt8Type>();
    let position = child("position")?.as_primitive_opt::<UInt64Type>();
    let size = child("size")?.as_primitive_opt::<UInt64Type>();
    let blob_id = child("blob_id")?.as_primitive_opt::<UInt32Type>();
    let uri = child("blob_uri")?.as_string_opt::<i32>();
    let (Some(kind), Some(position), Some(size), Some(blob_id), Some(uri)) =
        (kind, position, size, blob_id, uri)
    else {
        return Err(unexpected("unexpected blob descriptor types"));
    };
    Ok((0..col.len())
        .map(|i| {
            col.is_valid(i).then(|| Desc {
                kind: kind.value(i),
                position: position.value(i),
                size: size.value(i),
                blob_id: blob_id.value(i),
                uri: uri.value(i).to_string(),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use lance::blob::{blob_field_with_options, BlobArrayBuilder, BlobFieldOptions};
    use lance::dataset::{Dataset, WriteMode, WriteParams};
    use lance::deps::arrow_array::{Int64Array, RecordBatchIterator};
    use lance::deps::arrow_schema::{DataType, Field, Schema};
    use lance_file::version::LanceFileVersion;

    use super::*;

    struct TempDir(std::path::PathBuf);

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Sizes 100 (inline), 3000 and 5000 (packed), 20000 (dedicated), an
    /// external URI and a null, with thresholds 1024 and 8192.
    async fn write(path: &Path, mode: WriteMode, start: i64) {
        let options = BlobFieldOptions::default()
            .with_inline_size_threshold(1024)
            .with_dedicated_size_threshold(std::num::NonZeroUsize::new(8192).unwrap());
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            blob_field_with_options("payload", true, options),
        ]));
        let mut b = BlobArrayBuilder::new(6);
        for n in [100usize, 3000, 5000, 20000] {
            b.push_bytes(vec![7u8; n]).unwrap();
        }
        b.push_uri("s3://bucket/outside.bin").unwrap();
        b.push_null().unwrap();
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from_iter_values(start..start + 6)),
                b.finish().unwrap(),
            ],
        )
        .unwrap();
        let params = WriteParams {
            mode,
            data_storage_version: Some(LanceFileVersion::V2_2),
            allow_external_blob_outside_bases: true,
            ..Default::default()
        };
        Dataset::write(
            RecordBatchIterator::new([Ok(batch)], schema),
            path.to_str().unwrap(),
            Some(params),
        )
        .await
        .unwrap();
    }

    #[test]
    fn sidecar_names_round_trip() {
        assert_eq!(sidecar_name(1), format!("1{}.blob", "0".repeat(31)));
        assert_eq!(sidecar_name(2), format!("01{}.blob", "0".repeat(30)));
        for id in [1, 2, 3, 1000, u32::MAX] {
            assert_eq!(sidecar_id(&sidecar_name(id)), Some(id));
        }
        assert_eq!(sidecar_id("0101.blob"), None);
    }

    #[tokio::test]
    async fn values_are_placed_by_size_and_sidecars_found_per_data_file() {
        let dir = TempDir(std::env::temp_dir().join(format!(
            "yarimochi-blobs-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
        )));
        let root = dir.0.join("t.lance");
        write(&root, WriteMode::Create, 0).await;
        write(&root, WriteMode::Append, 6).await;

        let b = blob_column(&root, None, "payload").await.unwrap().unwrap();
        assert_eq!((b.inline_threshold, b.dedicated_threshold), (1024, 8192));
        assert!(b.inline_set && b.dedicated_set);
        let k: BTreeMap<_, _> = b
            .kinds
            .iter()
            .map(|k| (k.kind, (k.rows, k.bytes)))
            .collect();
        assert_eq!(k["inline"], (2, 200));
        assert_eq!(k["packed"], (4, 16000));
        assert_eq!(k["dedicated"], (2, 40000));
        assert_eq!(k["external"].0, 2);
        assert_eq!(k["null"].0, 2);

        assert_eq!(b.files.len(), 2, "one data file per fragment");
        for f in &b.files {
            assert_eq!(f.live_rows, 6);
            let inline = f.inline.as_ref().unwrap();
            assert_eq!((inline.rows, inline.bytes), (1, 100));
            assert!(
                inline.end <= f.bytes.unwrap(),
                "inline bytes are inside the data file"
            );
            let kinds: Vec<_> = f
                .sidecars
                .iter()
                .map(|s| (s.kind, s.bytes, s.rows))
                .collect();
            assert_eq!(
                kinds,
                [("packed", Some(8000), 2), ("dedicated", Some(20000), 1)]
            );
            let key = f.path.strip_suffix(".lance").unwrap();
            assert!(f.sidecars.iter().all(|s| s.path.starts_with(key)));
            assert_eq!(f.rows.len(), 6);
            assert_eq!(f.rows[4].uri.as_deref(), Some("s3://bucket/outside.bin"));
        }

        // The storage map counts the sidecars as files of their fragment.
        let map = crate::dataset::storage_map(&root).await.unwrap();
        let blobs: Vec<_> = map
            .files
            .iter()
            .filter(|f| f.path.ends_with(".blob"))
            .collect();
        assert_eq!(blobs.len(), 4);
        assert!(blobs.iter().all(|f| f.referenced && f.fragment.is_some()));

        // Deleting the dedicated row leaves its file with no live row.
        let mut ds = Dataset::open(root.to_str().unwrap()).await.unwrap();
        ds.delete("id = 3").await.unwrap();
        let b = blob_column(&root, None, "payload").await.unwrap().unwrap();
        let first = &b.files[0];
        assert_eq!((first.live_rows, first.physical_rows), (5, Some(6)));
        assert_eq!(first.sidecars[1].kind, "unused");
        assert_eq!(first.sidecars[1].bytes, Some(20000));

        assert!(blob_column(&root, None, "id").await.unwrap().is_none());
    }
}
