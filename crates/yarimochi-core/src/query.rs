//! A query, run once with every read recorded (view 8, Query).
//!
//! The dataset is opened with an object store wrapper (lance-io's `IOTracker`)
//! so that each read lance makes is kept in order with its path and byte range.
//! The query runs through `Scanner::analyze_plan`, which executes the plan and
//! returns it with per-node metrics, so the plan and the reads come from the
//! same execution. Each read is then labelled with what it hits in the file
//! (column, page, buffer, or a section such as the footer) and assigned to a
//! plan node. Lance does not say which node made a read: the assignment is an
//! estimate from the kind of file, the index and the column.
//!
//! Queries are written as
//!
//! - a SQL filter: `id = 60000`, `category = 'cat_6' AND price > 10`
//! - full-text search: `text MATCH 'compact' LIMIT 5`
//! - vector search with an existing row's vector:
//!   `nearest(embedding, row(id = 60000), k = 5, nprobes = 3)`

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use futures::TryStreamExt;
use lance::dataset::builder::DatasetBuilder;
use lance::dataset::scanner::Scanner;
use lance::dataset::{Dataset, ReadParams};
use lance::deps::arrow_array::cast::AsArray;
use lance::deps::arrow_array::types::UInt64Type;
use lance::deps::arrow_array::{ArrayRef, RecordBatch};
use lance::index::DatasetIndexExt;
use lance_index::scalar::FullTextSearchQuery;
use lance_io::object_store::ObjectStoreParams;
use lance_io::utils::tracking_store::{IOTracker, IoRequestRecord};
use serde::Serialize;

use crate::error::{Error, Result};
use crate::files::{layout_at, FileLayout};

#[derive(Debug, Serialize)]
pub struct QueryRun {
    pub query: String,
    /// `filter`, `fts` or `nearest`.
    pub kind: &'static str,
    pub version: u64,
    /// Rows the query returned (the root node's `output_rows`).
    pub rows: Option<u64>,
    pub plan: Vec<PlanNode>,
    /// `analyze_plan` as lance returns it.
    pub plan_text: String,
    pub reads: Vec<Read>,
    pub files: Vec<ReadFile>,
    /// Row addresses of the result, from a second run of the same query.
    pub results: Results,
    /// The index the plan uses, if any.
    pub index: Option<String>,
}

#[derive(Debug, Default, Serialize)]
pub struct Results {
    /// (fragment, offset) of the first rows, in result order.
    pub addrs: Vec<(u64, u64)>,
    /// Result rows per fragment.
    pub per_fragment: Vec<(u64, u64)>,
    pub total: u64,
}

#[derive(Debug, Serialize)]
pub struct PlanNode {
    pub id: usize,
    pub parent: Option<usize>,
    /// 0 for the root.
    pub depth: usize,
    /// Position in data-flow order: children before their parent.
    pub step: usize,
    pub name: String,
    pub args: String,
    pub metrics: Vec<(String, String)>,
}

