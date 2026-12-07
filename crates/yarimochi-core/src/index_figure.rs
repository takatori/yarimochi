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
use lance::deps::arrow_array::types::{Float32Type, UInt32Type, UInt64Type};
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

async fn read(
    store: Arc<ObjectStore>,
    f: &IxFile<'_>,
    params: ReadBatchParams,
) -> Result<Vec<RecordBatch>> {
    let scheduler = ScanScheduler::new(store, SchedulerConfig::default_for_testing());
    let fs = scheduler
        .open_file(&f.object, &CachedFileSize::new(f.layout.file_size))
        .await?;
    let reader = FileReader::try_open(
        fs,
        None,
        Arc::<DecoderPlugins>::default(),
        &LanceCache::no_cache(),
        FileReaderOptions::default(),
    )
    .await?;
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

async fn ivf(
    store: Arc<ObjectStore>,
    files: &[IxFile<'_>],
    statistics: &Value,
    frags: &[u64],
) -> Result<Value> {
    let st = &statistics["indices"][0];
    let sizes: Vec<u64> = st["partitions"]
        .as_array()
        .map(|a| a.iter().filter_map(|p| p["size"].as_u64()).collect())
        .unwrap_or_default();
    let mut out = json!({ "sizes": sizes, "metric": st["metric_type"] });

    if let Some(aux) = file(files, "auxiliary.idx") {
        out["storage"] = first_json(aux.metadata.get("storage_metadata"));
        if aux.layout.num_rows <= MAX_ROWS {
            let b = read(store.clone(), aux, ReadBatchParams::RangeFull).await?;
            let ids = u64s(&b, "_rowid");
            let mut pf = vec![vec![0u64; frags.len()]; sizes.len()];
            let (mut p, mut left) = (0usize, sizes.first().copied().unwrap_or(0));
            for id in ids {
                while left == 0 && p + 1 < sizes.len() {
                    p += 1;
                    left = sizes[p];
                }
                if let (Some(row), Some(i)) = (pf.get_mut(p), pos(frags, id)) {
                    row[i] += 1;
                }
                left = left.saturating_sub(1);
            }
            out["pf"] = json!(pf);
        }
    }

    if let Some(ix) = file(files, "index.idx") {
        if let Some(h) = ix.metadata.get("lance:hnsw") {
            let parts: Vec<Value> = serde_json::from_str::<Vec<String>>(h)
                .unwrap_or_default()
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
            out["levels"] = json!(levels);
            out["entry"] = json!(parts
                .iter()
                .map(|p| p["entry_point"].clone())
                .collect::<Vec<_>>());
            out["params"] = parts
                .first()
                .map(|p| p["params"].clone())
                .unwrap_or(Value::Null);
            // Partition 0 enlarged: its rows come first in index.idx.
            if let Some(lo) = levels.first() {
                let n = lo.last().copied().unwrap_or(0);
                if n > 0 && n <= MAX_ROWS {
                    let b = read(store, ix, ReadBatchParams::Range(0..n as usize)).await?;
                    let vid = u32s(&b, "__vector_id");
                    let nb = column(&b, "__neighbors");
                    let mut nbr_len = Vec::new();
                    for a in &nb {
                        if let Some(l) = a.as_list_opt::<i32>() {
                            nbr_len.extend(l.offsets().windows(2).map(|w| (w[1] - w[0]) as u64));
                        }
                    }
                    let mut lv = Vec::new();
                    for k in 0..lo.len().saturating_sub(1) {
                        let (a, z) = (lo[k] as usize, lo[k + 1] as usize);
                        if z <= a {
                            continue;
                        }
                        let cnt = z - a;
                        let avg = nbr_len
                            .get(a..z)
                            .map_or(0.0, |s| s.iter().sum::<u64>() as f64 / cnt as f64);
                        let ids = if cnt <= MAX_LEVEL_IDS {
                            vid.get(a..z).map(|s| s.to_vec())
                        } else {
                            None
                        };
                        lv.push(json!({ "level": k, "count": cnt, "nbr": (avg * 10.0).round() / 10.0, "ids": ids }));
                    }
                    out["p0"] = json!(lv);
                }
            }
        }
    }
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
