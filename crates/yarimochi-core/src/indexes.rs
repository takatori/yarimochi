//! One index, inside out (view 7, Index Structure).
//!
//! An index is a directory `_indices/{uuid}/` of Lance files. Each file is read
//! like a data file: its byte layout, the key-value metadata of its schema
//! (for example `lance:hnsw` holds the HNSW level offsets), and for small files
//! the rows themselves (BTree `page_lookup`, Bitmap keys, FTS token tables).
//! lance's own `index_statistics` adds per-type numbers such as IVF partition
//! sizes. Nothing here interprets the bytes of an index beyond that.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use futures::TryStreamExt;
use lance::dataset::Dataset;
use lance::deps::arrow_array::{Array, RecordBatch};
use lance::deps::arrow_schema::DataType;
use lance::deps::datafusion::arrow::util::display::{ArrayFormatter, FormatOptions};
use lance::index::DatasetIndexExt;
use lance_core::cache::LanceCache;
use lance_encoding::decoder::{DecoderPlugins, FilterExpression};
use lance_file::reader::{FileReader, FileReaderOptions};
use lance_io::scheduler::{ScanScheduler, SchedulerConfig};
use lance_io::utils::CachedFileSize;
use lance_io::ReadBatchParams;
use serde::Serialize;

use crate::dataset::{self, open, IndexInfo};
use crate::error::{Error, Result};
use crate::files::{layout_at, FileLayout};
use crate::index_figure::{self, FragLane, IxFile};
use crate::storage;

/// Files with at most this many rows are read in full and shown as a table.
pub const PREVIEW_ROWS: u64 = 64;
/// Longer cell texts and metadata values are cut to this many characters.
const MAX_TEXT: usize = 160;
const MAX_METADATA: usize = 65_536;

#[derive(Debug, Serialize)]
pub struct IndexDetail {
    pub info: IndexInfo,
    /// `index_statistics` as lance returns it, without the IVF centroids and paths.
    pub statistics: serde_json::Value,
    pub files: Vec<IndexFile>,
    /// The fragments of the version, with the indexed column's place in each.
    pub frags: Vec<FragLane>,
    /// Per-type numbers for the figure (see [`crate::index_figure`]).
    pub figure: serde_json::Value,
}

#[derive(Debug, Serialize)]
pub struct IndexFile {
    /// File name inside `_indices/{uuid}/`.
    pub name: String,
    pub uuid: String,
    pub layout: FileLayout,
    /// Schema metadata of the file, values cut to 64 KiB.
    pub metadata: BTreeMap<String, String>,
    /// The rows of a small file; `None` above [`PREVIEW_ROWS`].
    pub preview: Option<TablePreview>,
}

/// Rows as display strings. Binary cells show their length, list cells their
/// number of items, so a posting list does not flood the page.
#[derive(Debug, Serialize)]
pub struct TablePreview {
    pub columns: Vec<String>,
    pub types: Vec<String>,
    pub rows: Vec<Vec<String>>,
}

/// View 7: the index `name` of the dataset at `root`, at `version`.
pub async fn index_detail(root: &Path, version: Option<u64>, name: &str) -> Result<IndexDetail> {
    let ds = open(root, version).await?;
    let info = dataset::overview(root, version)
        .await?
        .indices
        .into_iter()
        .find(|i| i.name == name)
        .ok_or_else(|| Error::NotFound(format!("index {name}")))?;

    let statistics = match ds.index_statistics(name).await {
        Ok(s) => strip_centroids(serde_json::from_str(&s).unwrap_or(serde_json::Value::Null)),
        Err(_) => serde_json::Value::Null,
    };

    let scan = storage::scan(root)?;
    let store = ds.object_store(None).await?;
    let mut files = Vec::new();
    let mut objects = Vec::new();
    for uuid in &info.uuids {
        let prefix = format!("_indices/{uuid}/");
        for entry in scan.files.iter().filter(|f| f.path.starts_with(&prefix)) {
            let file = &entry.path[prefix.len()..];
            let object = ds.indices_dir().join(uuid.as_str()).join(file);
            let (layout, metadata) = layout_at(
                &ds,
                store.clone(),
                &object,
                &root.join(&entry.path),
                &entry.path,
                None,
            )
            .await?;
            let preview = if layout.num_rows <= PREVIEW_ROWS {
                Some(read_rows(&ds, store.clone(), &object, layout.file_size).await?)
            } else {
                None
            };
            objects.push(object.clone());
            files.push(IndexFile {
                name: file.to_string(),
                uuid: uuid.clone(),
                layout,
                metadata: metadata
                    .into_iter()
                    .map(|(k, v)| (k, cut(&v, MAX_METADATA)))
                    .collect(),
                preview,
            });
        }
    }
    let frags = index_figure::frag_lane(
        &ds,
        root,
        info.columns.first().map(String::as_str),
        &info.fragments,
    )
    .await?;
    let ids: Vec<u64> = frags.iter().map(|f| f.id).collect();
    // Only the first segment is drawn; its files come first.
    let first = info.uuids.first().cloned().unwrap_or_default();
    let ix_files: Vec<IxFile> = files
        .iter()
        .zip(objects)
        .filter(|(f, _)| f.uuid == first)
        .map(|(f, object)| IxFile {
            name: &f.name,
            object,
            layout: &f.layout,
            metadata: &f.metadata,
        })
        .collect();
    let figure = index_figure::figure(
        store.clone(),
        &info.index_type,
        &ix_files,
        &statistics,
        &ids,
    )
    .await;
    drop(ix_files);
    Ok(IndexDetail {
        info,
        statistics,
        files,
        frags,
        figure,
    })
}