#[derive(Debug, Serialize)]
pub struct Read {
    /// Order of the read, from 0.
    pub n: usize,
    /// `open` (manifest and friends), `prep` (finding the row for `row(...)`)
    /// or `query`.
    pub stage: &'static str,
    pub method: &'static str,
    /// Index into [`QueryRun::files`].
    pub file: usize,
    pub start: Option<u64>,
    pub end: Option<u64>,
    /// What the range hits, e.g. `id · page 0 · miniblock_data` or `footer`.
    pub what: String,
    /// The plan node the read is assigned to (an estimate), `None` outside the plan.
    pub node: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct ReadFile {
    /// Relative to the dataset root.
    pub path: String,
    /// `data`, `index`, `manifest`, `deletion` or `other`.
    pub kind: &'static str,
    pub size: Option<u64>,
    pub fragment: Option<u64>,
    /// The index this file belongs to.
    pub index: Option<String>,
    /// The byte layout as segments, for a Lance file.
    pub segs: Vec<Seg>,
}

/// A run of bytes in a file: a page buffer, a global buffer or the metadata at the end.
#[derive(Debug, Serialize)]
pub struct Seg {
    /// Field, or `global buffer N`, or `metadata`.
    pub n: String,
    /// Group: field and page.
    pub g: String,
    /// Role of the buffer, e.g. `miniblock_data`.
    pub r: String,
    pub p: u64,
    pub b: u64,
    /// `col`, `gbuf` or `meta`.
    pub k: &'static str,
}

/// Results shown at most.
const MAX_ADDRS: usize = 20;
/// Rows of the second run read at most.
const MAX_RESULT_ROWS: i64 = 100_000;

enum Parsed {
    Filter(String),
    Fts {
        column: String,
        terms: String,
        limit: Option<i64>,
    },
    Nearest {
        column: String,
        row: String,
        k: usize,
        nprobes: Option<usize>,
    },
}

/// View 8: runs `query` on the dataset at `root`, at `version`, once.
pub async fn run(root: &Path, version: Option<u64>, query: &str) -> Result<QueryRun> {
    let parsed = parse(query)?;
    let uri = root
        .to_str()
        .ok_or_else(|| Error::BadRequest(format!("path is not UTF-8: {}", root.display())))?;
    let tracker = Arc::new(IOTracker::default());
    let mut builder = DatasetBuilder::from_uri(uri).with_read_params(ReadParams {
        store_options: Some(ObjectStoreParams {
            object_store_wrapper: Some(tracker.clone()),
            ..Default::default()
        }),
        ..Default::default()
    });
    if let Some(v) = version {
        builder = builder.with_version(v);
    }
    let ds = builder.load().await?;
    let opened = tracker.incremental_stats().requests;

    // The row whose vector a nearest search uses.
    let mut prep = Vec::new();
    let query_vector = if let Parsed::Nearest { column, row, .. } = &parsed {
        let mut s = ds.scan();
        s.filter(row)?
            .project(&[column.as_str()])?
            .limit(Some(1), None)?;
        let batches: Vec<RecordBatch> = s.try_into_stream().await?.try_collect().await?;
        prep = tracker.incremental_stats().requests;
        let col = batches
            .iter()
            .find(|b| b.num_rows() > 0)
            .ok_or_else(|| Error::BadRequest(format!("no row matches row({row})")))?
            .column(0)
            .clone();
        let list = col
            .as_fixed_size_list_opt()
            .ok_or_else(|| Error::BadRequest(format!("{column} is not a vector column")))?;
        Some(list.value(0))
    } else {
        None
    };

    let first_column = ds
        .schema()
        .fields
        .iter()
        .find(|f| f.name == "id")
        .or_else(|| ds.schema().fields.first())
        .map(|f| f.name.clone())
        .unwrap_or_default();
    let scan = build_scan(&ds, &parsed, &first_column, query_vector.as_ref(), false)?;
    let kind = match &parsed {
        Parsed::Filter(_) => "filter",
        Parsed::Fts { .. } => "fts",
        Parsed::Nearest { .. } => "nearest",
    };
    let plan_text = scan.analyze_plan().await?;
    let ran = tracker.incremental_stats().requests;

    let plan = parse_plan(&plan_text);
    let rows = plan
        .iter()
        .find(|n| n.parent.is_none())
        .and_then(|n| n.metrics.iter().find(|(k, _)| k == "output_rows"))
        .and_then(|(_, v)| parse_count(v));

    let mut files = Files::new(root, &ds).await?;
    let mut reads = Vec::new();
    for (stage, list) in [("open", opened), ("prep", prep), ("query", ran)] {
        for r in list {
            let n = reads.len();
            reads.push(files.read(n, stage, &r, &plan).await?);
        }
    }
    // The index the plan names; every data file and that index's files are
    // listed too, so the figure shows what was not read as well.
    // Full-text nodes do not print the index name: then the index whose files
    // the query stage read.
    let index = files
        .uuids
        .values()
        .find(|name| plan.iter().any(|n| n.args.contains(name.as_str())))
        .cloned()
        .or_else(|| {
            reads
                .iter()
                .filter(|r| r.stage == "query")
                .find_map(|r| files.list[r.file].index.clone())
        });
    let mut rels: Vec<String> = ds
        .manifest()
        .fragments
        .iter()
        .flat_map(|f| f.files.iter().map(|d| format!("data/{}", d.path)))
        .collect();
    if let Some(name) = &index {
        let uuids: Vec<String> = files
            .uuids
            .iter()
            .filter(|(_, n)| *n == name)
            .map(|(u, _)| u.clone())
            .collect();
        for u in uuids {
            if let Ok(dir) = std::fs::read_dir(files.root.join("_indices").join(&u)) {
                let mut names: Vec<String> = dir
                    .filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect();
                names.sort();
                rels.extend(names.into_iter().map(|n| format!("_indices/{u}/{n}")));
            }
        }
    }
    for rel in rels {
        files.file(&rel);
    }
    for i in 0..files.list.len() {
        let segs = files.layout(i).await.map(segments).unwrap_or_default();
        files.list[i].segs = segs;
    }

    let results = results(&ds, &parsed, &first_column, query_vector.as_ref())
        .await
        .unwrap_or_default();
    Ok(QueryRun {
        query: query.trim().to_string(),
        kind,
        version: ds.version().version,
        rows,
        plan,
        plan_text,
        reads,
        files: files.list,
        results,
        index,
    })
}

fn build_scan(
    ds: &Dataset,
    parsed: &Parsed,
    first_column: &str,
    query_vector: Option<&ArrayRef>,
    with_addr: bool,
) -> Result<Scanner> {
    let mut scan = ds.scan();
    scan.project(&[first_column])?;
    if with_addr {
        scan.with_row_address();
    }
    match parsed {
        Parsed::Filter(f) => {
            scan.filter(f)?;
        }
        Parsed::Fts {
            column,
            terms,
            limit,
        } => {
            scan.full_text_search(
                FullTextSearchQuery::new(terms.clone())
                    .with_column(column.clone())
                    .map_err(Error::from)?,
            )?;
            if let Some(n) = limit {
                scan.limit(Some(*n), None)?;
            }
        }
        Parsed::Nearest {
            column, k, nprobes, ..
        } => {
            let q = query_vector.expect("set for nearest");
            scan.nearest(column, q.as_ref(), *k)?;
            if let Some(n) = nprobes {
                scan.nprobes(*n);
            }
        }
    }
    Ok(scan)
}

/// Runs the query again with `_rowaddr`, to say which rows came back.
async fn results(
    ds: &Dataset,
    parsed: &Parsed,
    first_column: &str,
    query_vector: Option<&ArrayRef>,
) -> Result<Results> {
    let mut scan = build_scan(ds, parsed, first_column, query_vector, true)?;
    if matches!(parsed, Parsed::Filter(_)) {
        scan.limit(Some(MAX_RESULT_ROWS), None)?;
    }
    let batches: Vec<RecordBatch> = scan.try_into_stream().await?.try_collect().await?;
    let mut out = Results::default();
    let mut per: std::collections::BTreeMap<u64, u64> = Default::default();
    for b in &batches {
        let Some(a) = b
            .column_by_name("_rowaddr")
            .and_then(|a| a.as_primitive_opt::<UInt64Type>())
        else {
            continue;
        };
        for &v in a.values().iter() {
            let (f, o) = (v >> 32, v & 0xffff_ffff);
            if out.addrs.len() < MAX_ADDRS {
                out.addrs.push((f, o));
            }
            *per.entry(f).or_default() += 1;
            out.total += 1;
        }
    }
    out.per_fragment = per.into_iter().collect();
    Ok(out)
}

/// A file's layout as a flat list of byte runs, in file order.
fn segments(l: &FileLayout) -> Vec<Seg> {
    let mut out = Vec::new();
    for (i, g) in l.global_buffers.iter().enumerate() {
        out.push(Seg {
            n: format!("global buffer {i}"),
            g: format!("global buffer {i}"),
            r: "global buffer".into(),
            p: g.position,
            b: g.size,
            k: "gbuf",
        });
    }
    for c in &l.columns {
        for p in &c.pages {
            for b in &p.buffers {
                out.push(Seg {
                    n: c.field.clone(),
                    g: format!("{} · page {}", c.field, p.index),
                    r: b.role.into(),
                    p: b.position,
                    b: b.size,
                    k: "col",
                });
            }
        }
    }
    let tail = l.footer.column_meta_start;
    if tail < l.file_size {
        out.push(Seg {
            n: "metadata".into(),
            g: "metadata".into(),
            r: "column metadata … footer".into(),
            p: tail,
            b: l.file_size - tail,
            k: "meta",
        });
    }
    out.sort_by_key(|s| s.p);
    out
}

// ------------------------------------------------------------------ parsing

fn parse(q: &str) -> Result<Parsed> {
    let q = q.trim();
    if q.is_empty() {
        return Err(Error::BadRequest("empty query".into()));
    }
    let lower = q.to_ascii_lowercase();
    if lower.starts_with("nearest(") && q.ends_with(')') {
        let inner = &q["nearest(".len()..q.len() - 1];
        let parts = split_top(inner);
        let column = parts
            .first()
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let row = parts
            .get(1)
            .map(|s| s.trim())
            .and_then(|s| s.strip_prefix("row(").and_then(|s| s.strip_suffix(')')))
            .ok_or_else(|| {
                Error::BadRequest("write nearest(column, row(condition), k = 5)".into())
            })?
            .to_string();
        let mut k = 10;
        let mut nprobes = None;
        for p in parts.iter().skip(2) {
            let (key, value) = p.split_once('=').unwrap_or(("", ""));
            let value: usize = value
                .trim()
                .parse()
                .map_err(|_| Error::BadRequest(format!("not a number: {p}")))?;
            match key.trim() {
                "k" => k = value,
                "nprobes" => nprobes = Some(value),
                other => return Err(Error::BadRequest(format!("unknown option {other}"))),
            }
        }
        return Ok(Parsed::Nearest {
            column,
            row,
            k,
            nprobes,
        });
    }
    if let Some(at) = lower.find(" match ") {
        let column = q[..at].trim().to_string();
        let rest = q[at + " match ".len()..].trim();
        let (terms, limit) = match rest.to_ascii_lowercase().rfind(" limit ") {
            Some(i) => (
                rest[..i].trim(),
                Some(
                    rest[i + " limit ".len()..]
                        .trim()
                        .parse::<i64>()
                        .map_err(|_| {
                            Error::BadRequest(format!("not a number: {}", &rest[i + 7..]))
                        })?,
                ),
            ),
            None => (rest, None),
        };
        let terms = terms.trim_matches(|c| c == '\'' || c == '"').to_string();
        return Ok(Parsed::Fts {
            column,
            terms,
            limit,
        });
    }
    Ok(Parsed::Filter(q.to_string()))
}

/// Splits on commas that are not inside parentheses or quotes.
fn split_top(s: &str) -> Vec<String> {
    let (mut out, mut cur, mut depth, mut quote) = (Vec::new(), String::new(), 0i32, None);
    for c in s.chars() {
        match (c, quote) {
            ('\'' | '"', None) => quote = Some(c),
            (c, Some(q)) if c == q => quote = None,
            ('(', None) => depth += 1,
            (')', None) => depth -= 1,
            (',', None) if depth == 0 => {
                out.push(std::mem::take(&mut cur));
                continue;
            }
            _ => {}
        }
        cur.push(c);
    }
    out.push(cur);
    out
}

/// `analyze_plan` prints one node per line, indented two spaces per level:
/// `Name: args, metrics=[output_rows=5, elapsed_compute=1ms, ...]`.
fn parse_plan(text: &str) -> Vec<PlanNode> {
    let mut nodes: Vec<PlanNode> = Vec::new();
    let mut stack: Vec<(usize, usize)> = Vec::new(); // (depth, id)
    for line in text.lines() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() {
            continue;
        }
        let depth = (line.len() - trimmed.len()) / 2;
        let (name, rest) = trimmed.split_once(':').unwrap_or((trimmed, ""));
        if name.contains(' ') {
            continue; // not a node line
        }
        let (args, metrics) = match rest.rfind("metrics=[") {
            Some(i) => (
                rest[..i].trim().trim_end_matches(',').trim().to_string(),
                rest[i + "metrics=[".len()..]
                    .trim_end()
                    .trim_end_matches(']')
                    .split(", ")
                    .filter_map(|m| m.split_once('='))
                    .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
                    .collect(),
            ),
            None => (rest.trim().to_string(), Vec::new()),
        };
        // `uri=` is the absolute path of the dataset: not useful, and private.
        let args = match args.find("uri=") {
            Some(i) => {
                let end = args[i..].find(", ").map_or(args.len(), |j| i + j + 2);
                format!("{}{}", &args[..i], &args[end..])
                    .trim_end_matches(", ")
                    .to_string()
            }
            None => args,
        };
        while stack.last().is_some_and(|&(d, _)| d >= depth) {
            stack.pop();
        }
        let id = nodes.len();
        nodes.push(PlanNode {
            id,
            parent: stack.last().map(|&(_, p)| p),
            depth,
            step: 0,
            name: name.to_string(),
            args,
            metrics,
        });
        stack.push((depth, id));
    }
    // Data-flow order: a post-order walk, children before parents.
    fn visit(id: usize, nodes: &mut Vec<PlanNode>, next: &mut usize) {
        let children: Vec<usize> = nodes
            .iter()
            .filter(|n| n.parent == Some(id))
            .map(|n| n.id)
            .collect();
        for c in children {
            visit(c, nodes, next);
        }
        nodes[id].step = *next;
        *next += 1;
    }
    let mut next = 0;
    let roots: Vec<usize> = nodes
        .iter()
        .filter(|n| n.parent.is_none())
        .map(|n| n.id)
        .collect();
    for r in roots {
        visit(r, &mut nodes, &mut next);
    }
    nodes
}

