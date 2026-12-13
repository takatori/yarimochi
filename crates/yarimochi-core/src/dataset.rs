//! Table-format views of one Lance dataset: overview, versions, version diff,
//! fragments and the annotated storage map (views 1-4 of docs/design.md).
//!
//! Every function opens the dataset read-only. API shapes were checked against
//! lance 15.0.0; see docs/api-notes.md.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;

use lance::dataset::Dataset;
use lance::index::DatasetIndexExt;
use serde::Serialize;

use crate::error::{Error, Result};
use crate::storage::{self, FileKind, KindSummary, StorageReport};

/// Version of the lance crate this build reads datasets with.
pub const LANCE_VERSION: &str = "15.0.0";

// ------------------------------------------------------------------ types

#[derive(Debug, Serialize)]
pub struct Overview {
    pub version: u64,
    pub latest_version: u64,
    pub timestamp: String,
    pub live_rows: u64,
    pub physical_rows: u64,
    pub deleted_rows: u64,
    pub fragments: usize,
    pub data_files: usize,
    pub deletion_files: usize,
    /// Number of versions in the history.
    pub versions: usize,
    pub tags: Vec<Tag>,
    pub branches: usize,
    /// Lance file format version, e.g. `2.2`.
    pub file_format: String,
    /// Library that wrote this version, e.g. `lance 15.0.0`.
    pub writer: Option<String>,
    pub storage: StorageSummary,
    pub indices: Vec<IndexInfo>,
    pub schema: Vec<FieldInfo>,
}

