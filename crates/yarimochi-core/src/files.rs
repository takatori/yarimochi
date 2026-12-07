//! One data file, inside out: the byte layout (view 5) and, per column, the
//! encodings and sizes (view 6).
//!
//! Page positions and encodings come from `lance_file::reader::FileReader`.
//! The footer and the two offset tables are read straight from the file, so
//! the byte map shows exactly what is on disk. A Lance file ends with
//!
//!   data pages | global buffers | column metadata | CMO table | GBO table | footer (40 B)
//!
//! and the footer is `column_meta_start u64, cmo_table u64, gbo_table u64,
//! num_global_buffers u32, num_columns u32, major u16, minor u16, "LANC"`.

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use futures::TryStreamExt;
use lance::dataset::Dataset;
use lance_file::reader::FileReader;
use lance_io::scheduler::{ScanScheduler, SchedulerConfig};
use lance_io::utils::CachedFileSize;
use serde::Serialize;

use crate::dataset::open;
use crate::encodings::{self, EncodingNode, EncodingSummary};
use crate::error::{Error, Result};

/// At most this many rows are read to measure a column's in-memory size.
pub const RAW_SIZE_ROW_LIMIT: usize = 100_000;

const FOOTER_LEN: u64 = 40;
const MAGIC: &[u8; 4] = b"LANC";

// ------------------------------------------------------------------ types

#[derive(Debug, Serialize)]
pub struct FileLayout {
    /// Path relative to the dataset root.
    pub path: String,
    pub dataset_version: u64,
    /// The fragment of a data file; `None` for an index file.
    pub fragment: Option<u64>,
    pub file_format: String,
    pub file_size: u64,
    pub num_rows: u64,
    pub footer: Footer,
    /// The top-level sections, in file order. Gaps are reported as `padding`.
    pub sections: Vec<Section>,
    /// Column metadata position table (CMO), one entry per column.
    pub column_metadata: Vec<Range>,
    /// Global buffer position table (GBO).
    pub global_buffers: Vec<Range>,
    pub columns: Vec<ColumnLayout>,
}

#[derive(Debug, Serialize)]
pub struct Footer {
    pub offset: u64,
    pub column_meta_start: u64,
    pub cmo_table_offset: u64,
    pub gbo_table_offset: u64,
    pub num_global_buffers: u32,
    pub num_columns: u32,
    pub major_version: u16,
    pub minor_version: u16,
    pub magic: String,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Range {
    pub position: u64,
    pub size: u64,
}

#[derive(Debug, Serialize)]
pub struct Section {
    /// `data`, `global_buffers`, `column_metadata`, `cmo_table`, `gbo_table`,
    /// `footer` or `padding`.
    pub kind: &'static str,
    pub position: u64,
    pub size: u64,
}

#[derive(Debug, Serialize)]
pub struct ColumnLayout {
    pub index: usize,
    /// Top-level column this physical column belongs to, e.g. `tags`.
    pub column: String,
    /// Full field path, e.g. `tags.item`.
    pub field: String,
    pub data_type: String,
    /// Bytes of all pages and column buffers.
    pub data_bytes: u64,
    pub metadata_bytes: u64,
    pub buffers: Vec<Range>,
    pub pages: Vec<PageLayout>,
}

#[derive(Debug, Serialize)]
pub struct PageLayout {
    pub index: usize,
    pub rows: u64,
    /// Row number of the first row in the page.
    pub priority: u64,
    pub bytes: u64,
    pub buffers: Vec<PageBuffer>,
    pub summary: Option<EncodingSummary>,
    pub tree: Option<EncodingNode>,
    /// The encoding exactly as lance prints it.
    pub raw: String,
}

#[derive(Debug, Serialize)]
pub struct PageBuffer {
    pub position: u64,
    pub size: u64,
    /// What the buffer holds, from the order lance writes them in
    /// (`lance-encoding`, `structural_encoder.rs`):
    ///
    /// - mini-block: `miniblock_meta`, `miniblock_data`, then `dictionary` if
    ///   the page has one, then `rep_index` for lists.
    /// - full-zip: `values` (rep and def zipped in), then `rep_index`.
    /// - constant: `rep`, `def`.
    ///
    /// `unknown` when the structure or the count does not match.
    pub role: &'static str,
}

/// Roles of a page's buffers, in order. See [`PageBuffer::role`].
fn buffer_roles(
    summary: Option<&EncodingSummary>,
    has_dictionary: bool,
    n: usize,
) -> Vec<&'static str> {
    let mut roles: Vec<&'static str> = match summary.map(|s| s.structure.as_str()) {
        Some("mini-block") => {
            let mut r = vec!["miniblock_meta", "miniblock_data"];
            if has_dictionary {
                r.push("dictionary");
            }
            r.push("rep_index");
            r
        }
        Some("full-zip") => vec!["values", "rep_index"],
        Some("constant") => vec!["rep", "def"],
        _ => Vec::new(),
    };
    roles.truncate(n);
    roles.resize(n, "unknown");
    roles
}

