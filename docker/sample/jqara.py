"""Write jqara.lance and jqara_questions.lance: a Japanese search sample.

The passages and questions come from JQaRA (hotchpotch/JQaRA, test split):
quiz questions from AI王 (JAQKET) and, for each, 100 candidate passages of
Japanese Wikipedia cut to 400 characters, labelled 1 where the passage helps
answer. "question" and "answers" are CC BY-SA 4.0 (JAQKET); "title" and "text"
are Wikipedia's CC BY-SA 4.0 or GFDL. The tables are written on the user's
machine and are not part of the repository.

Each passage is embedded with the model in EMBED (an ONNX file and a
tokenizer.json from Hugging Face). The spec is stored on the vector field under
"yarimochi:embedding", so yarimochi embeds a query text with the same model.
To use another model, set EMBED_SPEC to a JSON object that overrides keys of
EMBED, for example
EMBED_SPEC='{"model": "hotchpotch/bekko-embedding-v1-a25m"}'.
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.request
from pathlib import Path

import lance
import numpy as np
import onnxruntime as ort
import pyarrow as pa
import pyarrow.parquet as pq
from tokenizers import Tokenizer

TABLE = "jqara"
QUESTIONS = "jqara_questions"
DATASET = "hotchpotch/JQaRA"
DATASET_REVISION = "e8016f8cf40f2fd51145be618ebc5a0963831d42"
SPLIT_FILE = "data/test-00000-of-00001.parquet"

# The keys and defaults are those of yarimochi-core's embed::EmbeddingSpec.
EMBED = {
    "model": "hotchpotch/bekko-embedding-v1-a8m",
    # Empty: the repo's current commit, looked up and recorded at write time.
    "revision": "",
    "onnx": "onnx/model.onnx",
    "tokenizer": "tokenizer.json",
    "pooling": "mean",
    "normalize": True,
    "query_prefix": "",
    "document_prefix": "",
    "max_tokens": 512,
    "source": "text",
}
BATCH = 32


def cache_root() -> Path:
    """Same place as yarimochi: $YARIMOCHI_MODEL_DIR or ~/.cache/yarimochi/models."""
    d = os.environ.get("YARIMOCHI_MODEL_DIR")
    return Path(d) if d else Path.home() / ".cache" / "yarimochi" / "models"


def fetch(url: str, dest: Path) -> Path:
    if dest.is_file():
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_suffix(dest.suffix + ".part")
    print(f"  fetch {url}")
    with urllib.request.urlopen(url) as r, open(part, "wb") as f:
        while chunk := r.read(1 << 20):
            f.write(chunk)
    part.rename(dest)
    return dest


def head_commit(repo: str) -> str:
    with urllib.request.urlopen(f"https://huggingface.co/api/models/{repo}") as r:
        return json.load(r)["sha"]


class Embedder:
    """The model of a spec: tokenizer, ONNX session, pooling, normalization."""

    def __init__(self, spec: dict):
        self.spec = spec
        d = cache_root().joinpath(*spec["model"].split("/"), spec["revision"])
        base = f"https://huggingface.co/{spec['model']}/resolve/{spec['revision']}"
        onnx = fetch(f"{base}/{spec['onnx']}", d / spec["onnx"])
        tok = fetch(f"{base}/{spec['tokenizer']}", d / spec["tokenizer"])
        self.tokenizer = Tokenizer.from_file(str(tok))
        self.tokenizer.enable_truncation(spec["max_tokens"])
        self.tokenizer.enable_padding()
        self.session = ort.InferenceSession(str(onnx), providers=["CPUExecutionProvider"])
        self.inputs = [i.name for i in self.session.get_inputs()]

    def embed(self, texts: list[str]) -> np.ndarray:
        enc = self.tokenizer.encode_batch([self.spec["document_prefix"] + t for t in texts])
        ids = np.array([e.ids for e in enc], dtype=np.int64)
        mask = np.array([e.attention_mask for e in enc], dtype=np.int64)
        feed = {"input_ids": ids, "attention_mask": mask, "token_type_ids": np.zeros_like(ids)}
        h = self.session.run(None, {k: feed[k] for k in self.inputs})[0]
        if self.spec["pooling"] == "mean":
            v = (h * mask[..., None]).sum(1) / np.maximum(mask.sum(1, keepdims=True), 1)
        elif self.spec["pooling"] == "cls":
            v = h[:, 0]
        else:  # last non-padding token
            v = h[np.arange(len(h)), mask.sum(1) - 1]
        if self.spec["normalize"]:
            v = v / np.maximum(np.linalg.norm(v, axis=1, keepdims=True), 1e-12)
        return v.astype(np.float32)


def ensure_fts(out: Path) -> None:
    """A full-text index on text, for hybrid search. ICU's dictionary word
    segmentation splits Japanese into words and is built into lance (no extra
    feature or dictionary file). Stemming and stop words are English only: off.
    Added to an existing table too, so a table written before this needs no rebuild."""
    ds = lance.dataset(str(out / f"{TABLE}.lance"))
    if any(i.name == "text_idx" for i in ds.describe_indices()):
        return
    ds.create_scalar_index(
        "text", "INVERTED", base_tokenizer="icu", stem=False, remove_stop_words=False, with_position=False
    )
    print(f"  v{ds.version:<3} index text INVERTED (icu)")


def make_jqara(out: Path) -> None:
    spec = {**EMBED, **json.loads(os.environ.get("EMBED_SPEC", "{}"))}
    if not spec["revision"]:
        spec["revision"] = head_commit(spec["model"])
    print(f"  model {spec['model']} @ {spec['revision'][:12]}")
    model = Embedder(spec)

    src = cache_root().parent / "datasets" / DATASET / DATASET_REVISION / SPLIT_FILE
    fetch(f"https://huggingface.co/datasets/{DATASET}/resolve/{DATASET_REVISION}/{SPLIT_FILE}", src)
    t = pq.read_table(src).to_pylist()

    # One row per passage (a passage can be a candidate of several questions).
    passages: dict[str, dict] = {}
    questions: dict[str, dict] = {}
    for r in t:
        passages.setdefault(r["passage_row_id"], {"title": r["title"], "text": r["text"]})
        q = questions.setdefault(
            r["q_id"], {"question": r["question"], "answers": r["answers"], "relevant": [], "candidates": []}
        )
        q["candidates"].append(r["passage_row_id"])
        if r["label"]:
            q["relevant"].append(r["passage_row_id"])
    pids = list(passages)
    print(f"  {len(questions)} questions, {len(pids)} passages")

    # Embed in length order, so a batch pads little; then put back in row order.
    texts = [passages[p]["text"] for p in pids]
    order = sorted(range(len(texts)), key=lambda i: len(texts[i]))
    vecs = np.zeros((len(texts), 0), dtype=np.float32)
    t0 = time.time()
    for s in range(0, len(order), BATCH):
        idx = order[s : s + BATCH]
        v = model.embed([texts[i] for i in idx])
        if vecs.shape[1] == 0:
            vecs = np.zeros((len(texts), v.shape[1]), dtype=np.float32)
        vecs[idx] = v
        if (s // BATCH) % 200 == 0:
            done = s + len(idx)
            print(f"  embedded {done}/{len(texts)} ({done / (time.time() - t0):.0f}/s)", flush=True)
    dim = vecs.shape[1]

    vec_field = pa.field("vec", pa.list_(pa.float32(), dim), metadata={"yarimochi:embedding": json.dumps(spec)})
    schema = pa.schema(
        [pa.field("id", pa.int64()), pa.field("title", pa.string()), pa.field("text", pa.string()),
         pa.field("passage_id", pa.string()), vec_field]
    )
    table = pa.Table.from_arrays(
        [
            pa.array(range(len(pids)), pa.int64()),
            pa.array([passages[p]["title"] for p in pids]),
            pa.array(texts),
            pa.array(pids),
            pa.FixedSizeListArray.from_arrays(pa.array(vecs.reshape(-1)), dim),
        ],
        schema=schema,
    )
    ds = lance.write_dataset(table, str(out / f"{TABLE}.lance"))
    print(f"  v{ds.version:<3} create {len(pids)} passages")
    # Normalized vectors: cosine. About sqrt(rows) partitions.
    parts = max(16, int(len(pids) ** 0.5))
    ds.create_index("vec", index_type="IVF_PQ", metric="cosine", num_partitions=parts, num_sub_vectors=dim // 8)
    print(f"  v{ds.version:<3} index vec IVF_PQ (cosine, {parts} partitions)")
    ds.create_scalar_index("passage_id", index_type="BTREE")
    print(f"  v{ds.version:<3} index passage_id BTREE")
    ensure_fts(out)

    qs = list(questions.items())
    qt = pa.table(
        {
            "q_id": [k for k, _ in qs],
            "question": [q["question"] for _, q in qs],
            "answers": pa.array([q["answers"] for _, q in qs], pa.list_(pa.string())),
            "relevant": pa.array([q["relevant"] for _, q in qs], pa.list_(pa.string())),
            "candidates": pa.array([q["candidates"] for _, q in qs], pa.list_(pa.string())),
        }
    )
    lance.write_dataset(qt, str(out / f"{QUESTIONS}.lance"))
    print(f"  wrote {QUESTIONS}.lance ({len(qs)} questions)")


if __name__ == "__main__":
    make_jqara(Path(sys.argv[1]))
