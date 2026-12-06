//! The table map: every fragment of a version with its data files, and for
//! each file the columns it holds with their structure and size. One call
//! gives the viewer the whole "fragments x columns" grid.

use std::collections::BTreeSet;
use std::path::Path;

use serde::Serialize;

use crate::dataset::{self, open, DeletionInfo};
use crate::error::Result;
use crate::files;

#[derive(Debug, Serialize)]
pub struct TableMap {
    pub version: u64,
    /// Top-level columns in schema order.
    pub columns: Vec<String>,
    pub fragments: Vec<MapFragment>,
}

#[derive(Debug, Serialize)]
pub struct MapFragment {
    pub id: u64,
    pub physical_rows: Option<u64>,
    pub deleted_rows: u64,
    pub live_rows: Option<u64>,
    pub deletion: Option<DeletionInfo>,
    pub files: Vec<MapFile>,
}

#[derive(Debug, Serialize)]
pub struct MapFile {
    /// Path relative to the dataset root, e.g. `data/abc.lance`.
    pub path: String,
    pub bytes: Option<u64>,
    /// One cell per top-level column stored in this file, in file order.
    pub cells: Vec<MapCell>,
}

#[derive(Debug, Serialize)]
pub struct MapCell {
    pub column: String,
    /// Bytes of the column's pages and column buffers in this file.
    pub bytes: u64,
    pub pages: usize,
    /// Distinct page structures, e.g. `["mini-block"]`.
    pub structures: Vec<String>,
    /// Distinct compression schemes over the pages.
    pub compression: Vec<String>,
}

/// Fragments, data files and per-column cells of one version.
pub async fn table_map(root: &Path, version: Option<u64>) -> Result<TableMap> {
    let ds = open(root, version).await?;
    let v = ds.version().version;
    let columns = ds.schema().fields.iter().map(|f| f.name.clone()).collect();
    let list = dataset::fragments(root, Some(v)).await?;

    let mut fragments = Vec::with_capacity(list.fragments.len());
    for frag in list.fragments {
        let mut out = Vec::with_capacity(frag.files.len());
        for file in frag.files {
            let layout = files::file_layout(root, Some(v), &file.path).await?;
            let mut cells: Vec<MapCell> = Vec::new();
            for leaf in &layout.columns {
                let i = match cells.iter().position(|c| c.column == leaf.column) {
                    Some(i) => i,
                    None => {
                        cells.push(MapCell {
                            column: leaf.column.clone(),
                            bytes: 0,
                            pages: 0,
                            structures: Vec::new(),
                            compression: Vec::new(),
                        });
                        cells.len() - 1
                    }
                };
                let cell = &mut cells[i];
                cell.bytes += leaf.data_bytes;
                cell.pages += leaf.pages.len();
                let mut structures: BTreeSet<String> = cell.structures.drain(..).collect();
                let mut compression: BTreeSet<String> = cell.compression.drain(..).collect();
                for s in leaf.pages.iter().filter_map(|p| p.summary.as_ref()) {
                    structures.insert(s.structure.clone());
                    compression.extend(s.compression.iter().cloned());
                }
                cell.structures = structures.into_iter().collect();
                cell.compression = compression.into_iter().collect();
            }
            out.push(MapFile {
                path: file.path,
                bytes: file.bytes,
                cells,
            });
        }
        fragments.push(MapFragment {
            id: frag.id,
            physical_rows: frag.physical_rows,
            deleted_rows: frag.deleted_rows,
            live_rows: frag.live_rows,
            deletion: frag.deletion,
            files: out,
        });
    }
    Ok(TableMap {
        version: v,
        columns,
        fragments,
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

    #[tokio::test]
    async fn map_has_a_cell_per_fragment_and_column() {
        let dir = TempDir(std::env::temp_dir().join(format!(
            "yarimochi-map-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
        )));
        let root = dir.0.join("t.lance");
        write(&root, 0..500, WriteMode::Create).await;
        write(&root, 500..800, WriteMode::Append).await;
        let mut ds = Dataset::open(root.to_str().unwrap()).await.unwrap();
        ds.delete("id < 10").await.unwrap();

        let map = table_map(&root, None).await.unwrap();
        assert_eq!(map.version, 3);
        assert_eq!(map.columns, ["id", "label"]);
        assert_eq!(map.fragments.len(), 2);
        assert_eq!(map.fragments[0].physical_rows, Some(500));
        assert_eq!(map.fragments[0].deleted_rows, 10);
        assert!(map.fragments[0].deletion.is_some());
        assert_eq!(map.fragments[1].live_rows, Some(300));

        for frag in &map.fragments {
            assert_eq!(frag.files.len(), 1);
            let file = &frag.files[0];
            let names: Vec<_> = file.cells.iter().map(|c| c.column.as_str()).collect();
            assert_eq!(names, ["id", "label"]);
            let layout = files::file_layout(&root, None, &file.path).await.unwrap();
            for cell in &file.cells {
                let bytes: u64 = layout
                    .columns
                    .iter()
                    .filter(|c| c.column == cell.column)
                    .map(|c| c.data_bytes)
                    .sum();
                assert_eq!(cell.bytes, bytes);
                assert_eq!(cell.pages, 1);
                assert!(!cell.structures.is_empty());
            }
        }

        // An older version has only the first fragment and no deletions.
        let v1 = table_map(&root, Some(1)).await.unwrap();
        assert_eq!(v1.fragments.len(), 1);
        assert_eq!(v1.fragments[0].deleted_rows, 0);
    }
}
