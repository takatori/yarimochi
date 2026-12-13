//! The numbers behind the Index Structure figure, read from the index files.
//!
//! Every index type keeps its rows in a fixed order (by partition, by page, by
//! key, by token), so a column read from top to bottom can be cut into those
//! groups. This module reads the few columns that tell where rows come from
//! (`_rowid`, `ids`, the bitmaps) and counts them per group and per fragment.
//! Nothing here is guessed; where a number cannot be read it is left out.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use futures::TryStreamExt;
use lance::dataset::Dataset;
use lance::deps::arrow_array::cast::AsArray;
use lance::deps::arrow_array::types::{Float32Type, UInt32Type, UInt64Type, UInt8Type};
use lance::deps::arrow_array::{Array, ArrayRef, RecordBatch};
use lance::deps::datafusion::arrow::util::display::{ArrayFormatter, FormatOptions};
use lance_core::cache::LanceCache;
use lance_encoding::decoder::{DecoderPlugins, FilterExpression};
use lance_file::reader::{FileReader, FileReaderOptions};
use lance_io::object_store::ObjectStore;
use lance_io::scheduler::{ScanScheduler, SchedulerConfig};
use lance_io::utils::CachedFileSize;
use lance_io::ReadBatchParams;
use serde::Serialize;
use serde_json::{json, Value};

use crate::error::Result;
use crate::files::{layout_at, FileLayout};

/// Above this many rows a file is not read row by row for the figure.
const MAX_ROWS: u64 = 4_000_000;
/// At most this many keys or tokens are listed.
const MAX_ITEMS: usize = 64;
/// At most this many nodes of one HNSW level are listed by id.
const MAX_LEVEL_IDS: usize = 16;

/// One fragment of the version, as the right lane of the figure shows it.
#[derive(Debug, Serialize)]
pub struct FragLane {
    pub id: u64,
    pub physical_rows: u64,
    pub deleted_rows: u64,
    /// The data file that holds the indexed column.
    pub path: Option<String>,
    pub size: u64,
    /// Position and bytes of the indexed column in that file.
    pub column: Option<(u64, u64)>,
    pub indexed: bool,
}

/// An index file with what the figure needs from it.
pub struct IxFile<'a> {
    pub name: &'a str,
    pub object: object_store::path::Path,
    pub layout: &'a FileLayout,
    pub metadata: &'a BTreeMap<String, String>,
}

pub async fn frag_lane(
    ds: &Dataset,
    root: &std::path::Path,
    column: Option<&str>,
    indexed: &[u64],
) -> Result<Vec<FragLane>> {
    let field = column.and_then(|c| ds.schema().field(c)).map(|f| f.id);
    let mut out = Vec::new();
    for frag in ds.manifest().fragments.iter() {
        let deleted = frag
            .deletion_file
            .as_ref()
            .and_then(|d| d.num_deleted_rows)
            .unwrap_or(0) as u64;
        let file = field.and_then(|id| frag.files.iter().find(|f| f.fields.contains(&id)));
        let (mut path, mut size, mut col) = (None, 0, None);
        if let Some(f) = file {
            let rel = format!("data/{}", f.path);
            let store = ds.object_store(f.base_id).await?;
            let object = ds.data_dir().join(f.path.as_str());
            if let Ok((l, _)) =
                layout_at(ds, store, &object, &root.join(&rel), &rel, Some(frag.id)).await
            {
                size = l.file_size;
                let name = column.unwrap_or_default();
                let buffers: Vec<(u64, u64)> = l
                    .columns
                    .iter()
                    .filter(|c| c.column == name)
                    .flat_map(|c| c.pages.iter().flat_map(|p| p.buffers.iter()))
                    .map(|b| (b.position, b.size))
                    .collect();
                if let Some(start) = buffers.iter().map(|b| b.0).min() {
                    col = Some((start, buffers.iter().map(|b| b.1).sum()));
                }
            }
            path = Some(rel);
        }
        out.push(FragLane {
            id: frag.id,
            physical_rows: frag.physical_rows.unwrap_or(0) as u64,
            deleted_rows: deleted,
            path,
            size,
            column: col,
            indexed: indexed.contains(&frag.id),
        });
    }
    Ok(out)
}