#[derive(Debug, Serialize)]
pub struct ColumnSizes {
    pub path: String,
    pub fragment: u64,
    pub physical_rows: u64,
    /// Rows actually read to measure the in-memory size.
    pub rows_read: u64,
    /// True if the read stopped at [`RAW_SIZE_ROW_LIMIT`]. Sizes are always
    /// scaled from the rows read (deleted rows are skipped) to `physical_rows`.
    pub sampled: bool,
    pub columns: Vec<ColumnSize>,
}

#[derive(Debug, Serialize)]
pub struct ColumnSize {
    pub column: String,
    pub data_type: String,
    /// Arrow buffer bytes for all physical rows (estimated when sampled).
    pub raw_bytes: u64,
    /// Bytes of the column's pages on disk.
    pub disk_bytes: u64,
    /// `raw_bytes / disk_bytes`; `None` when nothing is stored on disk.
    pub ratio: Option<f64>,
}

// ------------------------------------------------------------------ opening one file

/// The fragment and the manifest entry of the data file at `path`, if the
/// version uses it. Only such paths are opened, so a request cannot reach a
/// file outside the dataset.
fn find_data_file<'a>(
    ds: &'a Dataset,
    path: &str,
) -> Result<(
    &'a lance::table::format::Fragment,
    &'a lance::table::format::DataFile,
)> {
    for frag in ds.manifest().fragments.iter() {
        for file in &frag.files {
            if format!("data/{}", file.path) == path {
                return Ok((frag, file));
            }
        }
    }
    Err(Error::NotFound(format!(
        "data file {path} in version {}",
        ds.version().version
    )))
}

fn read_footer(file: &Path) -> Result<(Footer, Vec<Range>, Vec<Range>, u64)> {
    let mut f = std::fs::File::open(file)?;
    let size = f.metadata()?.len();
    if size < FOOTER_LEN {
        return Err(Error::BadRequest(format!(
            "{} is too small to be a Lance file",
            file.display()
        )));
    }
    let mut buf = [0u8; FOOTER_LEN as usize];
    f.seek(SeekFrom::Start(size - FOOTER_LEN))?;
    f.read_exact(&mut buf)?;
    let u64_at = |b: &[u8], i: usize| u64::from_le_bytes(b[i..i + 8].try_into().unwrap());
    let u32_at = |b: &[u8], i: usize| u32::from_le_bytes(b[i..i + 4].try_into().unwrap());
    let u16_at = |b: &[u8], i: usize| u16::from_le_bytes(b[i..i + 2].try_into().unwrap());
    if &buf[36..40] != MAGIC {
        return Err(Error::BadRequest(format!(
            "{} does not end with LANC",
            file.display()
        )));
    }
    let footer = Footer {
        offset: size - FOOTER_LEN,
        column_meta_start: u64_at(&buf, 0),
        cmo_table_offset: u64_at(&buf, 8),
        gbo_table_offset: u64_at(&buf, 16),
        num_global_buffers: u32_at(&buf, 24),
        num_columns: u32_at(&buf, 28),
        major_version: u16_at(&buf, 32),
        minor_version: u16_at(&buf, 34),
        magic: String::from_utf8_lossy(&buf[36..40]).into_owned(),
    };
    let mut table = |offset: u64, n: u32| -> Result<Vec<Range>> {
        let mut raw = vec![0u8; n as usize * 16];
        f.seek(SeekFrom::Start(offset))?;
        f.read_exact(&mut raw)?;
        Ok(raw
            .as_chunks::<16>()
            .0
            .iter()
            .map(|c| Range {
                position: u64_at(c, 0),
                size: u64_at(c, 8),
            })
            .collect())
    };
    let cmo = table(footer.cmo_table_offset, footer.num_columns)?;
    let gbo = table(footer.gbo_table_offset, footer.num_global_buffers)?;
    Ok((footer, cmo, gbo, size))
}

