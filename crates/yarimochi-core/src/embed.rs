//! Query embeddings, with the model the table says its vectors came from.
//!
//! A vector column names its model in the field metadata under [`META_KEY`]
//! (a JSON [`EmbeddingSpec`]: Hugging Face repo, revision, ONNX file,
//! pooling, ...). Tables written by LanceDB's embedding registry carry
//! `embedding_functions` in the schema metadata instead; a sentence-transformers
//! or huggingface entry is read as a spec with the defaults below. Nothing about
//! a particular model is built in: changing the model means writing another spec.
//!
//! The model runs through ONNX Runtime (`ort`, loaded from `ORT_DYLIB_PATH`) and
//! the repo's `tokenizer.json`. Files are fetched from Hugging Face on first use
//! into the model cache ([`cache_root`]) and reused after that. The dataset is
//! never written.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use lance::datatypes::Schema;
use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use tokenizers::{PaddingParams, Tokenizer, TruncationParams};

use crate::error::{Error, Result};

/// Field metadata key of a vector column's [`EmbeddingSpec`].
pub const META_KEY: &str = "yarimochi:embedding";

/// How to turn a text into the vectors of one column.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EmbeddingSpec {
    /// Hugging Face repo id, e.g. `hotchpotch/bekko-embedding-v1-a8m`.
    pub model: String,
    /// Commit (or branch) of the repo the vectors were made with.
    #[serde(default = "default_revision")]
    pub revision: String,
    /// Path of the ONNX model in the repo.
    #[serde(default = "default_onnx")]
    pub onnx: String,
    #[serde(default = "default_tokenizer")]
    pub tokenizer: String,
    #[serde(default)]
    pub pooling: Pooling,
    /// L2-normalize the pooled vector.
    #[serde(default = "yes")]
    pub normalize: bool,
    /// Put before a query text / a document text.
    #[serde(default)]
    pub query_prefix: String,
    #[serde(default)]
    pub document_prefix: String,
    /// Tokens kept from a text, special tokens included.
    #[serde(default = "default_max_tokens")]
    pub max_tokens: usize,
    /// The column the vectors were made from, if known.
    #[serde(default)]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Pooling {
    /// Mean of the token vectors, padding left out.
    #[default]
    Mean,
    /// The first token's vector.
    Cls,
    /// The last non-padding token's vector.
    Last,
}

fn default_revision() -> String {
    "main".into()
}
fn default_onnx() -> String {
    "onnx/model.onnx".into()
}
fn default_tokenizer() -> String {
    "tokenizer.json".into()
}
fn default_max_tokens() -> usize {
    512
}
fn yes() -> bool {
    true
}

/// Which side of a search a text is on; picks the prefix.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Side {
    Query,
    Document,
}

/// The spec of vector column `column`: its field metadata, else LanceDB's
/// `embedding_functions` in the schema metadata. `None` if neither names a model.
pub fn spec_for(schema: &Schema, column: &str) -> Result<Option<EmbeddingSpec>> {
    let field = schema
        .field(column)
        .ok_or_else(|| Error::NotFound(format!("column {column}")))?;
    if let Some(json) = field.metadata.get(META_KEY) {
        return serde_json::from_str(json)
            .map(Some)
            .map_err(|e| Error::BadRequest(format!("{META_KEY} of {column}: {e}")));
    }
    let Some(json) = schema.metadata.get("embedding_functions") else {
        return Ok(None);
    };
    let entries: Vec<serde_json::Value> = serde_json::from_str(json)
        .map_err(|e| Error::BadRequest(format!("embedding_functions: {e}")))?;
    for e in entries {
        if e["vector_column"].as_str() != Some(column) {
            continue;
        }
        let kind = e["name"].as_str().unwrap_or_default();
        let name = e["model"]["name"].as_str().unwrap_or_default();
        if !matches!(kind, "sentence-transformers" | "huggingface") || name.is_empty() {
            return Err(Error::BadRequest(format!(
                "{column} was embedded with LanceDB's {kind} function; only models on Hugging Face with an ONNX file can run here"
            )));
        }
        // sentence-transformers names its own models without the org.
        let model = if name.contains('/') {
            name.to_string()
        } else {
            format!("sentence-transformers/{name}")
        };
        return Ok(Some(EmbeddingSpec {
            model,
            revision: default_revision(),
            onnx: default_onnx(),
            tokenizer: default_tokenizer(),
            pooling: Pooling::Mean,
            normalize: e["model"]["normalize"].as_bool().unwrap_or(true),
            query_prefix: String::new(),
            document_prefix: String::new(),
            max_tokens: default_max_tokens(),
            source: e["source_column"].as_str().map(String::from),
        }));
    }
    Ok(None)
}