#[derive(Debug, Serialize)]
pub struct StorageSummary {
    pub total_bytes: u64,
    pub by_kind: Vec<KindSummary>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Tag {
    pub name: String,
    pub version: u64,
}

#[derive(Debug, Serialize)]
pub struct IndexInfo {
    pub name: String,
    /// e.g. `IVF_PQ`, `BTREE`, `INVERTED`.
    pub index_type: String,
    pub columns: Vec<String>,
    pub rows_indexed: u64,
    /// One per index segment; each is a directory under `_indices/`.
    pub uuids: Vec<String>,
    /// Fragments the index covers (union over segments). Fragments of the
    /// version that are missing here hold rows the index does not see.
    pub fragments: Vec<u64>,
    /// Fragments of this version the index does not cover.
    pub unindexed_fragments: Vec<u64>,
    /// Dataset version the index was last built or updated on (latest over segments).
    /// The commit that added the index is a later version.
    pub dataset_version: u64,
    /// When the oldest segment was created, if lance recorded it.
    pub created_at: Option<String>,
    /// Files under the index's `_indices/{uuid}/` directories, and their total size.
    pub files: usize,
    pub bytes: u64,
}

#[derive(Debug, Serialize)]
pub struct FieldInfo {
    pub id: i32,
    /// Parent field id for nested fields, `None` for top-level columns.
    pub parent: Option<i32>,
    pub name: String,
    pub data_type: String,
}

#[derive(Debug, Serialize)]
pub struct VersionList {
    pub latest: u64,
    pub versions: Vec<VersionEntry>,
}

#[derive(Debug, Serialize)]
pub struct VersionEntry {
    pub version: u64,
    pub timestamp: String,
    /// Operation recorded in the transaction file, e.g. `Append`, `Delete`.
    pub operation: Option<String>,
    pub tags: Vec<String>,
    pub live_rows: Option<u64>,
    pub fragments: Option<u64>,
    /// Data, deletion and index files referenced by this version but not the previous one.
    pub added: usize,
    /// Files referenced by the previous version but not this one.
    pub removed: usize,
}

#[derive(Debug, Serialize)]
pub struct VersionDiff {
    pub base: u64,
    pub target: u64,
    pub added: Vec<DiffFile>,
    pub removed: Vec<DiffFile>,
    pub unchanged: usize,
}

#[derive(Debug, Serialize)]
pub struct DiffFile {
    pub path: String,
    pub kind: FileKind,
    /// `None` when the file is no longer on disk (removed by cleanup).
    pub bytes: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct FragmentList {
    pub version: u64,
    pub physical_rows: u64,
    pub deleted_rows: u64,
    pub fragments: Vec<FragmentInfo>,
}

#[derive(Debug, Serialize)]
pub struct FragmentInfo {
    pub id: u64,
    pub physical_rows: Option<u64>,
    pub deleted_rows: u64,
    pub live_rows: Option<u64>,
    pub files: Vec<DataFileInfo>,
    pub deletion: Option<DeletionInfo>,
}

#[derive(Debug, Serialize)]
pub struct DataFileInfo {
    /// Path relative to the dataset root.
    pub path: String,
    pub columns: Vec<String>,
    pub field_ids: Vec<i32>,
    pub file_format: String,
    pub bytes: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct DeletionInfo {
    pub path: String,
    /// `arrow` (sparse, int32 array) or `bin` (dense, roaring bitmap).
    pub file_type: String,
    pub rows: Option<u64>,
    pub bytes: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct StorageMap {
    pub version: u64,
    pub total_bytes: u64,
    pub files: Vec<StorageFile>,
}

#[derive(Debug, Serialize)]
pub struct StorageFile {
    pub path: String,
    pub kind: FileKind,
    pub bytes: u64,
    pub fragment: Option<u64>,
    pub index: Option<String>,
    /// Whether the latest version still uses this file. Always true for
    /// manifests, transactions and refs.
    pub referenced: bool,
}

// ------------------------------------------------------------------ opening

/// Opens the dataset at `root`, at `version` or the latest one.
pub async fn open(root: &Path, version: Option<u64>) -> Result<Dataset> {
    let uri = root
        .to_str()
        .ok_or_else(|| Error::BadRequest(format!("path is not UTF-8: {}", root.display())))?;
    let ds = Dataset::open(uri).await?;
    match version {
        None => Ok(ds),
        Some(v) if v == ds.version().version => Ok(ds),
        Some(v) if v == 0 || v > ds.version().version => {
            Err(Error::NotFound(format!("version {v}")))
        }
        Some(v) => Ok(ds.checkout_version(v).await?),
    }
}

// ------------------------------------------------------------------ files a version uses

/// What a referenced file is to the version that references it.
#[derive(Debug, Clone)]
enum Role {
    Data { fragment: u64 },
    Deletion { fragment: u64 },
    Index { name: String },
}

/// The data, deletion and index files one version references, keyed by path
/// relative to the dataset root. Index files are taken from the directory scan,
/// because the manifest records index directories, not every file in them.
async fn referenced_files(ds: &Dataset, scan: &StorageReport) -> Result<BTreeMap<String, Role>> {
    let mut out = BTreeMap::new();
    for frag in ds.manifest().fragments.iter() {
        for file in &frag.files {
            out.insert(
                format!("data/{}", file.path),
                Role::Data { fragment: frag.id },
            );
            // Blob v2 sidecar files sit in a directory named after the data file.
            let key = file.path.strip_suffix(".lance").unwrap_or(&file.path);
            let prefix = format!("data/{key}/");
            for f in scan.files.iter().filter(|f| f.path.starts_with(&prefix)) {
                out.insert(f.path.clone(), Role::Data { fragment: frag.id });
            }
        }
        if let Some(del) = &frag.deletion_file {
            out.insert(
                deletion_path(frag.id, del),
                Role::Deletion { fragment: frag.id },
            );
        }
    }
    for index in ds.load_indices().await?.iter() {
        let prefix = format!("_indices/{}/", index.uuid);
        for f in scan.files.iter().filter(|f| f.path.starts_with(&prefix)) {
            out.insert(
                f.path.clone(),
                Role::Index {
                    name: index.name.clone(),
                },
            );
        }
    }
    Ok(out)
}

fn deletion_path(fragment: u64, del: &lance::table::format::DeletionFile) -> String {
    match &del.path {
        Some(p) => p.clone(),
        None => format!(
            "_deletions/{fragment}-{}-{}.{}",
            del.read_version,
            del.id,
            del.file_type.suffix()
        ),
    }
}

/// Names of the top-level columns that `field_ids` belong to, in order and
/// without repeats. A data file lists leaf fields: a `list<string>` column is
/// recorded by its child field only, so each id is walked up to its root.
fn top_level_columns(schema: &lance::datatypes::Schema, field_ids: &[i32]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for &id in field_ids {
        let Some(mut field) = schema.field_by_id(id) else {
            out.push(format!("#{id}"));
            continue;
        };
        while field.parent_id >= 0 {
            match schema.field_by_id(field.parent_id) {
                Some(parent) => field = parent,
                None => break,
            }
        }
        if !out.contains(&field.name) {
            out.push(field.name.clone());
        }
    }
    out
}

fn sizes(scan: &StorageReport) -> HashMap<&str, u64> {
    scan.files
        .iter()
        .map(|f| (f.path.as_str(), f.size))
        .collect()
}

async fn tags_by_version(ds: &Dataset) -> Result<Vec<Tag>> {
    let mut tags: Vec<Tag> = ds
        .tags()
        .list()
        .await?
        .into_iter()
        .map(|(name, t)| Tag {
            name,
            version: t.version,
        })
        .collect();
    tags.sort_by(|a, b| (a.version, &a.name).cmp(&(b.version, &b.name)));
    Ok(tags)
}

// ------------------------------------------------------------------ views

/// View 1: overview of one version.
pub async fn overview(root: &Path, version: Option<u64>) -> Result<Overview> {
    let latest = open(root, None).await?;
    let ds = open(root, version).await?;
    let scan = storage::scan(root)?;
    let m = ds.manifest();

    let physical_rows: u64 = m
        .fragments
        .iter()
        .filter_map(|f| f.physical_rows)
        .map(|n| n as u64)
        .sum();
    let deleted_rows = ds.count_deleted_rows().await? as u64;
    let schema = &m.schema;

    let mut indices = Vec::new();
    for d in ds.describe_indices(None).await? {
        let meta = d.metadata();
        let columns = meta
            .first()
            .map(|m| {
                m.fields
                    .iter()
                    .map(|&id| {
                        schema
                            .field_by_id(id)
                            .map_or(format!("#{id}"), |f| f.name.clone())
                    })
                    .collect()
            })
            .unwrap_or_default();
        let covered: BTreeSet<u64> = meta
            .iter()
            .filter_map(|m| m.fragment_bitmap.as_ref())
            .flat_map(|b| b.iter().map(u64::from))
            .collect();
        let uuids: Vec<String> = meta.iter().map(|m| m.uuid.to_string()).collect();
        let own: Vec<&storage::FileEntry> = scan
            .files
            .iter()
            .filter(|f| {
                uuids
                    .iter()
                    .any(|u| f.path.starts_with(&format!("_indices/{u}/")))
            })
            .collect();
        indices.push(IndexInfo {
            name: d.name().to_string(),
            index_type: d.index_type().to_string(),
            columns,
            rows_indexed: d.rows_indexed(),
            dataset_version: meta.iter().map(|m| m.dataset_version).max().unwrap_or(0),
            created_at: meta
                .iter()
                .filter_map(|m| m.created_at)
                .min()
                .map(|t| t.to_rfc3339()),
            files: own.len(),
            bytes: own.iter().map(|f| f.size).sum(),
            uuids,
            unindexed_fragments: m
                .fragments
                .iter()
                .map(|f| f.id)
                .filter(|id| !covered.contains(id))
                .collect(),
            fragments: covered.into_iter().collect(),
        });
    }

    Ok(Overview {
        version: m.version,
        latest_version: latest.version().version,
        timestamp: ds.version().timestamp.to_rfc3339(),
        live_rows: ds.count_rows(None).await? as u64,
        physical_rows,
        deleted_rows,
        fragments: m.fragments.len(),
        data_files: m.fragments.iter().map(|f| f.files.len()).sum(),
        deletion_files: m
            .fragments
            .iter()
            .filter(|f| f.deletion_file.is_some())
            .count(),
        versions: latest.versions().await?.len(),
        tags: tags_by_version(&latest).await?,
        branches: scan
            .files
            .iter()
            .filter(|f| f.path.starts_with("_refs/branches/"))
            .count(),
        file_format: m.data_storage_format.version.to_string(),
        writer: m
            .writer_version
            .as_ref()
            .map(|w| format!("{} {}", w.library, w.version)),
        storage: StorageSummary {
            total_bytes: scan.total_bytes,
            by_kind: scan.by_kind(),
        },
        indices,
        schema: schema
            .fields_pre_order()
            .map(|f| FieldInfo {
                id: f.id,
                parent: (f.parent_id >= 0).then_some(f.parent_id),
                name: f.name.clone(),
                data_type: f.data_type().to_string(),
            })
            .collect(),
    })
}

/// View 3: every version with its operation and how many files it added.
pub async fn versions(root: &Path) -> Result<VersionList> {
    let ds = open(root, None).await?;
    let scan = storage::scan(root)?;
    let tags = tags_by_version(&ds).await?;

    let mut out = Vec::new();
    let mut prev: BTreeSet<String> = BTreeSet::new();
    for v in ds.versions().await? {
        let at = if v.version == ds.version().version {
            ds.clone()
        } else {
            ds.checkout_version(v.version).await?
        };
        let files: BTreeSet<String> = referenced_files(&at, &scan).await?.into_keys().collect();
        let operation = ds
            .read_transaction_by_version(v.version)
            .await?
            .map(|t| t.operation.name().to_string());
        let num = |key: &str| v.metadata.get(key).and_then(|s| s.parse().ok());
        out.push(VersionEntry {
            version: v.version,
            timestamp: v.timestamp.to_rfc3339(),
            operation,
            tags: tags
                .iter()
                .filter(|t| t.version == v.version)
                .map(|t| t.name.clone())
                .collect(),
            live_rows: num("total_rows"),
            fragments: num("total_fragments"),
            added: files.difference(&prev).count(),
            removed: prev.difference(&files).count(),
        });
        prev = files;
    }
    Ok(VersionList {
        latest: ds.version().version,
        versions: out,
    })
}

/// View 3: files referenced by `target` but not `base`, and the other way round.
pub async fn diff(root: &Path, target: u64, base: u64) -> Result<VersionDiff> {
    let scan = storage::scan(root)?;
    let a = referenced_files(&open(root, Some(base)).await?, &scan).await?;
    let b = referenced_files(&open(root, Some(target)).await?, &scan).await?;
    let size = sizes(&scan);
    let entry = |p: &String| DiffFile {
        path: p.clone(),
        kind: FileKind::from_relative_path(Path::new(p)),
        bytes: size.get(p.as_str()).copied(),
    };
    Ok(VersionDiff {
        base,
        target,
        added: b
            .keys()
            .filter(|p| !a.contains_key(*p))
            .map(entry)
            .collect(),
        removed: a
            .keys()
            .filter(|p| !b.contains_key(*p))
            .map(entry)
            .collect(),
        unchanged: b.keys().filter(|p| a.contains_key(*p)).count(),
    })
}

/// View 4: fragments of one version with their data and deletion files.
pub async fn fragments(root: &Path, version: Option<u64>) -> Result<FragmentList> {
    let ds = open(root, version).await?;
    let scan = storage::scan(root)?;
    let size = sizes(&scan);
    let m = ds.manifest();

    let fragments: Vec<FragmentInfo> = m
        .fragments
        .iter()
        .map(|frag| {
            let deleted = frag
                .deletion_file
                .as_ref()
                .and_then(|d| d.num_deleted_rows)
                .unwrap_or(0) as u64;
            let physical = frag.physical_rows.map(|n| n as u64);
            FragmentInfo {
                id: frag.id,
                physical_rows: physical,
                deleted_rows: deleted,
                live_rows: physical.map(|p| p.saturating_sub(deleted)),
                files: frag
                    .files
                    .iter()
                    .map(|f| {
                        let path = format!("data/{}", f.path);
                        DataFileInfo {
                            columns: top_level_columns(&m.schema, &f.fields),
                            field_ids: f.fields.to_vec(),
                            file_format: format!(
                                "{}.{}",
                                f.file_major_version, f.file_minor_version
                            ),
                            bytes: size.get(path.as_str()).copied(),
                            path,
                        }
                    })
                    .collect(),
                deletion: frag.deletion_file.as_ref().map(|d| {
                    let path = deletion_path(frag.id, d);
                    DeletionInfo {
                        file_type: d.file_type.suffix().to_string(),
                        rows: d.num_deleted_rows.map(|n| n as u64),
                        bytes: size.get(path.as_str()).copied(),
                        path,
                    }
                }),
            }
        })
        .collect();

    Ok(FragmentList {
        version: m.version,
        physical_rows: fragments.iter().filter_map(|f| f.physical_rows).sum(),
        deleted_rows: fragments.iter().map(|f| f.deleted_rows).sum(),
        fragments,
    })
}

/// View 2: every file on disk, with the fragment or index it belongs to in the
/// latest version.
pub async fn storage_map(root: &Path) -> Result<StorageMap> {
    let ds = open(root, None).await?;
    let scan = storage::scan(root)?;
    let refs = referenced_files(&ds, &scan).await?;
    let files = scan
        .files
        .iter()
        .map(|f| {
            let role = refs.get(&f.path);
            StorageFile {
                path: f.path.clone(),
                kind: f.kind,
                bytes: f.size,
                fragment: match role {
                    Some(Role::Data { fragment } | Role::Deletion { fragment }) => Some(*fragment),
                    _ => None,
                },
                index: match role {
                    Some(Role::Index { name }) => Some(name.clone()),
                    _ => None,
                },
                referenced: role.is_some()
                    || !matches!(
                        f.kind,
                        FileKind::Data | FileKind::Deletion | FileKind::Index
                    ),
            }
        })
        .collect();
    Ok(StorageMap {
        version: ds.version().version,
        total_bytes: scan.total_bytes,
        files,
    })
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::Arc;

    use lance::dataset::{WriteMode, WriteParams};
    use lance::deps::arrow_array::{Int64Array, RecordBatch, RecordBatchIterator};
    use lance::deps::arrow_schema::{DataType, Field, Schema};

    use super::*;

    /// A dataset in a fresh temporary directory, removed on drop.
    struct TempDir(PathBuf);

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp_dir(name: &str) -> TempDir {
        let dir = std::env::temp_dir().join(format!(
            "yarimochi-dataset-{name}-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
        ));
        TempDir(dir)
    }

    async fn write(path: &Path, ids: std::ops::Range<i64>, mode: WriteMode) {
        let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(Int64Array::from_iter_values(ids))],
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

    /// v1: create 100 rows, v2: append 50 rows, v3: delete 10 rows of fragment 0.
    async fn sample(name: &str) -> TempDir {
        let dir = temp_dir(name);
        let path = dir.0.join("t.lance");
        write(&path, 0..100, WriteMode::Create).await;
        write(&path, 100..150, WriteMode::Append).await;
        let mut ds = Dataset::open(path.to_str().unwrap()).await.unwrap();
        ds.delete("id < 10").await.unwrap();
        dir
    }

    #[tokio::test]
    async fn versions_record_operations_and_new_files() {
        let dir = sample("versions").await;
        let list = versions(&dir.0.join("t.lance")).await.unwrap();
        assert_eq!(list.latest, 3);
        let ops: Vec<_> = list
            .versions
            .iter()
            .map(|v| v.operation.as_deref())
            .collect();
        assert_eq!(ops, [Some("Overwrite"), Some("Append"), Some("Delete")]);
        let added: Vec<_> = list.versions.iter().map(|v| v.added).collect();
        // One data file, one more data file, then one deletion file.
        assert_eq!(added, [1, 1, 1]);
        assert_eq!(list.versions[2].live_rows, Some(140));
    }

    #[tokio::test]
    async fn diff_lists_the_deletion_file() {
        let dir = sample("diff").await;
        let d = diff(&dir.0.join("t.lance"), 3, 2).await.unwrap();
        assert_eq!(d.added.len(), 1);
        assert_eq!(d.added[0].kind, FileKind::Deletion);
        assert!(d.added[0].bytes.is_some(), "deletion file exists on disk");
        assert!(d.removed.is_empty());
        assert_eq!(d.unchanged, 2);
    }

    #[tokio::test]
    async fn fragments_and_overview_agree() {
        let dir = sample("fragments").await;
        let path = dir.0.join("t.lance");
        let f = fragments(&path, None).await.unwrap();
        assert_eq!(f.fragments.len(), 2);
        assert_eq!(f.fragments[0].deleted_rows, 10);
        assert_eq!(f.fragments[0].live_rows, Some(90));
        assert_eq!(f.fragments[0].files[0].columns, ["id"]);
        assert!(f.fragments[0].deletion.as_ref().unwrap().bytes.is_some());

        let o = overview(&path, None).await.unwrap();
        assert_eq!(
            (o.live_rows, o.physical_rows, o.deleted_rows),
            (140, 150, 10)
        );
        assert_eq!((o.fragments, o.data_files, o.deletion_files), (2, 2, 1));

        // An older version reads its own state.
        let v2 = fragments(&path, Some(2)).await.unwrap();
        assert_eq!(v2.deleted_rows, 0);
        assert!(matches!(
            overview(&path, Some(9)).await,
            Err(Error::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn index_coverage_shows_unindexed_fragments() {
        use lance_index::scalar::ScalarIndexParams;
        use lance_index::IndexType;

        let dir = sample("coverage").await;
        let path = dir.0.join("t.lance");
        let mut ds = Dataset::open(path.to_str().unwrap()).await.unwrap();
        ds.create_index(
            &["id"],
            IndexType::BTree,
            None,
            &ScalarIndexParams::default(),
            false,
        )
        .await
        .unwrap();
        // Rows appended after the index lands in a fragment the index does not cover.
        write(&path, 150..170, WriteMode::Append).await;

        let o = overview(&path, None).await.unwrap();
        let index = &o.indices[0];
        assert_eq!(index.columns, ["id"]);
        assert_eq!(index.fragments, [0, 1]);
        assert_eq!(index.unindexed_fragments, [2]);
        // Built on version 3 (after the delete) and committed as version 4.
        assert_eq!(index.dataset_version, 3);
        assert!(index.files > 0 && index.bytes > 0);
    }

    #[tokio::test]
    async fn storage_map_marks_fragments() {
        let dir = sample("storage").await;
        let map = storage_map(&dir.0.join("t.lance")).await.unwrap();
        let data: Vec<_> = map
            .files
            .iter()
            .filter(|f| f.kind == FileKind::Data)
            .collect();
        assert_eq!(data.len(), 2);
        assert!(data.iter().all(|f| f.referenced && f.fragment.is_some()));
    }
}