/// `5`, `5.20 K`, `1.2M` → a count.
fn parse_count(v: &str) -> Option<u64> {
    let v = v.trim();
    let (num, mult) = match v.chars().last()? {
        'K' => (&v[..v.len() - 1], 1e3),
        'M' => (&v[..v.len() - 1], 1e6),
        'B' => (&v[..v.len() - 1], 1e9),
        _ => (v, 1.0),
    };
    num.trim()
        .parse::<f64>()
        .ok()
        .map(|n| (n * mult).round() as u64)
}

// ------------------------------------------------------------------ files and reads

struct Files<'a> {
    /// The dataset root as an absolute path: object store paths are absolute.
    root: std::path::PathBuf,
    ds: &'a Dataset,
    /// Data file path → fragment.
    data: HashMap<String, u64>,
    /// Index uuid → index name.
    uuids: HashMap<String, String>,
    list: Vec<ReadFile>,
    by_path: HashMap<String, usize>,
    layouts: HashMap<usize, Option<FileLayout>>,
}

impl<'a> Files<'a> {
    async fn new(root: &Path, ds: &'a Dataset) -> Result<Self> {
        let root = std::fs::canonicalize(root)?;
        let mut data = HashMap::new();
        for frag in ds.manifest().fragments.iter() {
            for f in &frag.files {
                data.insert(format!("data/{}", f.path), frag.id);
            }
        }
        let mut uuids = HashMap::new();
        for d in ds.describe_indices(None).await? {
            for m in d.metadata() {
                uuids.insert(m.uuid.to_string(), d.name().to_string());
            }
        }
        Ok(Self {
            root,
            ds,
            data,
            uuids,
            list: Vec::new(),
            by_path: HashMap::new(),
            layouts: HashMap::new(),
        })
    }

