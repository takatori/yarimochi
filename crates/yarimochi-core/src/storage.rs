//! Directory scan of a Lance dataset.
//!
//! A Lance dataset is one directory. This module walks it and classifies every
//! file by the top-level directory it sits in, without opening any file. It is
//! the data source for the "overview" capacity breakdown and the storage map.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::Serialize;

/// What a file is, judged from its location inside the dataset directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FileKind {
    /// `data/` — column data files.
    Data,
    /// `_indices/{uuid}/` — index files.
    Index,
    /// `_versions/` — one manifest per version.
    Manifest,
    /// `_deletions/` — deletion files (`.arrow` or `.bin`).
    Deletion,
    /// `_transactions/` — one transaction file per commit.
    Transaction,
    /// `_refs/` — tags and branches.
    Ref,
    /// `tree/` — datasets of other branches.
    Branch,
    /// Anything else.
    Other,
}

impl FileKind {
    /// All kinds, in display order.
    pub const ALL: [FileKind; 8] = [
        FileKind::Data,
        FileKind::Index,
        FileKind::Manifest,
        FileKind::Deletion,
        FileKind::Transaction,
        FileKind::Ref,
        FileKind::Branch,
        FileKind::Other,
    ];

    /// Classifies a path that is relative to the dataset root.
    pub fn from_relative_path(relative: &Path) -> Self {
        let mut components = relative.components();
        let first = components.next().and_then(|c| c.as_os_str().to_str());
        // A file directly in the root (no second component) is never one of the known kinds.
        if components.next().is_none() {
            return FileKind::Other;
        }
        match first {
            Some("data") => FileKind::Data,
            Some("_indices") => FileKind::Index,
            Some("_versions") => FileKind::Manifest,
            Some("_deletions") => FileKind::Deletion,
            Some("_transactions") => FileKind::Transaction,
            Some("_refs") => FileKind::Ref,
            Some("tree") => FileKind::Branch,
            _ => FileKind::Other,
        }
    }

    /// Stable identifier used in JSON output.
    pub fn as_str(self) -> &'static str {
        match self {
            FileKind::Data => "data",
            FileKind::Index => "index",
            FileKind::Manifest => "manifest",
            FileKind::Deletion => "deletion",
            FileKind::Transaction => "transaction",
            FileKind::Ref => "ref",
            FileKind::Branch => "branch",
            FileKind::Other => "other",
        }
    }
}

/// One file inside the dataset directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileEntry {
    /// Path relative to the dataset root, with `/` separators.
    pub path: String,
    pub size: u64,
    pub kind: FileKind,
}

/// File count and total size of one [`FileKind`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct KindSummary {
    pub kind: FileKind,
    pub files: usize,
    pub bytes: u64,
}

/// Result of [`scan`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageReport {
    pub root: PathBuf,
    /// Every regular file, sorted by path.
    pub files: Vec<FileEntry>,
    pub total_bytes: u64,
}

impl StorageReport {
    /// Totals per kind, in [`FileKind::ALL`] order. Kinds with no files are omitted.
    pub fn by_kind(&self) -> Vec<KindSummary> {
        FileKind::ALL
            .iter()
            .filter_map(|&kind| {
                let (files, bytes) = self
                    .files
                    .iter()
                    .filter(|f| f.kind == kind)
                    .fold((0usize, 0u64), |(n, b), f| (n + 1, b + f.size));
                (files > 0).then_some(KindSummary { kind, files, bytes })
            })
            .collect()
    }

    /// Serializes the report, with the per-kind totals, as JSON.
    pub fn to_json(&self) -> String {
        #[derive(Serialize)]
        struct Out<'a> {
            root: std::borrow::Cow<'a, str>,
            total_bytes: u64,
            by_kind: Vec<KindSummary>,
            files: &'a [FileEntry],
        }
        serde_json::to_string(&Out {
            root: self.root.to_string_lossy(),
            total_bytes: self.total_bytes,
            by_kind: self.by_kind(),
            files: &self.files,
        })
        .expect("storage report serializes")
    }
}

/// True if `path` looks like a Lance dataset: a directory that contains `_versions/`.
pub fn is_lance_dataset(path: &Path) -> bool {
    path.join("_versions").is_dir()
}

/// Finds the datasets a user means by `root`.
///
/// If `root` is itself a dataset it is returned alone. Otherwise `root` is treated
/// as a LanceDB database directory and its direct child datasets are returned,
/// sorted by name.
pub fn find_datasets(root: &Path) -> io::Result<Vec<PathBuf>> {
    if is_lance_dataset(root) {
        return Ok(vec![root.to_path_buf()]);
    }
    let mut found = Vec::new();
    for entry in fs::read_dir(root)? {
        let path = entry?.path();
        if path.is_dir() && is_lance_dataset(&path) {
            found.push(path);
        }
    }
    found.sort();
    Ok(found)
}