/// For a nearest search that used the IVF index `name`: the centroid distances,
/// the partition of each result row, and the HNSW paths (see
/// [`index_figure::ivf_query`]). Only the first segment is read.
pub async fn ivf_for_query(
    root: &Path,
    version: Option<u64>,
    name: &str,
    query: &[f32],
    addrs: &[(u64, u64)],
    probes: usize,
) -> Result<serde_json::Value> {
    let ds = open(root, version).await?;
    let info = dataset::overview(root, version)
        .await?
        .indices
        .into_iter()
        .find(|i| i.name == name)
        .ok_or_else(|| Error::NotFound(format!("index {name}")))?;
    let statistics = match ds.index_statistics(name).await {
        Ok(s) => strip_centroids(serde_json::from_str(&s).unwrap_or(serde_json::Value::Null)),
        Err(_) => serde_json::Value::Null,
    };
    let Some(uuid) = info.uuids.first() else {
        return Ok(serde_json::Value::Null);
    };
    let store = ds.object_store(None).await?;
    let prefix = format!("_indices/{uuid}/");
    let mut owned = Vec::new();
    for entry in storage::scan(root)?
        .files
        .iter()
        .filter(|f| f.path.starts_with(&prefix))
    {
        let file = entry.path[prefix.len()..].to_string();
        let object = ds.indices_dir().join(uuid.as_str()).join(file.as_str());
        let (layout, metadata) = layout_at(
            &ds,
            store.clone(),
            &object,
            &root.join(&entry.path),
            &entry.path,
            None,
        )
        .await?;
        owned.push((
            file,
            object,
            layout,
            metadata.into_iter().collect::<BTreeMap<_, _>>(),
        ));
    }
    let files: Vec<IxFile> = owned
        .iter()
        .map(|(name, object, layout, metadata)| IxFile {
            name,
            object: object.clone(),
            layout,
            metadata,
        })
        .collect();
    index_figure::ivf_query(store, &files, &statistics, query, addrs, probes).await
}

/// Reads every row of a small Lance file.
async fn read_rows(
    _ds: &Dataset,
    store: Arc<lance_io::object_store::ObjectStore>,
    object: &object_store::path::Path,
    size: u64,
) -> Result<TablePreview> {
    let scheduler = ScanScheduler::new(store, SchedulerConfig::default_for_testing());
    let fs = scheduler
        .open_file(object, &CachedFileSize::new(size))
        .await?;
    let reader = FileReader::try_open(
        fs,
        None,
        Arc::<DecoderPlugins>::default(),
        &LanceCache::no_cache(),
        FileReaderOptions::default(),
    )
    .await?;
    let batches: Vec<RecordBatch> = reader
        .read_stream(
            ReadBatchParams::RangeFull,
            1024,
            4,
            FilterExpression::no_filter(),
        )
        .await?
        .try_collect()
        .await?;

    let schema = reader.schema();
    let columns = schema.fields.iter().map(|f| f.name.clone()).collect();
    let types = schema
        .fields
        .iter()
        .map(|f| f.data_type().to_string())
        .collect();
    let mut rows = Vec::new();
    for batch in &batches {
        for r in 0..batch.num_rows() {
            rows.push(
                batch
                    .columns()
                    .iter()
                    .map(|a| cell(a.as_ref(), r))
                    .collect(),
            );
        }
    }
    Ok(TablePreview {
        columns,
        types,
        rows,
    })
}