    fn relative(&self, object_path: &str) -> String {
        let root = self.root.to_string_lossy();
        let root = root.trim_start_matches('/');
        object_path
            .strip_prefix(root)
            .map(|p| p.trim_start_matches('/').to_string())
            .unwrap_or_else(|| object_path.to_string())
    }

    fn file(&mut self, rel: &str) -> usize {
        if let Some(&i) = self.by_path.get(rel) {
            return i;
        }
        let (kind, index) = if self.data.contains_key(rel) {
            ("data", None)
        } else if let Some(rest) = rel.strip_prefix("_indices/") {
            let uuid = rest.split('/').next().unwrap_or("");
            ("index", self.uuids.get(uuid).cloned())
        } else if rel.starts_with("_versions/") {
            ("manifest", None)
        } else if rel.starts_with("_deletions/") {
            ("deletion", None)
        } else {
            ("other", None)
        };
        let fragment = self.data.get(rel).copied().or_else(|| {
            rel.strip_prefix("_deletions/")
                .and_then(|r| r.split('-').next())
                .and_then(|f| f.parse().ok())
        });
        let size = std::fs::metadata(self.root.join(rel)).ok().map(|m| m.len());
        let i = self.list.len();
        self.list.push(ReadFile {
            path: rel.to_string(),
            kind,
            size,
            fragment,
            index,
            segs: Vec::new(),
        });
        self.by_path.insert(rel.to_string(), i);
        i
    }