/// Walks the dataset directory at `root` and classifies every regular file.
///
/// Symbolic links are not followed. Nothing is opened or modified.
pub fn scan(root: &Path) -> io::Result<StorageReport> {
    if !root.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("not a directory: {}", root.display()),
        ));
    }
    let mut files = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let file_type = entry.file_type()?;
            let path = entry.path();
            if file_type.is_dir() {
                pending.push(path);
            } else if file_type.is_file() {
                let relative = path.strip_prefix(root).unwrap_or(&path);
                files.push(FileEntry {
                    path: relative
                        .components()
                        .map(|c| c.as_os_str().to_string_lossy())
                        .collect::<Vec<_>>()
                        .join("/"),
                    size: entry.metadata()?.len(),
                    kind: FileKind::from_relative_path(relative),
                });
            }
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let total_bytes = files.iter().map(|f| f.size).sum();
    Ok(StorageReport {
        root: root.to_path_buf(),
        files,
        total_bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    /// Creates a fake dataset directory; removed again when dropped.
    struct TempDataset(PathBuf);

    impl TempDataset {
        fn new(files: &[(&str, usize)]) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "yarimochi-test-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::SeqCst)
            ));
            for (relative, size) in files {
                let path = dir.join(relative);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(&path, vec![0u8; *size]).unwrap();
            }
            fs::create_dir_all(&dir).unwrap();
            TempDataset(dir)
        }
    }

    impl Drop for TempDataset {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn classifies_by_top_level_directory() {
        let cases = [
            ("data/a.lance", FileKind::Data),
            ("_indices/1234/index.idx", FileKind::Index),
            ("_versions/1.manifest", FileKind::Manifest),
            ("_deletions/0-1-2.arrow", FileKind::Deletion),
            ("_transactions/0-abc.txn", FileKind::Transaction),
            ("_refs/tags/v1.json", FileKind::Ref),
            ("tree/dev/data/b.lance", FileKind::Branch),
            ("notes/readme.txt", FileKind::Other),
            // A file named like a known directory, sitting in the root, is not that kind.
            ("data", FileKind::Other),
        ];
        for (path, expected) in cases {
            assert_eq!(
                FileKind::from_relative_path(Path::new(path)),
                expected,
                "{path}"
            );
        }
    }

    #[test]
    fn scan_sums_sizes_and_sorts() {
        let ds = TempDataset::new(&[
            ("data/b.lance", 300),
            ("data/a.lance", 100),
            ("_indices/u1/index.idx", 50),
            ("_indices/u1/auxiliary.idx", 70),
            ("_versions/1.manifest", 10),
        ]);
        let report = scan(&ds.0).unwrap();
        assert_eq!(report.total_bytes, 530);
        let paths: Vec<&str> = report.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            paths,
            [
                "_indices/u1/auxiliary.idx",
                "_indices/u1/index.idx",
                "_versions/1.manifest",
                "data/a.lance",
                "data/b.lance"
            ]
        );
        let by_kind = report.by_kind();
        assert_eq!(
            by_kind,
            [
                KindSummary {
                    kind: FileKind::Data,
                    files: 2,
                    bytes: 400
                },
                KindSummary {
                    kind: FileKind::Index,
                    files: 2,
                    bytes: 120
                },
                KindSummary {
                    kind: FileKind::Manifest,
                    files: 1,
                    bytes: 10
                },
            ]
        );
    }

    #[test]
    fn scan_rejects_missing_directory() {
        let err = scan(Path::new("/definitely/not/here")).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn finds_single_dataset_or_children() {
        let db = TempDataset::new(&[
            ("b.lance/_versions/1.manifest", 1),
            ("a.lance/_versions/1.manifest", 1),
            ("not_a_table/file.txt", 1),
        ]);
        let found = find_datasets(&db.0).unwrap();
        assert_eq!(found, [db.0.join("a.lance"), db.0.join("b.lance")]);
        let single = find_datasets(&db.0.join("a.lance")).unwrap();
        assert_eq!(single, [db.0.join("a.lance")]);
    }

    #[test]
    fn json_is_escaped_and_complete() {
        let ds = TempDataset::new(&[("data/we\"ird.lance", 5)]);
        let json = scan(&ds.0).unwrap().to_json();
        assert!(json.contains("\"total_bytes\":5"));
        assert!(json.contains("{\"kind\":\"data\",\"files\":1,\"bytes\":5}"));
        assert!(json.contains("\"path\":\"data/we\\\"ird.lance\""));
        assert!(json.starts_with('{') && json.ends_with('}'));
    }
}