fn cell(array: &dyn Array, row: usize) -> String {
    if array.is_null(row) {
        return "null".to_string();
    }
    match array.data_type() {
        DataType::Binary | DataType::LargeBinary | DataType::BinaryView => {
            let data = array.to_data();
            let offsets = |w: usize| {
                let b = data.buffers()[0].as_slice();
                let at = |i: usize| -> u64 {
                    let s = &b[(data.offset() + i) * w..(data.offset() + i + 1) * w];
                    if w == 4 {
                        u32::from_le_bytes(s.try_into().unwrap()) as u64
                    } else {
                        u64::from_le_bytes(s.try_into().unwrap())
                    }
                };
                at(row + 1) - at(row)
            };
            match array.data_type() {
                DataType::Binary => format!("{} B", offsets(4)),
                DataType::LargeBinary => format!("{} B", offsets(8)),
                _ => "binary".to_string(),
            }
        }
        DataType::List(_) | DataType::LargeList(_) | DataType::FixedSizeList(_, _) => {
            let len = match array.data_type() {
                DataType::List(_) => {
                    let b = array.to_data();
                    let o = b.buffers()[0].typed_data::<i32>();
                    (o[b.offset() + row + 1] - o[b.offset() + row]) as usize
                }
                DataType::LargeList(_) => {
                    let b = array.to_data();
                    let o = b.buffers()[0].typed_data::<i64>();
                    (o[b.offset() + row + 1] - o[b.offset() + row]) as usize
                }
                DataType::FixedSizeList(_, n) => *n as usize,
                _ => 0,
            };
            format!("[{len}]")
        }
        _ => match ArrayFormatter::try_new(array, &FormatOptions::default()) {
            Ok(f) => cut(&f.value(row).to_string(), MAX_TEXT),
            Err(_) => "?".to_string(),
        },
    }
}

fn cut(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let mut t: String = s.chars().take(max).collect();
        t.push('…');
        t
    }
}

