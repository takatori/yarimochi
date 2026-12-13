//! Columns across the whole dataset version: one row per column with its
//! encodings and sizes summed over every data file, and one column's pages
//! file by file. This answers "how is column X stored" without making the
//! reader pick a data file first.

use std::collections::BTreeMap;
use std::path::Path;

use serde::Serialize;

use crate::dataset::open;
use crate::error::{Error, Result};
use crate::files::{self, ColumnLayout};

#[derive(Debug, Serialize)]
pub struct DatasetColumns {
    pub version: u64,
    /// Number of data files read.
    pub files: usize,
    pub columns: Vec<ColumnSummary>,
}

#[derive(Debug, Serialize)]
pub struct ColumnSummary {
    pub column: String,
    pub data_type: String,
    /// Data files that hold this column.
    pub files: usize,
    pub pages: usize,
    /// Page count per structure, e.g. `{"mini-block": 6}`.
    pub structures: BTreeMap<String, usize>,
    /// Page count per compression scheme. A page counts once per scheme it uses.
    pub compression: BTreeMap<String, usize>,
    pub has_repdef: bool,
    /// True for a blob v2 column: the pages hold descriptors, the values are
    /// stored elsewhere (see [`crate::blobs`]).
    pub blob_v2: bool,
    pub raw_bytes: u64,
    pub disk_bytes: u64,
    pub ratio: Option<f64>,
    /// True if any file was measured from a sample of rows.
    pub sampled: bool,
}

#[derive(Debug, Serialize)]
pub struct ColumnDetail {
    pub version: u64,
    pub column: String,
    pub data_type: String,
    pub files: Vec<ColumnFile>,
    /// Where the values are stored, for a blob v2 column.
    pub blob: Option<crate::blobs::BlobColumn>,
}

#[derive(Debug, Serialize)]
pub struct ColumnFile {
    pub path: String,
    pub fragment: u64,
    pub num_rows: u64,
    /// The physical columns of this top-level column (one, or more for nested types).
    pub leaves: Vec<ColumnLayout>,
}

/// Every data file of the version, as `(fragment, path)`.
async fn data_files(root: &Path, version: Option<u64>) -> Result<(u64, Vec<(u64, String)>)> {
    let ds = open(root, version).await?;
    let files = ds
        .manifest()
        .fragments
        .iter()
        .flat_map(|f| {
            f.files
                .iter()
                .map(move |d| (f.id, format!("data/{}", d.path)))
        })
        .collect();
    Ok((ds.version().version, files))
}

/// One row per top-level column, summed over all data files of the version.
pub async fn dataset_columns(root: &Path, version: Option<u64>) -> Result<DatasetColumns> {
    let ds = open(root, version).await?;
    let (v, paths) = data_files(root, version).await?;
    let mut by_name: BTreeMap<String, ColumnSummary> = BTreeMap::new();

    for (fragment, path) in &paths {
        let layout = files::file_layout(root, Some(v), path).await?;
        let frag = ds
            .manifest()
            .fragments
            .iter()
            .find(|f| f.id == *fragment)
            .ok_or_else(|| Error::NotFound(format!("fragment {fragment}")))?;
        let sizes = files::measure(&ds, &layout, frag).await?;

        for size in &sizes.columns {
            let entry = by_name
                .entry(size.column.clone())
                .or_insert_with(|| ColumnSummary {
                    column: size.column.clone(),
                    data_type: size.data_type.clone(),
                    files: 0,
                    pages: 0,
                    structures: BTreeMap::new(),
                    compression: BTreeMap::new(),
                    has_repdef: false,
                    blob_v2: false,
                    raw_bytes: 0,
                    disk_bytes: 0,
                    ratio: None,
                    sampled: false,
                });
            entry.files += 1;
            entry.raw_bytes += size.raw_bytes;
            entry.disk_bytes += size.disk_bytes;
            entry.sampled |= sizes.sampled;
        }
        for leaf in &layout.columns {
            let Some(entry) = by_name.get_mut(&leaf.column) else {
                continue;
            };
            for page in &leaf.pages {
                entry.pages += 1;
                if let Some(s) = &page.summary {
                    *entry.structures.entry(s.structure.clone()).or_default() += 1;
                    for c in &s.compression {
                        *entry.compression.entry(c.clone()).or_default() += 1;
                    }
                    entry.has_repdef |= s.has_repdef;
                }
            }
        }
    }

    // Schema order, not alphabetical.
    let mut columns = Vec::new();
    for field in &ds.schema().fields {
        if let Some(mut c) = by_name.remove(&field.name) {
            c.blob_v2 = field.is_blob_v2();
            c.ratio = (c.disk_bytes > 0).then(|| c.raw_bytes as f64 / c.disk_bytes as f64);
            columns.push(c);
        }
    }
    Ok(DatasetColumns {
        version: v,
        files: paths.len(),
        columns,
    })
}