fn sections(footer: &Footer, gbo: &[Range], size: u64) -> Vec<Section> {
    let data_end = gbo
        .iter()
        .map(|r| r.position)
        .chain([footer.column_meta_start])
        .min()
        .unwrap_or(footer.column_meta_start);
    let mut parts = vec![Section {
        kind: "data",
        position: 0,
        size: data_end,
    }];
    if let (Some(first), Some(last)) = (
        gbo.iter().map(|r| r.position).min(),
        gbo.iter().map(|r| r.position + r.size).max(),
    ) {
        parts.push(Section {
            kind: "global_buffers",
            position: first,
            size: last - first,
        });
    }
    parts.push(Section {
        kind: "column_metadata",
        position: footer.column_meta_start,
        size: footer
            .cmo_table_offset
            .saturating_sub(footer.column_meta_start),
    });
    parts.push(Section {
        kind: "cmo_table",
        position: footer.cmo_table_offset,
        size: footer
            .gbo_table_offset
            .saturating_sub(footer.cmo_table_offset),
    });
    parts.push(Section {
        kind: "gbo_table",
        position: footer.gbo_table_offset,
        size: footer.offset.saturating_sub(footer.gbo_table_offset),
    });
    parts.push(Section {
        kind: "footer",
        position: footer.offset,
        size: FOOTER_LEN,
    });
    parts.sort_by_key(|s| s.position);

    // Name the gaps instead of hiding them: alignment padding is real bytes too.
    let mut out = Vec::new();
    let mut at = 0;
    for s in parts {
        if s.position > at {
            out.push(Section {
                kind: "padding",
                position: at,
                size: s.position - at,
            });
        }
        at = at.max(s.position + s.size);
        out.push(s);
    }
    if at < size {
        out.push(Section {
            kind: "padding",
            position: at,
            size: size - at,
        });
    }
    out
}

/// (top-level column, field path, data type) of each physical column: the
/// leaf fields of the file schema in pre-order.
fn leaf_columns(schema: &lance::datatypes::Schema) -> Vec<(String, String, String)> {
    fn walk(
        f: &lance::datatypes::Field,
        top: &str,
        path: String,
        out: &mut Vec<(String, String, String)>,
    ) {
        if f.children.is_empty() {
            out.push((top.to_string(), path, f.data_type().to_string()));
        } else {
            for c in &f.children {
                walk(c, top, format!("{path}.{}", c.name), out);
            }
        }
    }
    let mut out = Vec::new();
    for f in &schema.fields {
        walk(f, &f.name, f.name.clone(), &mut out);
    }
    out
}

// ------------------------------------------------------------------ views

/// View 5 and the per-page part of view 6: the layout of one data file.
pub async fn file_layout(root: &Path, version: Option<u64>, path: &str) -> Result<FileLayout> {
    let ds = open(root, version).await?;
    let (frag, file) = find_data_file(&ds, path)?;
    let store = ds.object_store(file.base_id).await?;
    let object = ds.data_dir().join(file.path.as_str());
    let (layout, _) = layout_at(&ds, store, &object, &root.join(path), path, Some(frag.id)).await?;
    Ok(layout)
}