    async fn layout(&mut self, i: usize) -> Option<&FileLayout> {
        if !self.layouts.contains_key(&i) {
            let f = &self.list[i];
            let rel = f.path.clone();
            let layout = if (f.kind == "data" || f.kind == "index") && rel.ends_with(".lance")
                || rel.ends_with(".idx")
            {
                let store = self.ds.object_store(None).await.ok();
                let object = object_store::path::Path::parse(
                    self.root
                        .join(&rel)
                        .to_string_lossy()
                        .trim_start_matches('/'),
                )
                .ok();
                match (store, object) {
                    (Some(store), Some(object)) => layout_at(
                        self.ds,
                        store,
                        &object,
                        &self.root.join(&rel),
                        &rel,
                        f.fragment,
                    )
                    .await
                    .ok()
                    .map(|(l, _)| l),
                    _ => None,
                }
            } else {
                None
            };
            self.layouts.insert(i, layout);
        }
        self.layouts.get(&i).and_then(|l| l.as_ref())
    }

    async fn read(
        &mut self,
        n: usize,
        stage: &'static str,
        r: &IoRequestRecord,
        plan: &[PlanNode],
    ) -> Result<Read> {
        let rel = self.relative(r.path.as_ref());
        let file = self.file(&rel);
        let (start, end) = r
            .range
            .as_ref()
            .map_or((None, None), |x| (Some(x.start), Some(x.end)));
        let kind = self.list[file].kind;
        let index = self.list[file].index.clone();
        let size = self.list[file].size;
        let whole = start == Some(0) && end.is_some() && end >= size;
        let (what, column, in_global) = match start {
            Some(_) if whole => ("whole file".to_string(), None, false),
            Some(s) => match self.layout(file).await {
                Some(l) => describe(l, s),
                None => (kind.to_string(), None, false),
            },
            None => ("size".to_string(), None, false),
        };
        let node = if stage == "query" {
            assign(
                plan,
                kind,
                index.as_deref(),
                &rel,
                column.as_deref(),
                in_global,
            )
        } else {
            None
        };
        Ok(Read {
            n,
            stage,
            method: r.method,
            file,
            start,
            end,
            what,
            node,
        })
    }
}

