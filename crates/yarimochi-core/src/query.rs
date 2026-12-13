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
//! - vector search with a text, embedded by the model the column names
//!   (see [`crate::embed`]): `nearest(vec, text('日本で一番高い山は？'), k = 10)`
//! - hybrid search, a vector search and a full-text search run one after the
//!   other and fused by reciprocal rank (RRF), as LanceDB's default reranker
//!   does: `hybrid(vec, text, '日本で一番高い山は？', k = 10)`. Lance has no
//!   single plan for both; the plan shown is the two plans under an `RRF` node
//!   that yarimochi computes.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use futures::TryStreamExt;
use lance::dataset::builder::DatasetBuilder;
use lance::dataset::scanner::Scanner;
use lance::dataset::{Dataset, ProjectionRequest, ReadParams};
use lance::deps::arrow_array::cast::AsArray;
use lance::deps::arrow_array::types::{Float32Type, UInt64Type};
use lance::deps::arrow_array::{Array, ArrayRef, Float32Array, RecordBatch};
use lance::deps::arrow_schema::DataType;
use lance::index::DatasetIndexExt;
use lance_index::scalar::FullTextSearchQuery;
use lance_io::object_store::ObjectStoreParams;
use lance_io::utils::tracking_store::{IOTracker, IoRequestRecord};
use serde::Serialize;

use crate::embed::{self, EmbedInfo};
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
    /// For a nearest search with an IVF index: centroid distances, the
    /// partition of each result row, HNSW paths (see `index_figure::ivf_query`).
    pub ivf: Option<serde_json::Value>,
    /// For a nearest search with `text(...)`: how the text was embedded (the prep step).
    pub embed: Option<EmbedInfo>,
}

#[derive(Debug, Default, Serialize)]
pub struct Results {
    /// (fragment, offset) of the first rows, in result order.
    pub addrs: Vec<(u64, u64)>,
    /// Result rows per fragment.
    pub per_fragment: Vec<(u64, u64)>,
    pub total: u64,
    /// `_distance` of the rows in `addrs`, for a nearest search.
    pub dist: Vec<f32>,
    /// The string columns of the rows in `addrs` (at most [`PREVIEW_COLUMNS`],
    /// cut to [`PREVIEW_CHARS`]), as (column, value). Empty when the dataset
    /// uses stable row ids, whose ids are not addresses.
    pub preview: Vec<Vec<(String, String)>>,
    /// `_score` of the rows in `addrs`, for a full-text search.
    pub score: Vec<f32>,
    /// For a hybrid search, per row in `addrs`: the fused score and where the
    /// row stood in each search.
    pub hybrid: Vec<HybridRow>,
}

#[derive(Debug, Clone, Serialize)]
pub struct HybridRow {
    pub rrf: f32,
    /// Rank from 1 in the vector search, and its `_distance`.
    pub vector_rank: Option<usize>,
    pub distance: Option<f32>,
    /// Rank from 1 in the full-text search, and its `_score`.
    pub fts_rank: Option<usize>,
    pub score: Option<f32>,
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
/// String columns shown for a result row, and characters kept of each.
const PREVIEW_COLUMNS: usize = 3;
const PREVIEW_CHARS: usize = 160;

enum Parsed {
    Filter(String),
    Fts {
        column: String,
        terms: String,
        limit: Option<i64>,
    },
    Nearest {
        column: String,
        with: QueryVector,
        k: usize,
        nprobes: Option<usize>,
    },
    /// A nearest search with `text(...)` and a full-text search of the same text.
    Hybrid {
        vector: Box<Parsed>,
        fts: Box<Parsed>,
        k: usize,
    },
}

/// The RRF constant of LanceDB's default reranker: a row at rank r (from 1) adds 1 / (K + r).
const RRF_K: f32 = 60.0;

impl Parsed {
    /// The nearest search in this query: itself, or the vector side of a hybrid.
    fn nearest(&self) -> Option<&Parsed> {
        match self {
            Parsed::Nearest { .. } => Some(self),
            Parsed::Hybrid { vector, .. } => Some(vector),
            _ => None,
        }
    }
}

/// Where the vector of a nearest search comes from.
#[derive(Debug, PartialEq)]
enum QueryVector {
    /// `row(condition)`: the vector of the first row that matches.
    Row(String),
    /// `text('...')`: the text, embedded with the column's model.
    Text(String),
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