/// Drops `centroids` (one vector per partition) and `uri` (an absolute local
/// path) wherever they appear.
fn strip_centroids(v: serde_json::Value) -> serde_json::Value {
    match v {
        serde_json::Value::Object(m) => serde_json::Value::Object(
            m.into_iter()
                .filter(|(k, _)| k != "centroids" && k != "uri")
                .map(|(k, v)| (k, strip_centroids(v)))
                .collect(),
        ),
        serde_json::Value::Array(a) => {
            serde_json::Value::Array(a.into_iter().map(strip_centroids).collect())
        }
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use lance::dataset::{WriteMode, WriteParams};
    use lance::deps::arrow_array::{Int64Array, RecordBatchIterator, StringArray};
    use lance::deps::arrow_schema::{Field, Schema};
    use lance_index::scalar::ScalarIndexParams;
    use lance_index::IndexType;

    use super::*;

    struct TempDir(PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn btree_index_shows_its_files_and_page_lookup_rows() {
        let dir = TempDir(std::env::temp_dir().join(format!(
            "yarimochi-indexes-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
        )));
        let path = dir.0.join("t.lance");
        let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(Int64Array::from_iter_values(0..10_000))],
        )
        .unwrap();
        let params = WriteParams {
            mode: WriteMode::Create,
            ..Default::default()
        };
        let mut ds = Dataset::write(
            RecordBatchIterator::new([Ok(batch)], schema),
            path.to_str().unwrap(),
            Some(params),
        )
        .await
        .unwrap();
        ds.create_index(
            &["id"],
            IndexType::BTree,
            Some("id_idx".into()),
            &ScalarIndexParams::default(),
            false,
        )
        .await
        .unwrap();

        let d = index_detail(&path, None, "id_idx").await.unwrap();
        assert_eq!(d.info.index_type, "BTree");
        let lookup = d
            .files
            .iter()
            .find(|f| f.name == "page_lookup.lance")
            .expect("page_lookup.lance");
        let preview = lookup.preview.as_ref().expect("small file is previewed");
        assert!(preview.columns.iter().any(|c| c == "min"));
        assert!(!preview.rows.is_empty());
        let data = d
            .files
            .iter()
            .find(|f| f.name == "page_data.lance")
            .unwrap();
        assert_eq!(data.layout.num_rows, 10_000);
        assert!(data.preview.is_none());
        assert!(d.statistics.get("indices").is_some());

        // The figure: one page per 4,096 rows, every row counted in fragment 0.
        let pages = d.figure["pages"].as_array().expect("pages");
        assert_eq!(pages.len(), 3);
        let rows: u64 = pages.iter().map(|p| p["rows"].as_u64().unwrap()).sum();
        let in_frag0: u64 = pages.iter().map(|p| p["frags"][0].as_u64().unwrap()).sum();
        assert_eq!((rows, in_frag0), (10_000, 10_000));
        assert_eq!(d.frags.len(), 1);
        assert!(d.frags[0].indexed);
        assert!(d.frags[0].column.is_some());
    }

    #[tokio::test]
    async fn bitmap_index_counts_rows_per_key_and_fragment() {
        let dir = TempDir(std::env::temp_dir().join(format!(
            "yarimochi-bitmap-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
        )));
        let path = dir.0.join("t.lance");
        let schema = Arc::new(Schema::new(vec![Field::new("c", DataType::Utf8, false)]));
        let batch = |n: usize| {
            RecordBatch::try_new(
                schema.clone(),
                vec![Arc::new(StringArray::from_iter_values((0..n).map(|i| {
                    if i % 4 == 0 {
                        "a"
                    } else {
                        "b"
                    }
                })))],
            )
            .unwrap()
        };
        let mut ds = Dataset::write(
            RecordBatchIterator::new([Ok(batch(1000))], schema.clone()),
            path.to_str().unwrap(),
            None,
        )
        .await
        .unwrap();
        ds.append(
            RecordBatchIterator::new([Ok(batch(200))], schema.clone()),
            None,
        )
        .await
        .unwrap();
        ds.create_index(
            &["c"],
            IndexType::Bitmap,
            Some("c_idx".into()),
            &ScalarIndexParams::default(),
            false,
        )
        .await
        .unwrap();

        let d = index_detail(&path, None, "c_idx").await.unwrap();
        let rows = d.figure["rows"].as_array().expect("rows");
        let a = rows.iter().find(|r| r["key"] == "a").expect("key a");
        let cards: Vec<u64> = a["frags"]
            .as_array()
            .unwrap()
            .iter()
            .map(|g| g["card"].as_u64().unwrap())
            .collect();
        assert_eq!(cards, vec![250, 50]);
    }

    #[tokio::test]
    async fn ivf_pq_index_gives_first_rows_and_ranks_partitions_for_a_query() {
        use lance::deps::arrow_array::{FixedSizeListArray, Float32Array};
        use lance::index::vector::VectorIndexParams;
        use lance_linalg::distance::MetricType;

        let dir = TempDir(std::env::temp_dir().join(format!(
            "yarimochi-ivf-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
        )));
        let path = dir.0.join("t.lance");
        let (rows, dim) = (2_000usize, 16usize);
        // Four clusters, so the partitions are stable.
        let values: Vec<f32> = (0..rows * dim)
            .map(|k| {
                let (i, j) = (k / dim, k % dim);
                (i % 4) as f32 * 10.0 + ((i * 7_919 + j * 104_729) % 1_000) as f32 / 1_000.0
            })
            .collect();
        let item = Arc::new(Field::new("item", DataType::Float32, true));
        let schema = Arc::new(Schema::new(vec![Field::new(
            "v",
            DataType::FixedSizeList(item.clone(), dim as i32),
            false,
        )]));
        let list = FixedSizeListArray::try_new(
            item,
            dim as i32,
            Arc::new(Float32Array::from(values.clone())),
            None,
        )
        .unwrap();
        let batch = RecordBatch::try_new(schema.clone(), vec![Arc::new(list)]).unwrap();
        let mut ds = Dataset::write(
            RecordBatchIterator::new([Ok(batch)], schema),
            path.to_str().unwrap(),
            None,
        )
        .await
        .unwrap();
        ds.create_index(
            &["v"],
            IndexType::Vector,
            Some("v_idx".into()),
            &VectorIndexParams::ivf_pq(4, 8, 4, MetricType::L2, 10),
            false,
        )
        .await
        .unwrap();

        // The structure: every row in one partition, the first row of each with 4 codes.
        let d = index_detail(&path, None, "v_idx").await.unwrap();
        let pf = d.figure["pf"].as_array().expect("pf");
        let total: u64 = pf.iter().map(|r| r[0].as_u64().unwrap()).sum();
        assert_eq!(total, rows as u64);
        let first = d.figure["first"].as_array().expect("first");
        assert_eq!(first.len(), 4);
        for f in first.iter().filter(|f| !f.is_null()) {
            assert_eq!(f["code"].as_array().unwrap().len(), 4);
            assert_eq!(f["addr"][0].as_u64(), Some(0));
        }

        // A query with row 0's own vector: its partition is the nearest centroid.
        let q = &values[..dim];
        let v = ivf_for_query(&path, None, "v_idx", q, &[(0, 0)], 2)
            .await
            .unwrap();
        assert_eq!(v["dist"].as_array().unwrap().len(), 4);
        let order: Vec<u64> = v["order"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_u64().unwrap())
            .collect();
        assert_eq!(order.len(), 4);
        assert_eq!(v["res"][0].as_u64(), Some(order[0]));
    }
}