/// The per-type numbers. `frags` gives the order of the per-fragment counts.
pub async fn figure(
    store: Arc<ObjectStore>,
    index_type: &str,
    files: &[IxFile<'_>],
    statistics: &Value,
    frags: &[u64],
) -> Value {
    let r = match index_type {
        "IVF_PQ" | "IVF_HNSW_SQ" | "IVF_SQ" | "IVF_FLAT" | "IVF_HNSW_PQ" | "IVF_HNSW_FLAT" => {
            ivf(store, files, statistics, frags).await
        }
        "BTree" => btree(store, files, frags).await,
        "Bitmap" | "LabelList" => bitmap(store, files, frags).await,
        "Inverted" => inverted(store, files, frags).await,
        _ => Ok(Value::Null),
    };
    r.unwrap_or(Value::Null)
}

// ------------------------------------------------------------------ reading

async fn open(store: Arc<ObjectStore>, f: &IxFile<'_>) -> Result<FileReader> {
    let scheduler = ScanScheduler::new(store, SchedulerConfig::default_for_testing());
    let fs = scheduler
        .open_file(&f.object, &CachedFileSize::new(f.layout.file_size))
        .await?;
    Ok(FileReader::try_open(
        fs,
        None,
        Arc::<DecoderPlugins>::default(),
        &LanceCache::no_cache(),
        FileReaderOptions::default(),
    )
    .await?)
}

async fn read(
    store: Arc<ObjectStore>,
    f: &IxFile<'_>,
    params: ReadBatchParams,
) -> Result<Vec<RecordBatch>> {
    let reader = open(store, f).await?;
    Ok(reader
        .read_stream(params, 1024, 4, FilterExpression::no_filter())
        .await?
        .try_collect()
        .await?)
}

fn column(batches: &[RecordBatch], name: &str) -> Vec<ArrayRef> {
    batches
        .iter()
        .filter_map(|b| b.column_by_name(name).cloned())
        .collect()
}

fn u64s(batches: &[RecordBatch], name: &str) -> Vec<u64> {
    column(batches, name)
        .iter()
        .filter_map(|a| a.as_primitive_opt::<UInt64Type>())
        .flat_map(|a| a.values().iter().copied())
        .collect()
}

fn u32s(batches: &[RecordBatch], name: &str) -> Vec<u32> {
    column(batches, name)
        .iter()
        .filter_map(|a| a.as_primitive_opt::<UInt32Type>())
        .flat_map(|a| a.values().iter().copied())
        .collect()
}

fn texts(batches: &[RecordBatch], name: &str) -> Vec<String> {
    let mut out = Vec::new();
    for a in column(batches, name) {
        if let Ok(f) = ArrayFormatter::try_new(a.as_ref(), &FormatOptions::default()) {
            for i in 0..a.len() {
                out.push(f.value(i).to_string());
            }
        }
    }
    out
}

/// Byte length of each binary value, for Binary and LargeBinary.
fn bin_lens(a: &dyn Array) -> Vec<u64> {
    if let Some(b) = a.as_binary_opt::<i32>() {
        b.offsets()
            .windows(2)
            .map(|w| (w[1] - w[0]) as u64)
            .collect()
    } else if let Some(b) = a.as_binary_opt::<i64>() {
        b.offsets()
            .windows(2)
            .map(|w| (w[1] - w[0]) as u64)
            .collect()
    } else {
        vec![]
    }
}

/// For a list of binaries: (items, total bytes) per row.
fn list_bins(batches: &[RecordBatch], name: &str) -> Vec<(u64, u64)> {
    let mut out = Vec::new();
    for a in column(batches, name) {
        let (offsets, values): (Vec<usize>, ArrayRef) = if let Some(l) = a.as_list_opt::<i32>() {
            (
                l.offsets().iter().map(|&o| o as usize).collect(),
                l.values().clone(),
            )
        } else if let Some(l) = a.as_list_opt::<i64>() {
            (
                l.offsets().iter().map(|&o| o as usize).collect(),
                l.values().clone(),
            )
        } else {
            continue;
        };
        let lens = bin_lens(values.as_ref());
        for w in offsets.windows(2) {
            let n = w[1] - w[0];
            let b = lens.get(w[0]..w[1]).map_or(0, |s| s.iter().sum());
            out.push((n as u64, b));
        }
    }
    out
}

fn pos(frags: &[u64], rowid: u64) -> Option<usize> {
    frags.iter().position(|&f| f == rowid >> 32)
}

fn file<'a, 'b>(files: &'a [IxFile<'b>], name: &str) -> Option<&'a IxFile<'b>> {
    files.iter().find(|f| f.name == name)
}