/// What the byte at `pos` belongs to: (label, column, inside a global buffer).
fn describe(l: &FileLayout, pos: u64) -> (String, Option<String>, bool) {
    // Global buffers first: lance may place them among the data pages (an IVF
    // index.idx keeps its centroids in one, at the start of the file).
    for (i, g) in l.global_buffers.iter().enumerate() {
        if pos >= g.position && pos < g.position + g.size.max(1) {
            return (format!("global buffer {i}"), None, true);
        }
    }
    for c in &l.columns {
        for p in &c.pages {
            for b in &p.buffers {
                if pos >= b.position && pos < b.position + b.size.max(1) {
                    return (
                        format!("{} · page {} · {}", c.field, p.index, b.role),
                        Some(c.column.clone()),
                        false,
                    );
                }
            }
        }
    }
    for s in &l.sections {
        if pos >= s.position && pos < s.position + s.size.max(1) {
            let label = if s.position + s.size == l.file_size && s.kind != "footer" {
                format!("{} … footer", s.kind)
            } else {
                s.kind.to_string()
            };
            return (label, None, s.kind == "global_buffers");
        }
    }
    ("file".to_string(), None, false)
}

/// The plan node a read most likely belongs to. An estimate: lance does not
/// tag reads with the node that made them.
fn assign(
    plan: &[PlanNode],
    kind: &str,
    index: Option<&str>,
    rel: &str,
    column: Option<&str>,
    in_global: bool,
) -> Option<usize> {
    let named = |n: &PlanNode, s: &str| n.args.contains(s);
    let pick =
        |pred: &dyn Fn(&PlanNode) -> bool| plan.iter().filter(|n| pred(n)).map(|n| n.id).next();
    let is_scan = |n: &PlanNode| {
        [
            "LanceRead",
            "LanceScan",
            "Take",
            "FilteredRead",
            "LanceFilteredRead",
        ]
        .iter()
        .any(|s| n.name.contains(s))
    };
    match kind {
        "index" => {
            let uuid = rel
                .strip_prefix("_indices/")
                .and_then(|r| r.split('/').next())
                .unwrap_or("");
            let owners: Vec<&PlanNode> = plan
                .iter()
                .filter(|n| {
                    index.is_some_and(|i| named(n, i)) || (!uuid.is_empty() && named(n, uuid))
                })
                .collect();
            let ivf = owners.iter().find(|n| n.name.contains("IvfPartition"));
            let sub = owners.iter().find(|n| n.name.contains("SubIndex"));
            match (ivf, sub) {
                (Some(p), Some(s)) => Some(if in_global { p.id } else { s.id }),
                _ => owners.first().map(|n| n.id).or_else(|| {
                    pick(&|n: &PlanNode| {
                        n.name.contains("Index")
                            || n.name.contains("ANN")
                            || n.name.contains("Match")
                    })
                }),
            }
        }
        "deletion" => pick(&is_scan),
        "data" => column
            .and_then(|c| pick(&|n: &PlanNode| is_scan(n) && named(n, c)))
            .or_else(|| pick(&is_scan)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_three_forms() {
        assert!(matches!(parse("id = 1").unwrap(), Parsed::Filter(_)));
        match parse("text MATCH 'compact' LIMIT 5").unwrap() {
            Parsed::Fts {
                column,
                terms,
                limit,
            } => {
                assert_eq!(
                    (column.as_str(), terms.as_str(), limit),
                    ("text", "compact", Some(5))
                );
            }
            _ => panic!("fts"),
        }
        match parse("nearest(embedding, row(id = 60000), k = 5, nprobes = 3)").unwrap() {
            Parsed::Nearest {
                column,
                row,
                k,
                nprobes,
            } => {
                assert_eq!(
                    (column.as_str(), row.as_str(), k, nprobes),
                    ("embedding", "id = 60000", 5, Some(3))
                );
            }
            _ => panic!("nearest"),
        }
    }

    #[test]
    fn plan_lines_become_a_tree_in_data_flow_order() {
        let text = "ProjectionExec: expr=[id], metrics=[output_rows=1, elapsed_compute=1ms]\n  LanceRead: projection=[id], metrics=[output_rows=1]\n    ScalarIndexQuery: query=[id = 1]@id_idx, metrics=[output_rows=1]\n";
        let plan = parse_plan(text);
        assert_eq!(plan.len(), 3);
        assert_eq!(plan[2].parent, Some(1));
        assert_eq!(plan.iter().map(|n| n.step).collect::<Vec<_>>(), [2, 1, 0]);
        assert_eq!(
            plan[0].metrics[0],
            ("output_rows".to_string(), "1".to_string())
        );
        assert_eq!(parse_count("5.20 K"), Some(5200));
    }
}