/// The layout of any Lance file of the dataset (a data file or an index file),
/// and the key-value metadata of its schema. `local` is the same file on disk,
/// for the footer; `rel` is the path shown, relative to the dataset root.
pub(crate) async fn layout_at(
    ds: &Dataset,
    store: std::sync::Arc<lance_io::object_store::ObjectStore>,
    object: &object_store::path::Path,
    local: &Path,
    rel: &str,
    fragment: Option<u64>,
) -> Result<(FileLayout, std::collections::HashMap<String, String>)> {
    let (footer, cmo, gbo, size) = read_footer(local)?;
    let scheduler = ScanScheduler::new(store, SchedulerConfig::default_for_testing());
    let fs = scheduler
        .open_file(object, &CachedFileSize::new(size))
        .await?;
    let meta = FileReader::read_all_metadata(&fs).await?;

    let names = leaf_columns(&meta.file_schema);
    let range = |&(position, size): &(u64, u64)| Range { position, size };
    let columns = meta
        .column_infos
        .iter()
        .enumerate()
        .map(|(i, info)| {
            let pages: Vec<PageLayout> = info
                .page_infos
                .iter()
                .enumerate()
                .map(|(j, p)| {
                    let raw = format!("{:?}", p.encoding);
                    let tree = encodings::parse(&raw);
                    let summary = tree.as_ref().map(encodings::summarize);
                    let has_dictionary = tree.as_ref().is_some_and(|t| {
                        t.children
                            .iter()
                            .any(|c| c.role.as_deref() == Some("dictionary"))
                    });
                    let roles = buffer_roles(
                        summary.as_ref(),
                        has_dictionary,
                        p.buffer_offsets_and_sizes.len(),
                    );
                    PageLayout {
                        index: j,
                        rows: p.num_rows,
                        priority: p.priority,
                        bytes: p.buffer_offsets_and_sizes.iter().map(|b| b.1).sum(),
                        buffers: p
                            .buffer_offsets_and_sizes
                            .iter()
                            .zip(roles)
                            .map(|(&(position, size), role)| PageBuffer {
                                position,
                                size,
                                role,
                            })
                            .collect(),
                        summary,
                        tree,
                        raw,
                    }
                })
                .collect();
            let buffers: Vec<Range> = info.buffer_offsets_and_sizes.iter().map(range).collect();
            let (column, field, data_type) = names
                .get(i)
                .cloned()
                .unwrap_or_else(|| (format!("#{i}"), format!("#{i}"), String::new()));
            ColumnLayout {
                index: i,
                column,
                field,
                data_type,
                data_bytes: pages.iter().map(|p| p.bytes).sum::<u64>()
                    + buffers.iter().map(|b| b.size).sum::<u64>(),
                metadata_bytes: cmo.get(i).map_or(0, |r| r.size),
                buffers,
                pages,
            }
        })
        .collect();

    let metadata = meta.file_schema.metadata.clone().into_iter().collect();
    Ok((
        FileLayout {
            path: rel.to_string(),
            dataset_version: ds.version().version,
            fragment,
            file_format: format!("{}.{}", footer.major_version, footer.minor_version),
            file_size: size,
            num_rows: meta.num_rows,
            sections: sections(&footer, &gbo, size),
            footer,
            column_metadata: cmo,
            global_buffers: gbo,
            columns,
        },
        metadata,
    ))
}

/// View 6: per top-level column of one data file, the in-memory (Arrow) size
/// against the size on disk.
pub async fn column_sizes(root: &Path, version: Option<u64>, path: &str) -> Result<ColumnSizes> {
    let layout = file_layout(root, version, path).await?;
    let ds = open(root, version).await?;
    let (frag, _) = find_data_file(&ds, path)?;
    measure(&ds, &layout, frag).await
}