/// The first JSON object in a metadata value that is a JSON array of JSON strings.
fn first_json(v: Option<&String>) -> Value {
    v.and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .and_then(|a| a.first().and_then(|s| serde_json::from_str(s).ok()))
        .unwrap_or(Value::Null)
}

// ------------------------------------------------------------------ types

/// The HNSW graph of every partition, from `lance:hnsw` of index.idx.
struct Hnsw {
    /// Row offsets of each level, per partition, relative to the partition.
    levels: Vec<Vec<u64>>,
    entry: Vec<Value>,
    params: Value,
    /// First row of each partition's graph in index.idx.
    base: Vec<u64>,
}

fn hnsw(ix: &IxFile<'_>) -> Option<Hnsw> {
    let parts: Vec<Value> = serde_json::from_str::<Vec<String>>(ix.metadata.get("lance:hnsw")?)
        .ok()?
        .iter()
        .filter_map(|s| serde_json::from_str(s).ok())
        .collect();
    let levels: Vec<Vec<u64>> = parts
        .iter()
        .map(|p| {
            p["level_offsets"]
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_u64).collect())
                .unwrap_or_default()
        })
        .collect();
    let mut base = vec![0u64];
    for lo in &levels {
        base.push(base.last().copied().unwrap_or(0) + lo.last().copied().unwrap_or(0));
    }
    Some(Hnsw {
        entry: parts.iter().map(|p| p["entry_point"].clone()).collect(),
        params: parts
            .first()
            .map(|p| p["params"].clone())
            .unwrap_or(Value::Null),
        levels,
        base,
    })
}

/// Each row's neighbor list, for a List<UInt32> column.
fn neighbor_lists(batches: &[RecordBatch], name: &str) -> Vec<Vec<u32>> {
    let mut out = Vec::new();
    for a in column(batches, name) {
        if let Some(l) = a.as_list_opt::<i32>() {
            let vals = l.values().as_primitive_opt::<UInt32Type>();
            for w in l.offsets().windows(2) {
                let (x, y) = (w[0] as usize, w[1] as usize);
                out.push(vals.map_or_else(Vec::new, |v| v.values()[x..y].to_vec()));
            }
        }
    }
    out
}

/// The codes of a FixedSizeList<UInt8> column, all rows in one run, and the width.
fn codes(batches: &[RecordBatch], name: &str) -> (usize, Vec<u8>) {
    let (mut width, mut out) = (0usize, Vec::new());
    for a in column(batches, name) {
        let Some(l) = a.as_fixed_size_list_opt() else {
            continue;
        };
        width = l.value_length() as usize;
        let Some(v) = l.values().as_primitive_opt::<UInt8Type>() else {
            continue;
        };
        if v.len() == l.len() * width {
            out.extend_from_slice(v.values());
        } else {
            for i in 0..l.len() {
                if let Some(r) = l.value(i).as_primitive_opt::<UInt8Type>() {
                    out.extend_from_slice(r.values());
                }
            }
        }
    }
    (width, out)
}

/// Start row of each partition, and the total at the end.
fn starts(sizes: &[u64]) -> Vec<u64> {
    let mut off = vec![0u64];
    for s in sizes {
        off.push(off.last().copied().unwrap_or(0) + s);
    }
    off
}

fn partition_sizes(statistics: &Value) -> Vec<u64> {
    statistics["indices"][0]["partitions"]
        .as_array()
        .map(|a| a.iter().filter_map(|p| p["size"].as_u64()).collect())
        .unwrap_or_default()
}