    // The vector a nearest search uses: an existing row's, or the text embedded.
    let mut prep = Vec::new();
    let mut embed_info = None;
    let near = parsed.nearest();
    let query_vector = if let Some(Parsed::Nearest {
        column,
        with: QueryVector::Text(text),
        ..
    }) = near
    {
        let spec = embed::spec_for(ds.schema(), column)?.ok_or_else(|| {
            Error::BadRequest(format!(
                "{column} names no embedding model (field metadata {}); use row(...)",
                embed::META_KEY
            ))
        })?;
        let (v, info) = embed::embed_query(&spec, text).await?;
        let dim = match ds.schema().field(column).map(|f| f.data_type()) {
            Some(DataType::FixedSizeList(_, n)) => n as usize,
            _ => {
                return Err(Error::BadRequest(format!(
                    "{column} is not a vector column"
                )))
            }
        };
        if v.len() != dim {
            return Err(Error::BadRequest(format!(
                "{} gives {} dimensions, {column} has {dim}",
                spec.model,
                v.len()
            )));
        }
        prep = tracker.incremental_stats().requests;
        embed_info = Some(info);
        Some(Arc::new(Float32Array::from(v)) as ArrayRef)
    } else if let Some(Parsed::Nearest {
        column,
        with: QueryVector::Row(row),
        ..
    }) = near
    {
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
    let kind = match &parsed {
        Parsed::Filter(_) => "filter",
        Parsed::Fts { .. } => "fts",
        Parsed::Nearest { .. } => "nearest",
        Parsed::Hybrid { .. } => "hybrid",
    };
    // One pass per search: a hybrid runs its vector and full-text searches in turn,
    // each with its own plan and reads.
    let parts: Vec<&Parsed> = match &parsed {
        Parsed::Hybrid { vector, fts, .. } => vec![vector, fts],
        p => vec![p],
    };
    let mut passes = Vec::new();
    for part in &parts {
        let scan = build_scan(&ds, part, &first_column, query_vector.as_ref(), false)?;
        let text = scan.analyze_plan().await?;
        let ran = tracker.incremental_stats().requests;
        passes.push((parse_plan(&text), text, ran));
    }

    let mut files = Files::new(root, &ds).await?;
    let mut reads = Vec::new();
    for (stage, list) in [("open", opened), ("prep", prep)] {
        for r in list {
            let n = reads.len();
            reads.push(files.read(n, stage, &r, &[]).await?);
        }
    }
    // Reads are assigned within their own pass; node ids move with the merged plan.
    let hybrid = passes.len() > 1;
    let mut offset = usize::from(hybrid);
    for (sub, _, ran) in &passes {
        for r in ran {
            let n = reads.len();
            let mut read = files.read(n, "query", r, sub).await?;
            read.node = read.node.map(|i| i + offset);
            reads.push(read);
        }
        offset += sub.len();
    }
    let plan_text = if hybrid {
        format!(
            "-- vector search\n{}\n-- full-text search\n{}",
            passes[0].1, passes[1].1
        )
    } else {
        passes[0].1.clone()
    };
    let plans: Vec<Vec<PlanNode>> = passes.into_iter().map(|(p, _, _)| p).collect();
    let mut plan = if hybrid {
        under_rrf(plans)
    } else {
        plans.into_iter().next().unwrap_or_default()
    };
    let mut rows = plan
        .iter()
        .find(|n| n.parent.is_none())
        .and_then(|n| n.metrics.iter().find(|(k, _)| k == "output_rows"))
        .and_then(|(_, v)| parse_count(v));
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

    let mut per_part = Vec::new();
    for part in &parts {
        per_part.push(
            results(&ds, part, &first_column, query_vector.as_ref())
                .await
                .unwrap_or_default(),
        );
    }
    // The IVF details belong to the vector search, with its own result rows.
    let vector_addrs = per_part[0].addrs.clone();
    let results = match &parsed {
        Parsed::Hybrid { k, .. } => {
            let mut r = rrf(&per_part[0], &per_part[1], *k);
            r.preview = preview(&ds, &r.addrs).await.unwrap_or_default();
            r
        }
        _ => per_part.into_iter().next().unwrap_or_default(),
    };
    // The RRF node's output is the fused rows.
    if hybrid {
        rows = Some(results.total);
        plan[0]
            .metrics
            .push(("output_rows".into(), results.total.to_string()));
    }
    // The partitions lance searched; without the metric, every partition.
    let ivf = match (parsed.nearest(), &index, &query_vector) {
        (Some(_), Some(name), Some(qv)) => {
            let probes = plan
                .iter()
                .flat_map(|n| n.metrics.iter())
                .find(|(k, _)| k == "partitions_searched")
                .and_then(|(_, v)| parse_count(v))
                .map_or(usize::MAX, |n| n as usize);
            match qv.as_primitive_opt::<Float32Type>() {
                Some(q) => crate::indexes::ivf_for_query(
                    root,
                    version,
                    name,
                    q.values(),
                    &vector_addrs,
                    probes,
                )
                .await
                .ok(),
                None => None,
            }
        }
        _ => None,
    };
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
        ivf,
        embed: embed_info,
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
        // run() scans the two sides of a hybrid one by one.
        Parsed::Hybrid { .. } => {
            return Err(Error::BadRequest("a hybrid search is two scans".into()));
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
        let dist = b
            .column_by_name("_distance")
            .and_then(|a| a.as_primitive_opt::<Float32Type>());
        let score = b
            .column_by_name("_score")
            .and_then(|a| a.as_primitive_opt::<Float32Type>());
        for (i, &v) in a.values().iter().enumerate() {
            let (f, o) = (v >> 32, v & 0xffff_ffff);
            if out.addrs.len() < MAX_ADDRS {
                out.addrs.push((f, o));
                if let Some(d) = dist {
                    out.dist.push(d.value(i));
                }
                if let Some(x) = score {
                    out.score.push(x.value(i));
                }
            }
            *per.entry(f).or_default() += 1;
            out.total += 1;
        }
    }
    out.per_fragment = per.into_iter().collect();
    out.preview = preview(ds, &out.addrs).await.unwrap_or_default();
    Ok(out)
}

/// Reciprocal rank fusion of a vector search and a full-text search, as LanceDB's
/// RRFReranker does: each row adds 1 / (RRF_K + rank) per search it is in.
fn rrf(vector: &Results, fts: &Results, k: usize) -> Results {
    let mut rows: Vec<((u64, u64), HybridRow)> = Vec::new();
    let mut add = |addr: (u64, u64), rank: usize, dist: Option<f32>, score: Option<f32>| {
        let i = match rows.iter().position(|(a, _)| *a == addr) {
            Some(i) => i,
            None => {
                rows.push((
                    addr,
                    HybridRow {
                        rrf: 0.0,
                        vector_rank: None,
                        distance: None,
                        fts_rank: None,
                        score: None,
                    },
                ));
                rows.len() - 1
            }
        };
        let h = &mut rows[i].1;
        h.rrf += 1.0 / (RRF_K + rank as f32);
        if dist.is_some() {
            (h.vector_rank, h.distance) = (Some(rank), dist);
        } else {
            (h.fts_rank, h.score) = (Some(rank), score);
        }
    };
    for (i, a) in vector.addrs.iter().enumerate() {
        add(
            *a,
            i + 1,
            Some(vector.dist.get(i).copied().unwrap_or(f32::NAN)),
            None,
        );
    }
    for (i, a) in fts.addrs.iter().enumerate() {
        add(*a, i + 1, None, fts.score.get(i).copied());
    }
    // Highest fused score first; ties keep the order rows were first seen.
    rows.sort_by(|a, b| b.1.rrf.total_cmp(&a.1.rrf));
    rows.truncate(k);
    let mut per: std::collections::BTreeMap<u64, u64> = Default::default();
    for ((f, _), _) in &rows {
        *per.entry(*f).or_default() += 1;
    }
    Results {
        total: rows.len() as u64,
        per_fragment: per.into_iter().collect(),
        addrs: rows.iter().map(|(a, _)| *a).collect(),
        hybrid: rows.into_iter().map(|(_, h)| h).collect(),
        ..Default::default()
    }
}

/// Two plans as one tree under a node `RRF`, which runs last. Ids and steps
/// of the second plan follow the first's.
fn under_rrf(plans: Vec<Vec<PlanNode>>) -> Vec<PlanNode> {
    let total: usize = plans.iter().map(Vec::len).sum();
    let mut out = vec![PlanNode {
        id: 0,
        parent: None,
        depth: 0,
        step: total,
        name: "RRF".into(),
        args: format!("k={RRF_K}, inputs=[vector search, full-text search]"),
        metrics: Vec::new(),
    }];
    let mut offset = 1;
    let mut steps = 0;
    for plan in plans {
        let n = plan.len();
        for node in plan {
            out.push(PlanNode {
                id: node.id + offset,
                parent: Some(node.parent.map_or(0, |p| p + offset)),
                depth: node.depth + 1,
                step: node.step + steps,
                ..node
            });
        }
        offset += n;
        steps += n;
    }
    out
}

/// The first string columns of the result rows, so a search shows what it found.
async fn preview(ds: &Dataset, addrs: &[(u64, u64)]) -> Result<Vec<Vec<(String, String)>>> {
    let cols: Vec<String> = ds
        .schema()
        .fields
        .iter()
        .filter(|f| matches!(f.data_type(), DataType::Utf8 | DataType::LargeUtf8))
        .take(PREVIEW_COLUMNS)
        .map(|f| f.name.clone())
        .collect();
    // Without stable row ids, a row id is the row address.
    if cols.is_empty() || addrs.is_empty() || ds.manifest().uses_stable_row_ids() {
        return Ok(Vec::new());
    }
    let ids: Vec<u64> = addrs.iter().map(|(f, o)| (f << 32) | o).collect();
    let batch = ds
        .take_rows(&ids, ProjectionRequest::from_columns(&cols, ds.schema()))
        .await?;
    let cut = |s: &str| match s.char_indices().nth(PREVIEW_CHARS) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    };
    Ok((0..batch.num_rows())
        .map(|i| {
            cols.iter()
                .filter_map(|c| {
                    let a = batch.column_by_name(c)?;
                    let v = if a.is_null(i) {
                        String::new()
                    } else if let Some(s) = a.as_string_opt::<i32>() {
                        cut(s.value(i))
                    } else {
                        cut(a.as_string_opt::<i64>()?.value(i))
                    };
                    Some((c.clone(), v))
                })
                .collect()
        })
        .collect())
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
        let arg = parts.get(1).map(|s| s.trim()).unwrap_or_default();
        let inside = |f: &str| arg.strip_prefix(f).and_then(|s| s.strip_suffix(')'));
        let with = if let Some(r) = inside("row(") {
            QueryVector::Row(r.trim().to_string())
        } else if let Some(t) = inside("text(") {
            let t = t.trim();
            let unq = t
                .strip_prefix('\'')
                .and_then(|x| x.strip_suffix('\''))
                .or_else(|| t.strip_prefix('"').and_then(|x| x.strip_suffix('"')))
                .unwrap_or(t);
            QueryVector::Text(unq.to_string())
        } else {
            return Err(Error::BadRequest(
                "write nearest(column, row(condition), k = 5) or nearest(column, text('...'), k = 5)"
                    .into(),
            ));
        };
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
            with,
            k,
            nprobes,
        });
    }
    if lower.starts_with("hybrid(") && q.ends_with(')') {
        let parts = split_top(&q["hybrid(".len()..q.len() - 1]);
        let usage =
            || Error::BadRequest("write hybrid(vector column, text column, 'text', k = 10)".into());
        let (vcol, tcol, text) = match parts.as_slice() {
            [v, t, x, ..] => (v.trim(), t.trim(), x.trim()),
            _ => return Err(usage()),
        };
        let text = text
            .strip_prefix('\'')
            .and_then(|x| x.strip_suffix('\''))
            .or_else(|| text.strip_prefix('"').and_then(|x| x.strip_suffix('"')))
            .ok_or_else(usage)?
            .to_string();
        let mut k = 10;
        let mut nprobes = None;
        for p in parts.iter().skip(3) {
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
        return Ok(Parsed::Hybrid {
            vector: Box::new(Parsed::Nearest {
                column: vcol.to_string(),
                with: QueryVector::Text(text.clone()),
                k,
                nprobes,
            }),
            fts: Box::new(Parsed::Fts {
                column: tcol.to_string(),
                terms: text,
                limit: Some(k as i64),
            }),
            k,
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
                with,
                k,
                nprobes,
            } => {
                assert_eq!(
                    (column.as_str(), with, k, nprobes),
                    (
                        "embedding",
                        QueryVector::Row("id = 60000".into()),
                        5,
                        Some(3)
                    )
                );
            }
            _ => panic!("nearest"),
        }
        match parse("nearest(vec, text('山は、高い？'), k = 3)").unwrap() {
            Parsed::Nearest { with, k, .. } => {
                assert_eq!((with, k), (QueryVector::Text("山は、高い？".into()), 3));
            }
            _ => panic!("nearest text"),
        }
        assert!(parse("nearest(vec, 'x', k = 3)").is_err());
    }

    /// A filter returns its rows with their string columns, cut to PREVIEW_CHARS.
    #[tokio::test]
    async fn results_carry_a_preview_of_the_string_columns() {
        use lance::dataset::WriteParams;
        use lance::deps::arrow_array::{Int64Array, RecordBatchIterator, StringArray};
        use lance::deps::arrow_schema::{Field, Schema};

        let dir = std::env::temp_dir().join(format!(
            "yarimochi-query-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
        ));
        let root = dir.join("t.lance");
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("title", DataType::Utf8, false),
            Field::new("text", DataType::Utf8, false),
        ]));
        let long = "あ".repeat(PREVIEW_CHARS + 10);
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from(vec![0, 1, 2])),
                Arc::new(StringArray::from(vec!["a", "b", "c"])),
                Arc::new(StringArray::from(vec!["x", long.as_str(), "z"])),
            ],
        )
        .unwrap();
        Dataset::write(
            RecordBatchIterator::new([Ok(batch)], schema),
            root.to_str().unwrap(),
            Some(WriteParams::default()),
        )
        .await
        .unwrap();

        let run = run(&root, None, "id >= 1").await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(run.results.total, 2);
        assert!(run.embed.is_none());
        let p = &run.results.preview;
        assert_eq!(p.len(), 2);
        assert_eq!(p[0][0], ("title".to_string(), "b".to_string()));
        assert_eq!(
            p[0][1].1.chars().count(),
            PREVIEW_CHARS + 1,
            "cut, with an ellipsis"
        );
        assert_eq!(p[1][1].1, "z");
    }

    #[test]
    fn hybrid_parses_into_a_vector_and_a_full_text_search() {
        match parse("hybrid(vec, text, '山、川', k = 3, nprobes = 2)").unwrap() {
            Parsed::Hybrid { vector, fts, k } => {
                assert_eq!(k, 3);
                assert!(
                    matches!(*vector, Parsed::Nearest { ref column, with: QueryVector::Text(ref t), k: 3, nprobes: Some(2) } if column == "vec" && t == "山、川")
                );
                assert!(
                    matches!(*fts, Parsed::Fts { ref column, ref terms, limit: Some(3) } if column == "text" && terms == "山、川")
                );
            }
            _ => panic!("hybrid"),
        }
        assert!(
            parse("hybrid(vec, text, k = 3)").is_err(),
            "the text must be quoted"
        );
    }

    #[test]
    fn rrf_adds_one_over_k_plus_rank_from_each_search() {
        let vector = Results {
            addrs: vec![(0, 1), (0, 2)],
            dist: vec![0.1, 0.2],
            ..Default::default()
        };
        let fts = Results {
            addrs: vec![(0, 2), (1, 5)],
            score: vec![9.0, 4.0],
            ..Default::default()
        };
        let r = rrf(&vector, &fts, 10);
        assert_eq!(r.addrs, [(0, 2), (0, 1), (1, 5)], "in both searches first");
        let both = &r.hybrid[0];
        assert!((both.rrf - (1.0 / 62.0 + 1.0 / 61.0)).abs() < 1e-6);
        assert_eq!((both.vector_rank, both.fts_rank), (Some(2), Some(1)));
        assert_eq!((both.distance, both.score), (Some(0.2), Some(9.0)));
        assert_eq!(r.hybrid[2].vector_rank, None);
        assert_eq!(r.per_fragment, [(0, 2), (1, 1)]);
        assert_eq!(rrf(&vector, &fts, 1).addrs.len(), 1, "cut to k");
    }

    #[test]
    fn two_plans_go_under_an_rrf_root_that_runs_last() {
        let a = parse_plan("ProjectionExec: expr=[id]\n  ANNSubIndex: name=v\n");
        let b = parse_plan("MatchQuery: column=text\n");
        let m = under_rrf(vec![a, b]);
        assert_eq!(m.len(), 4);
        assert_eq!((m[0].name.as_str(), m[0].step), ("RRF", 3));
        assert_eq!((m[1].parent, m[3].parent), (Some(0), Some(0)));
        assert_eq!(m[2].parent, Some(1));
        assert_eq!(m.iter().map(|n| n.step).collect::<Vec<_>>(), [3, 1, 0, 2]);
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