/// The pages of one top-level column, data file by data file.
pub async fn column_detail(root: &Path, version: Option<u64>, name: &str) -> Result<ColumnDetail> {
    let ds = open(root, version).await?;
    let field = ds
        .schema()
        .field(name)
        .ok_or_else(|| Error::NotFound(format!("column {name}")))?;
    let data_type = field.data_type().to_string();
    let (v, paths) = data_files(root, version).await?;

    let mut out = Vec::new();
    for (fragment, path) in paths {
        let layout = files::file_layout(root, Some(v), &path).await?;
        let leaves: Vec<ColumnLayout> = layout
            .columns
            .into_iter()
            .filter(|c| c.column == name)
            .collect();
        if !leaves.is_empty() {
            out.push(ColumnFile {
                path,
                fragment,
                num_rows: layout.num_rows,
                leaves,
            });
        }
    }
    Ok(ColumnDetail {
        version: v,
        column: name.to_string(),
        data_type,
        files: out,
        blob: crate::blobs::blob_column(root, Some(v), name).await?,
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use lance::dataset::{Dataset, WriteMode, WriteParams};
    use lance::deps::arrow_array::{Int64Array, RecordBatch, RecordBatchIterator, StringArray};
    use lance::deps::arrow_schema::{DataType, Field, Schema};

    use super::*;

    struct TempDir(std::path::PathBuf);

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    async fn write(path: &Path, ids: std::ops::Range<i64>, mode: WriteMode) {
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("label", DataType::Utf8, false),
        ]));
        let n = (ids.end - ids.start) as usize;
        let labels: Vec<&str> = (0..n).map(|i| ["a", "b", "c"][i % 3]).collect();
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from_iter_values(ids)),
                Arc::new(StringArray::from(labels)),
            ],
        )
        .unwrap();
        let reader = RecordBatchIterator::new([Ok(batch)], schema);
        let params = WriteParams {
            mode,
            ..Default::default()
        };
        Dataset::write(reader, path.to_str().unwrap(), Some(params))
            .await
            .unwrap();
    }

    /// Two fragments, one data file each.
    async fn sample(name: &str) -> (TempDir, std::path::PathBuf) {
        let dir = TempDir(std::env::temp_dir().join(format!(
            "yarimochi-columns-{name}-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
        )));
        let root = dir.0.join("t.lance");
        write(&root, 0..500, WriteMode::Create).await;
        write(&root, 500..800, WriteMode::Append).await;
        (dir, root)
    }

    #[tokio::test]
    async fn columns_are_summed_over_files() {
        let (_dir, root) = sample("sum").await;
        let all = dataset_columns(&root, None).await.unwrap();
        assert_eq!(all.files, 2);
        let names: Vec<_> = all.columns.iter().map(|c| c.column.as_str()).collect();
        assert_eq!(names, ["id", "label"], "schema order");

        let id = &all.columns[0];
        assert_eq!(id.files, 2);
        assert_eq!(id.raw_bytes, 800 * 8, "800 x int64 over both files");
        let per_file: u64 = {
            let mut sum = 0;
            for f in &column_detail(&root, None, "id").await.unwrap().files {
                sum += f.leaves.iter().map(|l| l.data_bytes).sum::<u64>();
            }
            sum
        };
        assert_eq!(id.disk_bytes, per_file);
        assert_eq!(id.pages, id.structures.values().sum::<usize>());
    }

    #[tokio::test]
    async fn detail_lists_each_file_and_rejects_unknown_columns() {
        let (_dir, root) = sample("detail").await;
        let d = column_detail(&root, None, "label").await.unwrap();
        assert_eq!(d.files.len(), 2);
        assert_eq!(d.files[0].num_rows, 500);
        assert!(d
            .files
            .iter()
            .all(|f| f.leaves.iter().all(|l| l.column == "label")));
        assert!(matches!(
            column_detail(&root, None, "nope").await,
            Err(Error::NotFound(_))
        ));
    }
}