/// The codes of row `i` of a partition that starts at row `o` and has `n` rows.
/// A transposed partition keeps code 0 of every row, then code 1, and so on.
fn row_code(flat: &[u8], width: usize, transposed: bool, o: u64, n: u64, i: u64) -> Vec<u8> {
    (0..width as u64)
        .filter_map(|j| {
            let at = if transposed {
                o * width as u64 + j * n + i
            } else {
                (o + i) * width as u64 + j
            };
            flat.get(at as usize).copied()
        })
        .collect()
}

async fn ivf(
    store: Arc<ObjectStore>,
    files: &[IxFile<'_>],
    statistics: &Value,
    frags: &[u64],
) -> Result<Value> {
    let sizes = partition_sizes(statistics);
    let off = starts(&sizes);
    let mut out = json!({ "sizes": sizes, "metric": statistics["indices"][0]["metric_type"] });

    if let Some(aux) = file(files, "auxiliary.idx") {
        let storage = first_json(aux.metadata.get("storage_metadata"));
        let transposed = storage["transposed"].as_bool().unwrap_or(false);
        out["storage"] = storage;
        if aux.layout.num_rows <= MAX_ROWS {
            let b = read(store.clone(), aux, ReadBatchParams::RangeFull).await?;
            let ids = u64s(&b, "_rowid");
            let mut pf = vec![vec![0u64; frags.len()]; sizes.len()];
            for (p, row) in pf.iter_mut().enumerate() {
                for id in ids.get(off[p] as usize..off[p + 1] as usize).unwrap_or(&[]) {
                    if let Some(i) = pos(frags, *id) {
                        row[i] += 1;
                    }
                }
            }
            out["pf"] = json!(pf);
            // The first row of every partition, as it is stored.
            let code = if aux.layout.columns.iter().any(|c| c.field == "__pq_code") {
                "__pq_code"
            } else {
                "__sq_code"
            };
            let (width, flat) = codes(&b, code);
            let first: Vec<Value> = (0..sizes.len())
                .map(|p| {
                    if sizes[p] == 0 {
                        return Value::Null;
                    }
                    let rowid = ids.get(off[p] as usize).copied();
                    json!({
                        "row": off[p],
                        "addr": rowid.map(|r| [r >> 32, r & 0xffff_ffff]),
                        "code": row_code(&flat, width, transposed, off[p], sizes[p], 0),
                    })
                })
                .collect();
            out["first"] = json!(first);
        }
    }

    if let Some(ix) = file(files, "index.idx") {
        if let Some(h) = hnsw(ix) {
            out["levels"] = json!(h.levels);
            out["entry"] = json!(h.entry);
            out["params"] = h.params.clone();
            // Every partition's graph, level by level: nodes, mean neighbors, and
            // the node ids where a level is small.
            let total = h.base.last().copied().unwrap_or(0);
            if total > 0 && total <= MAX_ROWS {
                let b = read(store, ix, ReadBatchParams::Range(0..total as usize)).await?;
                let vid = u32s(&b, "__vector_id");
                let nb = neighbor_lists(&b, "__neighbors");
                let mut graphs = Vec::new();
                for (p, lo) in h.levels.iter().enumerate() {
                    let mut lv = Vec::new();
                    for k in 0..lo.len().saturating_sub(1) {
                        let (a, z) = (
                            (h.base[p] + lo[k]) as usize,
                            (h.base[p] + lo[k + 1]) as usize,
                        );
                        if z <= a {
                            continue;
                        }
                        let cnt = z - a;
                        let avg = nb.get(a..z).map_or(0.0, |s| {
                            s.iter().map(Vec::len).sum::<usize>() as f64 / cnt as f64
                        });
                        let ids =
                            (cnt <= MAX_LEVEL_IDS).then(|| vid.get(a..z).map(<[u32]>::to_vec));
                        lv.push(json!({ "level": k, "count": cnt, "nbr": (avg * 10.0).round() / 10.0, "ids": ids.flatten() }));
                    }
                    graphs.push(lv);
                }
                out["graphs"] = json!(graphs);
            }
        }
    }
    Ok(out)
}

/// The centroids of an IVF index, from the protobuf in the `lance:ivf` global buffer.
async fn centroids(
    store: Arc<ObjectStore>,
    files: &[IxFile<'_>],
) -> Result<Option<(usize, Vec<f32>)>> {
    use lance_index::vector::ivf::storage::IvfModel;
    use prost::Message;
    for name in ["index.idx", "auxiliary.idx"] {
        let Some(f) = file(files, name) else { continue };
        let Some(at) = f
            .metadata
            .get("lance:ivf")
            .and_then(|v| v.parse::<u32>().ok())
        else {
            continue;
        };
        let reader = open(store.clone(), f).await?;
        let bytes = reader.read_global_buffer(at).await?;
        let Ok(pb) = lance_index::pb::Ivf::decode(bytes) else {
            continue;
        };
        let Ok(model) = IvfModel::try_from(pb) else {
            continue;
        };
        if let Some(c) = model.centroids {
            let dim = c.value_length() as usize;
            if let Some(v) = c.values().as_primitive_opt::<Float32Type>() {
                return Ok(Some((dim, v.values().to_vec())));
            }
        }
    }
    Ok(None)
}

/// Distance as lance computes it for the metric: squared L2, 1 − cosine, 1 − dot.
fn distance(metric: &str, a: &[f32], b: &[f32]) -> f32 {
    match metric {
        "cosine" => {
            let (mut d, mut na, mut nb) = (0f32, 0f32, 0f32);
            for (x, y) in a.iter().zip(b) {
                d += x * y;
                na += x * x;
                nb += y * y;
            }
            1.0 - d / (na.sqrt() * nb.sqrt()).max(f32::MIN_POSITIVE)
        }
        "dot" => 1.0 - a.iter().zip(b).map(|(x, y)| x * y).sum::<f32>(),
        _ => a.iter().zip(b).map(|(x, y)| (x - y) * (x - y)).sum(),
    }
}

/// For a nearest search: how far the query vector is from each centroid, which
/// partition each result row is stored in, and, for HNSW, the way down each
/// searched partition's graph worked out again from the stored graph and codes.
/// `probes` is how many partitions lance searched.
pub async fn ivf_query(
    store: Arc<ObjectStore>,
    files: &[IxFile<'_>],
    statistics: &Value,
    query: &[f32],
    addrs: &[(u64, u64)],
    probes: usize,
) -> Result<Value> {
    let sizes = partition_sizes(statistics);
    let off = starts(&sizes);
    let metric = statistics["indices"][0]["metric_type"]
        .as_str()
        .unwrap_or("l2")
        .to_lowercase();
    let mut out = json!({ "metric": metric });
    let Some((dim, cents)) = centroids(store.clone(), files).await? else {
        return Ok(out);
    };
    if dim != query.len() || dim == 0 {
        return Ok(out);
    }
    let dist: Vec<f32> = cents
        .chunks(dim)
        .map(|c| distance(&metric, query, c))
        .collect();
    let mut order: Vec<usize> = (0..dist.len()).collect();
    order.sort_by(|&a, &b| dist[a].total_cmp(&dist[b]));
    out["dist"] = json!(dist);
    out["order"] = json!(order);

    let Some(aux) = file(files, "auxiliary.idx") else {
        return Ok(out);
    };
    if aux.layout.num_rows > MAX_ROWS {
        return Ok(out);
    }
    let b = read(store.clone(), aux, ReadBatchParams::RangeFull).await?;
    let ids = u64s(&b, "_rowid");
    let at: HashMap<u64, usize> = ids.iter().enumerate().map(|(i, &r)| (r, i)).collect();
    let part_of = |row: usize| off.partition_point(|&o| o <= row as u64).checked_sub(1);
    out["res"] = json!(addrs
        .iter()
        .map(|&(f, o)| at.get(&((f << 32) | o)).and_then(|&r| part_of(r)))
        .collect::<Vec<_>>());

    // HNSW: walk down the upper levels of each searched partition again.
    let (Some(ix), Some(bounds)) = (
        file(files, "index.idx"),
        first_json(aux.metadata.get("storage_metadata"))
            .get("bounds")
            .cloned(),
    ) else {
        return Ok(out);
    };
    let Some(h) = hnsw(ix) else { return Ok(out) };
    let (lo_b, hi_b) = (
        bounds["start"].as_f64().unwrap_or(0.0) as f32,
        bounds["end"].as_f64().unwrap_or(0.0) as f32,
    );
    let (width, flat) = codes(&b, "__sq_code");
    if width != dim {
        return Ok(out);
    }
    let step = (hi_b - lo_b) / 255.0;
    let mut paths = serde_json::Map::new();
    for &p in order.iter().take(probes) {
        let (Some(lo), Some(&gb), Some(entry)) = (
            h.levels.get(p),
            h.base.get(p),
            h.entry.get(p).and_then(Value::as_u64),
        ) else {
            continue;
        };
        let n = lo.last().copied().unwrap_or(0);
        if n == 0 || sizes.get(p).copied().unwrap_or(0) == 0 {
            continue;
        }
        let g = read(
            store.clone(),
            ix,
            ReadBatchParams::Range(gb as usize..(gb + n) as usize),
        )
        .await?;
        let vid = u32s(&g, "__vector_id");
        let nb = neighbor_lists(&g, "__neighbors");
        let d = |v: u32| -> f32 {
            let a = ((off[p] + v as u64) as usize) * dim;
            flat.get(a..a + dim).map_or(f32::MAX, |c| {
                c.iter()
                    .zip(query)
                    .map(|(&c, q)| {
                        let x = lo_b + c as f32 * step - q;
                        x * x
                    })
                    .sum()
            })
        };
        let top = (1..lo.len())
            .rev()
            .find(|&k| lo[k] > lo[k - 1])
            .map_or(0, |k| k - 1);
        let mut cur = entry as u32;
        let mut upper = Vec::new();
        for k in (1..=top).rev() {
            let (a, z) = (lo[k] as usize, lo[k + 1] as usize);
            let next: HashMap<u32, &Vec<u32>> = (a..z)
                .filter_map(|r| Some((*vid.get(r)?, nb.get(r)?)))
                .collect();
            let (mut hops, mut ds, mut cmp) = (vec![cur], vec![d(cur)], 1usize);
            loop {
                let here = *ds.last().unwrap_or(&f32::MAX);
                let cand = next.get(&cur).map_or(&[][..], |v| v.as_slice());
                cmp += cand.len();
                let best = cand
                    .iter()
                    .map(|&v| (d(v), v))
                    .min_by(|x, y| x.0.total_cmp(&y.0));
                match best {
                    Some((dv, v)) if dv < here => {
                        cur = v;
                        hops.push(v);
                        ds.push(dv);
                    }
                    _ => break,
                }
            }
            upper.push(json!({ "level": k, "nodes": z - a, "hops": hops, "d": ds, "cmp": cmp }));
        }
        // The closest node of the partition by the same codes, for where level 0 ends.
        let best = (0..sizes[p] as u32)
            .map(|v| (d(v), v))
            .min_by(|x, y| x.0.total_cmp(&y.0));
        paths.insert(
            p.to_string(),
            json!({
                "upper": upper,
                "l0_enter": cur,
                "l0_d": d(cur),
                "nodes": n,
                "best": best.map(|(dv, v)| {
                    let r = ids.get((off[p] + v as u64) as usize).copied().unwrap_or(0);
                    json!({ "node": v, "d": dv, "addr": [r >> 32, r & 0xffff_ffff] })
                }),
            }),
        );
    }
    out["paths"] = Value::Object(paths);
    Ok(out)
}

async fn btree(store: Arc<ObjectStore>, files: &[IxFile<'_>], frags: &[u64]) -> Result<Value> {
    let Some(lookup) = file(files, "page_lookup.lance") else {
        return Ok(Value::Null);
    };
    let b = read(store.clone(), lookup, ReadBatchParams::RangeFull).await?;
    let (mins, maxs, nulls) = (texts(&b, "min"), texts(&b, "max"), u32s(&b, "null_count"));
    let idx = u32s(&b, "page_idx");
    let batch: u64 = lookup
        .metadata
        .get("batch_size")
        .and_then(|s| s.parse().ok())
        .unwrap_or(4096);
    let mut pages: Vec<Value> = (0..mins.len())
        .map(|i| {
            json!({
                "min": mins[i], "max": maxs.get(i), "nulls": nulls.get(i),
                "page": idx.get(i).copied().unwrap_or(i as u32),
            })
        })
        .collect();
    if let Some(data) = file(files, "page_data.lance") {
        let total = data.layout.num_rows;
        for p in pages.iter_mut() {
            let k = p["page"].as_u64().unwrap_or(0);
            p["rows"] = json!(batch.min(total.saturating_sub(k * batch)));
        }
        if total <= MAX_ROWS {
            let d = read(store, data, ReadBatchParams::RangeFull).await?;
            let ids = u64s(&d, "ids");
            let mut per: HashMap<u64, Vec<u64>> = HashMap::new();
            for (r, id) in ids.iter().enumerate() {
                if let Some(i) = pos(frags, *id) {
                    per.entry(r as u64 / batch)
                        .or_insert_with(|| vec![0; frags.len()])[i] += 1;
                }
            }
            for p in pages.iter_mut() {
                let k = p["page"].as_u64().unwrap_or(0);
                p["frags"] = json!(per.get(&k));
            }
        }
    }
    Ok(json!({ "pages": pages, "batch": batch }))
}

/// A serialized `RowAddrTreeMap`: per fragment, (fragment, bytes, rows).
/// `rows` is `None` when the whole fragment is in the set.
fn tree_map(b: &[u8]) -> Vec<(u32, u64, Option<u64>)> {
    let u32_at = |i: usize| {
        b.get(i..i + 4)
            .map(|s| u32::from_le_bytes(s.try_into().unwrap()))
    };
    let mut out = Vec::new();
    let Some(n) = u32_at(0) else { return out };
    let mut at = 4;
    for _ in 0..n {
        let (Some(frag), Some(size)) = (u32_at(at), u32_at(at + 4)) else {
            break;
        };
        at += 8;
        let size = size as usize;
        if size == 0 {
            out.push((frag, 0, None));
            continue;
        }
        let Some(bytes) = b.get(at..at + size) else {
            break;
        };
        let rows = roaring::RoaringBitmap::deserialize_from(bytes)
            .ok()
            .map(|r| r.len());
        out.push((frag, size as u64, rows));
        at += size;
    }
    out
}

async fn bitmap(store: Arc<ObjectStore>, files: &[IxFile<'_>], frags: &[u64]) -> Result<Value> {
    let Some(f) = file(files, "bitmap_page_lookup.lance") else {
        return Ok(Value::Null);
    };
    let total = f.layout.num_rows;
    let n = total.min(MAX_ITEMS as u64) as usize;
    let b = read(store, f, ReadBatchParams::Range(0..n)).await?;
    let keys = texts(&b, "keys");
    let mut rows = Vec::new();
    let mut r = 0;
    for a in column(&b, "bitmaps") {
        let get = |i: usize| -> Option<&[u8]> {
            a.as_binary_opt::<i32>()
                .map(|x| x.value(i))
                .or_else(|| a.as_binary_opt::<i64>().map(|x| x.value(i)))
        };
        for i in 0..a.len() {
            let raw = get(i).unwrap_or_default();
            let fr: Vec<Value> = tree_map(raw)
                .into_iter()
                .map(|(frag, bytes, card)| {
                    json!({ "frag": frag, "i": frags.iter().position(|&x| x == frag as u64), "bytes": bytes, "card": card })
                })
                .collect();
            rows.push(json!({ "key": keys.get(r), "bytes": raw.len(), "frags": fr }));
            r += 1;
        }
    }
    Ok(json!({ "rows": rows, "total": total }))
}

async fn inverted(store: Arc<ObjectStore>, files: &[IxFile<'_>], frags: &[u64]) -> Result<Value> {
    let parts = files
        .iter()
        .filter(|f| f.name.ends_with("_invert.lance"))
        .count();
    let (Some(tok), Some(inv)) = (
        file(files, "part_0_tokens.lance"),
        file(files, "part_0_invert.lance"),
    ) else {
        return Ok(json!({ "parts": parts }));
    };
    // token id → token, from the FST
    let tb = read(store.clone(), tok, ReadBatchParams::RangeFull).await?;
    let mut names: HashMap<u64, String> = HashMap::new();
    let mut fst_bytes = 0;
    if let Some(a) = column(&tb, "_token_fst_bytes").first() {
        let v = a
            .as_binary_opt::<i64>()
            .map(|x| x.value(0).to_vec())
            .or_else(|| a.as_binary_opt::<i32>().map(|x| x.value(0).to_vec()))
            .unwrap_or_default();
        fst_bytes = v.len();
        if let Ok(m) = fst::Map::new(v) {
            use fst::{IntoStreamer, Streamer};
            let mut s = m.into_stream();
            while let Some((k, id)) = s.next() {
                names.insert(id, String::from_utf8_lossy(k).into_owned());
            }
        }
    }
    let ntok = inv.layout.num_rows;
    let mut tokens = Vec::new();
    if ntok <= MAX_ROWS {
        let ib = read(store.clone(), inv, ReadBatchParams::RangeFull).await?;
        let post = list_bins(&ib, "_posting");
        let imp = list_bins(&ib, "_impacts");
        let lens = u32s(&ib, "_length");
        let maxs: Vec<f32> = column(&ib, "_max_score")
            .iter()
            .filter_map(|a| a.as_primitive_opt::<Float32Type>())
            .flat_map(|a| a.values().iter().copied())
            .collect();
        let mut all: Vec<(usize, u32)> = lens.iter().copied().enumerate().collect();
        if all.len() > MAX_ITEMS {
            all.sort_by_key(|a| std::cmp::Reverse(a.1));
            all.truncate(MAX_ITEMS);
            all.sort();
        }
        for (i, len) in all {
            tokens.push(json!({
                "id": i, "token": names.get(&(i as u64)), "len": len,
                "max": maxs.get(i).map(|m| (*m as f64 * 1e4).round() / 1e4),
                "blocks": post.get(i).map(|p| p.0), "pbytes": post.get(i).map(|p| p.1),
                "ibytes": imp.get(i).map(|p| p.1),
            }));
        }
    }
    let mut runs: Vec<(u64, u64)> = Vec::new();
    let mut docs = 0;
    if let Some(d) = file(files, "part_0_docs.lance") {
        docs = d.layout.num_rows;
        if docs <= MAX_ROWS {
            let db = read(store, d, ReadBatchParams::RangeFull).await?;
            for id in u64s(&db, "_rowid") {
                let f = id >> 32;
                match runs.last_mut() {
                    Some((lf, c)) if *lf == f => *c += 1,
                    _ => runs.push((f, 1)),
                }
            }
        }
    }
    let _ = frags;
    Ok(json!({
        "parts": parts, "tokens": tokens, "ntokens": ntok, "fst_bytes": fst_bytes,
        "runs": if runs.len() <= 400 { Some(runs) } else { None }, "docs": docs,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn row_code_reads_transposed_and_row_wise_partitions() {
        // Partition of 3 rows with 2 codes each, starting at row 0.
        let transposed = [10, 11, 12, 20, 21, 22];
        assert_eq!(row_code(&transposed, 2, true, 0, 3, 1), vec![11, 21]);
        let row_wise = [10, 20, 11, 21, 12, 22];
        assert_eq!(row_code(&row_wise, 2, false, 0, 3, 1), vec![11, 21]);
        // A later partition: rows 3..5 of a transposed file.
        let two = [0, 0, 0, 0, 0, 0, 30, 31, 40, 41];
        assert_eq!(row_code(&two, 2, true, 3, 2, 0), vec![30, 40]);
    }

    #[test]
    fn distance_follows_the_metric() {
        assert_eq!(distance("l2", &[0.0, 0.0], &[3.0, 4.0]), 25.0);
        assert_eq!(distance("dot", &[1.0, 0.0], &[0.5, 0.0]), 0.5);
        assert!(distance("cosine", &[1.0, 0.0], &[2.0, 0.0]).abs() < 1e-6);
    }
}