/// Where model files are kept: `$YARIMOCHI_MODEL_DIR`, else `~/.cache/yarimochi/models`.
pub fn cache_root() -> PathBuf {
    if let Some(d) = std::env::var_os("YARIMOCHI_MODEL_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(d);
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default();
    home.join(".cache").join("yarimochi").join("models")
}

/// The directory of one model revision in the cache.
pub fn model_dir(spec: &EmbeddingSpec) -> PathBuf {
    let mut d = cache_root();
    for part in spec.model.split('/') {
        d.push(part);
    }
    d.push(&spec.revision);
    d
}

/// Downloads the ONNX file and the tokenizer if they are not in the cache.
/// Returns the bytes downloaded.
async fn fetch(spec: &EmbeddingSpec) -> Result<u64> {
    let dir = model_dir(spec);
    let mut got = 0;
    for file in [&spec.onnx, &spec.tokenizer] {
        let path = dir.join(file);
        if path.is_file() {
            continue;
        }
        let url = format!(
            "https://huggingface.co/{}/resolve/{}/{}",
            spec.model, spec.revision, file
        );
        let mut res = reqwest::get(&url)
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| Error::BadRequest(format!("cannot fetch {url}: {e}")))?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // Written to a side file first, so a broken download is never taken for the model.
        let part = path.with_extension("part");
        let mut out = std::fs::File::create(&part)?;
        while let Some(chunk) = res
            .chunk()
            .await
            .map_err(|e| Error::BadRequest(format!("cannot fetch {url}: {e}")))?
        {
            std::io::Write::write_all(&mut out, &chunk)?;
            got += chunk.len() as u64;
        }
        std::fs::rename(&part, &path)?;
    }
    Ok(got)
}

/// A loaded model.
pub struct Embedder {
    pub spec: EmbeddingSpec,
    session: Mutex<Session>,
    tokenizer: Tokenizer,
    input_names: Vec<String>,
}

/// What embedding one query took, for the Query view.
#[derive(Debug, Clone, Serialize)]
pub struct EmbedInfo {
    pub model: String,
    pub revision: String,
    pub dim: usize,
    /// Tokens of the query text, special tokens included.
    pub tokens: usize,
    pub pooling: Pooling,
    pub normalize: bool,
    /// Bytes fetched from Hugging Face for this query (0 when cached).
    pub downloaded: u64,
    /// Loading the model (0 when it was already loaded), and running it.
    pub load_ms: f64,
    pub embed_ms: f64,
}

static ENV: OnceLock<std::result::Result<ort::environment::Environment, String>> = OnceLock::new();
static LOADED: OnceLock<Mutex<HashMap<PathBuf, Arc<Embedder>>>> = OnceLock::new();

/// ONNX Runtime, loaded once from `ORT_DYLIB_PATH`.
fn environment() -> Result<&'static ort::environment::Environment> {
    ENV.get_or_init(|| {
        let path = std::env::var("ORT_DYLIB_PATH")
            .ok()
            .filter(|p| !p.is_empty())
            .ok_or_else(|| {
                "ORT_DYLIB_PATH is not set; point it at libonnxruntime (the Nix shell sets it)"
                    .to_string()
            })?;
        ort::init_from(&path)
            .map_err(|e| format!("cannot load ONNX Runtime from {path}: {e}"))?
            .with_name("yarimochi")
            .build()
            .map_err(|e| e.to_string())
    })
    .as_ref()
    .map_err(|e| Error::BadRequest(e.clone()))
}