/// Column sizes of one data file whose layout is already read.
pub(crate) async fn measure(
    ds: &Dataset,
    layout: &FileLayout,
    frag: &lance::table::format::Fragment,
) -> Result<ColumnSizes> {
    let physical_rows = frag.physical_rows.map_or(layout.num_rows, |n| n as u64);

    // Top-level columns in file order, with their disk bytes summed over leaves.
    let mut columns: Vec<ColumnSize> = Vec::new();
    for c in &layout.columns {
        match columns.iter_mut().find(|s| s.column == c.column) {
            Some(s) => s.disk_bytes += c.data_bytes,
            None => columns.push(ColumnSize {
                column: c.column.clone(),
                data_type: ds
                    .schema()
                    .field(&c.column)
                    .map_or(c.data_type.clone(), |f| f.data_type().to_string()),
                raw_bytes: 0,
                disk_bytes: c.data_bytes,
                ratio: None,
            }),
        }
    }

    // Read the columns of this fragment as Arrow and add up their buffers.
    let names: Vec<&str> = columns.iter().map(|c| c.column.as_str()).collect();
    let mut scan = ds.scan();
    scan.with_fragments(vec![frag.clone()]);
    scan.project(&names)?;
    scan.limit(Some(RAW_SIZE_ROW_LIMIT as i64), None)?;
    let mut stream = scan.try_into_stream().await?;
    let mut rows_read = 0u64;
    let mut raw = vec![0u64; columns.len()];
    while let Some(batch) = stream.try_next().await? {
        rows_read += batch.num_rows() as u64;
        for (i, col) in batch.columns().iter().enumerate() {
            raw[i] += col.to_data().get_slice_memory_size().unwrap_or(0) as u64;
        }
    }
    // The scan skips deleted rows; scale to the rows physically in the file.
    let scale = if rows_read == 0 {
        0.0
    } else {
        physical_rows as f64 / rows_read as f64
    };
    for (c, r) in columns.iter_mut().zip(raw) {
        c.raw_bytes = (r as f64 * scale).round() as u64;
        c.ratio = (c.disk_bytes > 0).then(|| c.raw_bytes as f64 / c.disk_bytes as f64);
    }

    Ok(ColumnSizes {
        path: layout.path.clone(),
        fragment: frag.id,
        physical_rows,
        rows_read,
        sampled: rows_read as usize >= RAW_SIZE_ROW_LIMIT,
        columns,
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use lance::dataset::WriteParams;
    use lance::deps::arrow_array::{Int64Array, RecordBatch, RecordBatchIterator, StringArray};
    use lance::deps::arrow_schema::{DataType, Field, Schema};

    use super::*;

    struct TempDir(std::path::PathBuf);

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A one-fragment dataset: `id` 0..1000 and `label` with four distinct values.
    async fn sample(name: &str) -> (TempDir, std::path::PathBuf, String) {
        let dir = TempDir(std::env::temp_dir().join(format!(
            "yarimochi-files-{name}-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
        )));
        let root = dir.0.join("t.lance");
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("label", DataType::Utf8, false),
        ]));
        let labels: Vec<&str> = (0..1000).map(|i| ["a", "b", "c", "d"][i % 4]).collect();
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from_iter_values(0..1000)),
                Arc::new(StringArray::from(labels)),
            ],
        )
        .unwrap();
        let reader = RecordBatchIterator::new([Ok(batch)], schema);
        let ds = Dataset::write(reader, root.to_str().unwrap(), Some(WriteParams::default()))
            .await
            .unwrap();
        let path = format!("data/{}", ds.manifest().fragments[0].files[0].path);
        (dir, root, path)
    }

    #[tokio::test]
    async fn layout_sections_cover_the_whole_file() {
        let (_dir, root, path) = sample("layout").await;
        let l = file_layout(&root, None, &path).await.unwrap();
        assert_eq!(l.footer.magic, "LANC");
        assert_eq!(l.footer.num_columns, 2);
        assert_eq!(l.num_rows, 1000);
        // Sections are contiguous and end exactly at the end of the file.
        let mut at = 0;
        for s in &l.sections {
            assert_eq!(s.position, at, "gap before {}", s.kind);
            at += s.size;
        }
        assert_eq!(at, l.file_size);
        assert_eq!(l.sections.last().unwrap().kind, "footer");

        let names: Vec<_> = l.columns.iter().map(|c| c.field.as_str()).collect();
        assert_eq!(names, ["id", "label"]);
        let id = l.columns[0].pages[0].summary.as_ref().unwrap();
        assert_eq!(id.structure, "mini-block");
        // Every page buffer lies inside the data section.
        let data = &l.sections[0];
        for c in &l.columns {
            for p in &c.pages {
                for b in &p.buffers {
                    assert!(b.position + b.size <= data.position + data.size);
                }
            }
        }
    }

    #[tokio::test]
    async fn column_sizes_compare_memory_and_disk() {
        let (_dir, root, path) = sample("sizes").await;
        let s = column_sizes(&root, None, &path).await.unwrap();
        assert_eq!(s.rows_read, 1000);
        assert!(!s.sampled);
        let id = &s.columns[0];
        assert_eq!(id.column, "id");
        assert_eq!(id.raw_bytes, 8000, "1000 x int64");
        assert!(
            id.disk_bytes > 0 && id.disk_bytes < id.raw_bytes,
            "0..1000 bitpacks"
        );
    }

    #[test]
    fn buffer_roles_follow_the_writer_order() {
        let mb = |compression: &[&str]| EncodingSummary {
            structure: "mini-block".into(),
            compression: compression.iter().map(|s| s.to_string()).collect(),
            has_repdef: false,
        };
        // tags.item in the sample: dictionary and a repetition index.
        assert_eq!(
            buffer_roles(Some(&mb(&["dictionary"])), true, 4),
            [
                "miniblock_meta",
                "miniblock_data",
                "dictionary",
                "rep_index"
            ]
        );
        // A plain integer column: metadata and data only.
        assert_eq!(
            buffer_roles(Some(&mb(&[])), false, 2),
            ["miniblock_meta", "miniblock_data"]
        );
        // More buffers than expected are marked, not guessed.
        assert_eq!(buffer_roles(Some(&mb(&[])), false, 4)[3], "unknown");
        assert_eq!(buffer_roles(None, false, 1), ["unknown"]);
    }

    #[tokio::test]
    async fn only_data_files_of_the_version_open() {
        let (_dir, root, _) = sample("reject").await;
        for bad in [
            "../../etc/passwd",
            "_versions/1.manifest",
            "data/missing.lance",
        ] {
            assert!(
                matches!(file_layout(&root, None, bad).await, Err(Error::NotFound(_))),
                "{bad} should be rejected"
            );
        }
    }
}