fn model_err(e: impl std::fmt::Display) -> Error {
    Error::BadRequest(format!("embedding model: {e}"))
}

impl Embedder {
    /// Loads the model files in `dir`.
    pub fn load(spec: EmbeddingSpec, dir: &Path) -> Result<Self> {
        let env = environment()?;
        let session = Session::builder(env)
            .map_err(model_err)?
            .commit_from_file(dir.join(&spec.onnx))
            .map_err(model_err)?;
        let input_names = session
            .inputs()
            .iter()
            .map(|i| i.name().to_string())
            .collect();
        let mut tokenizer = Tokenizer::from_file(dir.join(&spec.tokenizer)).map_err(model_err)?;
        tokenizer
            .with_truncation(Some(TruncationParams {
                max_length: spec.max_tokens,
                ..Default::default()
            }))
            .map_err(model_err)?;
        tokenizer.with_padding(Some(PaddingParams::default()));
        Ok(Self {
            spec,
            session: Mutex::new(session),
            tokenizer,
            input_names,
        })
    }

    /// Embeds `texts`; returns the vectors and each text's token count.
    pub fn embed(&self, texts: &[&str], side: Side) -> Result<(Vec<Vec<f32>>, Vec<usize>)> {
        let prefix = match side {
            Side::Query => &self.spec.query_prefix,
            Side::Document => &self.spec.document_prefix,
        };
        let inputs: Vec<String> = texts.iter().map(|t| format!("{prefix}{t}")).collect();
        let enc = self
            .tokenizer
            .encode_batch(inputs, true)
            .map_err(model_err)?;
        let (n, len) = (enc.len(), enc.first().map_or(0, |e| e.len()));
        let ids: Vec<i64> = enc
            .iter()
            .flat_map(|e| e.get_ids().iter().map(|&x| x as i64))
            .collect();
        let mask: Vec<i64> = enc
            .iter()
            .flat_map(|e| e.get_attention_mask().iter().map(|&x| x as i64))
            .collect();
        let tokens = enc
            .iter()
            .map(|e| e.get_attention_mask().iter().filter(|&&m| m == 1).count())
            .collect();
        let mut feed: Vec<(
            std::borrow::Cow<'_, str>,
            ort::session::SessionInputValue<'_>,
        )> = Vec::new();
        for name in &self.input_names {
            let data = match name.as_str() {
                "input_ids" => ids.clone(),
                "attention_mask" => mask.clone(),
                // BERT-style models also take segment ids; one segment here.
                "token_type_ids" => vec![0; ids.len()],
                other => return Err(model_err(format!("unknown model input {other}"))),
            };
            let t = Tensor::from_array((vec![n as i64, len as i64], data)).map_err(model_err)?;
            feed.push((name.clone().into(), t.into()));
        }
        let mut session = self.session.lock().map_err(|_| model_err("session lock"))?;
        let out = session.run(feed).map_err(model_err)?;
        let (shape, hidden) = out[0].try_extract_tensor::<f32>().map_err(model_err)?;
        if shape.len() != 3 {
            return Err(model_err(format!(
                "expected token vectors [batch, tokens, dim], got {shape:?}"
            )));
        }
        let dim = shape[2] as usize;
        Ok((
            pool(
                hidden,
                &mask,
                n,
                len,
                dim,
                self.spec.pooling,
                self.spec.normalize,
            ),
            tokens,
        ))
    }
}

/// Pools `[n, len, dim]` token vectors to `[n, dim]`, skipping padding (mask 0).
fn pool(
    hidden: &[f32],
    mask: &[i64],
    n: usize,
    len: usize,
    dim: usize,
    pooling: Pooling,
    normalize: bool,
) -> Vec<Vec<f32>> {
    (0..n)
        .map(|b| {
            let tok = |t: usize| &hidden[(b * len + t) * dim..(b * len + t + 1) * dim];
            let live: Vec<usize> = (0..len).filter(|&t| mask[b * len + t] != 0).collect();
            let mut v = vec![0f32; dim];
            match pooling {
                Pooling::Mean => {
                    for &t in &live {
                        for (a, x) in v.iter_mut().zip(tok(t)) {
                            *a += x;
                        }
                    }
                    let k = live.len().max(1) as f32;
                    v.iter_mut().for_each(|a| *a /= k);
                }
                Pooling::Cls => v.copy_from_slice(tok(0)),
                Pooling::Last => v.copy_from_slice(tok(live.last().copied().unwrap_or(0))),
            }
            if normalize {
                let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
                if norm > 0.0 {
                    v.iter_mut().for_each(|a| *a /= norm);
                }
            }
            v
        })
        .collect()
}

/// Embeds one query text with `spec`, fetching and loading the model if needed.
pub async fn embed_query(spec: &EmbeddingSpec, text: &str) -> Result<(Vec<f32>, EmbedInfo)> {
    let downloaded = fetch(spec).await?;
    let dir = model_dir(spec);
    let t0 = Instant::now();
    let cache = LOADED.get_or_init(Default::default);
    let cached = cache
        .lock()
        .map_err(|_| model_err("cache lock"))?
        .get(&dir)
        .cloned();
    let embedder = match cached {
        Some(e) => e,
        None => {
            let (s, d) = (spec.clone(), dir.clone());
            let e = Arc::new(
                tokio::task::spawn_blocking(move || Embedder::load(s, &d))
                    .await
                    .map_err(model_err)??,
            );
            cache
                .lock()
                .map_err(|_| model_err("cache lock"))?
                .insert(dir.clone(), e.clone());
            e
        }
    };
    let load_ms = t0.elapsed().as_secs_f64() * 1e3;
    let t1 = Instant::now();
    let (e, q) = (embedder.clone(), text.to_string());
    let (mut vecs, tokens) =
        tokio::task::spawn_blocking(move || e.embed(&[q.as_str()], Side::Query))
            .await
            .map_err(model_err)??;
    let v = vecs.pop().ok_or_else(|| model_err("no vector"))?;
    let info = EmbedInfo {
        model: spec.model.clone(),
        revision: spec.revision.clone(),
        dim: v.len(),
        tokens: tokens.first().copied().unwrap_or(0),
        pooling: spec.pooling,
        normalize: spec.normalize,
        downloaded,
        load_ms,
        embed_ms: t1.elapsed().as_secs_f64() * 1e3,
    };
    Ok((v, info))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use lance::dataset::{Dataset, WriteParams};
    use lance::deps::arrow_array::{
        FixedSizeListArray, Float32Array, RecordBatch, RecordBatchIterator, StringArray,
    };
    use lance::deps::arrow_schema::{DataType, Field, Schema as ArrowSchema};

    use super::*;

    struct TempDir(PathBuf);

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn pooling_skips_padding_and_normalizes() {
        // two texts, 3 tokens, dim 2; the second text has one padding token
        let hidden = [1., 0., 3., 0., 5., 0., 0., 2., 0., 4., 9., 9.];
        let mask = [1, 1, 1, 1, 1, 0];
        let mean = pool(&hidden, &mask, 2, 3, 2, Pooling::Mean, false);
        assert_eq!(mean, vec![vec![3., 0.], vec![0., 3.]]);
        let last = pool(&hidden, &mask, 2, 3, 2, Pooling::Last, false);
        assert_eq!(last[1], vec![0., 4.], "last non-padding token");
        let cls = pool(&hidden, &mask, 2, 3, 2, Pooling::Cls, true);
        assert_eq!(cls[0], vec![1., 0.]);
        let unit = pool(&[3., 4.], &[1], 1, 1, 2, Pooling::Mean, true);
        assert_eq!(unit[0], vec![0.6, 0.8]);
    }

    /// The spec comes from the field metadata, else from LanceDB's schema metadata.
    #[tokio::test]
    async fn spec_is_read_from_the_vector_field_or_lancedb_metadata() {
        let dir = TempDir(std::env::temp_dir().join(format!(
            "yarimochi-embed-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
        )));
        let spec = r#"{"model":"org/m","revision":"abc","pooling":"cls","query_prefix":"q: ","source":"text"}"#;
        let item = Arc::new(Field::new("item", DataType::Float32, true));
        let vec_field = Field::new("vec", DataType::FixedSizeList(item.clone(), 2), true)
            .with_metadata([(META_KEY.to_string(), spec.to_string())].into());
        let other = Field::new("other", DataType::FixedSizeList(item.clone(), 2), true);
        let lancedb = r#"[{"name":"sentence-transformers","model":{"name":"all-MiniLM-L6-v2","normalize":false},"source_column":"text","vector_column":"other"}]"#;
        let schema = Arc::new(
            ArrowSchema::new(vec![
                Field::new("text", DataType::Utf8, false),
                vec_field,
                other,
            ])
            .with_metadata([("embedding_functions".to_string(), lancedb.to_string())].into()),
        );
        let fsl = |v: Vec<f32>| {
            Arc::new(FixedSizeListArray::new(
                item.clone(),
                2,
                Arc::new(Float32Array::from(v)),
                None,
            ))
        };
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec!["a"])),
                fsl(vec![1., 0.]),
                fsl(vec![0., 1.]),
            ],
        )
        .unwrap();
        let root = dir.0.join("t.lance");
        Dataset::write(
            RecordBatchIterator::new([Ok(batch)], schema),
            root.to_str().unwrap(),
            Some(WriteParams::default()),
        )
        .await
        .unwrap();
        let ds = Dataset::open(root.to_str().unwrap()).await.unwrap();

        let s = spec_for(ds.schema(), "vec").unwrap().unwrap();
        assert_eq!((s.model.as_str(), s.revision.as_str()), ("org/m", "abc"));
        assert_eq!(
            (s.pooling, s.normalize, s.max_tokens),
            (Pooling::Cls, true, 512)
        );
        assert_eq!(
            (s.onnx.as_str(), s.query_prefix.as_str()),
            ("onnx/model.onnx", "q: ")
        );

        let l = spec_for(ds.schema(), "other").unwrap().unwrap();
        assert_eq!(l.model, "sentence-transformers/all-MiniLM-L6-v2");
        assert!(!l.normalize);
        assert_eq!(l.source.as_deref(), Some("text"));

        assert!(spec_for(ds.schema(), "text").unwrap().is_none());
    }

    /// Runs the real model against vectors computed in Python with the same ONNX
    /// file. Needs ORT_DYLIB_PATH and the model (fetched on first run):
    /// `cargo test -p yarimochi-core embed -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn bekko_matches_python_onnxruntime() {
        let spec: EmbeddingSpec = serde_json::from_str(
            r#"{"model":"hotchpotch/bekko-embedding-v1-a8m","revision":"c721113d59a1d91b447450324f51c4b3332c924a"}"#,
        )
        .unwrap();
        let (q, info) = embed_query(&spec, "日本で一番高い山は？").await.unwrap();
        assert_eq!((info.dim, info.tokens), (384, 8));
        let want = [-0.11881f32, 0.01603, -0.09124, -0.08188, -0.02122];
        for (a, b) in q.iter().zip(want) {
            assert!((a - b).abs() < 1e-4, "{a} vs {b}");
        }
        let (d, _) = embed_query(&spec, "富士山は日本の最高峰で、標高は3776メートルである。")
            .await
            .unwrap();
        let cos: f32 = q.iter().zip(&d).map(|(a, b)| a * b).sum();
        assert!((cos - 0.5335).abs() < 1e-3, "{cos}");
    }
}
