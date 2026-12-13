"""Write the learning sample LanceDB database used by yarimochi.

Follows the "学習用サンプルデータ" section of docs/design.md: columns chosen so
that each encoding shows up, and an operation history that leaves several
versions, fragments, deletion files, an added column, indices, unindexed rows
and tags behind.

A second table, blobs.lance, holds a blob v2 column with values of every
storage kind (inline, packed, dedicated, external) in two fragments, and a
delete that leaves sidecar bytes no live row uses.

A third, jqara.lance (with jqara_questions.lance), is a Japanese search sample:
Wikipedia passages from JQaRA embedded with an embedding model, for
`nearest(vec, text('...'))` in the Query view (see jqara.py).

Usage: python make_sample.py OUT_DIR

OUT_DIR becomes a LanceDB directory containing demo.lance, blobs.lance and
jqara.lance. An existing table is never overwritten: it is skipped and the
others are written.
"""

from __future__ import annotations

import sys
from pathlib import Path

import lance
import lancedb
import numpy as np
import pyarrow as pa
from lancedb.index import FTS, Bitmap, BTree, HnswSq, IvfPq, LabelList

import jqara

TABLE = "demo"
BLOB_TABLE = "blobs"
SEED = 42

CATEGORIES = [f"cat_{i}" for i in range(10)]
LABELS = ["red", "green", "blue", "small", "large", "new", "old", "hot", "cold", "rare"]
WORDS = (
    "the a lance table stores columns in fragments and each fragment holds data files "
    "while a manifest lists which fragments make up one version of the dataset so "
    "readers see a consistent snapshot even when writers append delete or compact rows"
).split()
N_CLUSTERS = 16

SCHEMA = pa.schema(
    [
        pa.field("id", pa.int64()),
        pa.field("small_int", pa.int32()),
        pa.field("category", pa.string()),
        pa.field("status", pa.int8()),
        pa.field("text", pa.string()),
        pa.field("price", pa.float64()),
        pa.field(
            "price_zstd",
            pa.float64(),
            metadata={"lance-encoding:compression": "zstd"},
        ),
        pa.field("created_at", pa.timestamp("us")),
        pa.field("const_col", pa.int32()),
        pa.field("null_col", pa.string()),
        pa.field("tags", pa.list_(pa.string())),
        pa.field("vec_small", pa.list_(pa.float32(), 16)),
        pa.field("embedding", pa.list_(pa.float32(), 128)),
    ]
)


def make_batch(rng: np.random.Generator, centers: np.ndarray, start: int, n: int) -> pa.Table:
    ids = np.arange(start, start + n, dtype=np.int64)
    price = rng.random(n) * 1000.0
    # Runs of 1,000 identical values so that RLE has something to do.
    status = np.repeat(rng.integers(0, 4, size=n // 1000 + 1), 1000)[:n].astype(np.int8)
    text = [" ".join(rng.choice(WORDS, size=rng.integers(8, 20))) for _ in range(n)]
    tags = [list(rng.choice(LABELS, size=rng.integers(0, 6), replace=False)) for _ in range(n)]
    created_at = np.datetime64("2026-01-01T00:00:00", "us") + ids * np.timedelta64(1, "s")
    vec_small = rng.standard_normal((n, 16), dtype=np.float32)
    cluster = rng.integers(0, N_CLUSTERS, size=n)
    embedding = centers[cluster] + 0.1 * rng.standard_normal((n, 128), dtype=np.float32)

    def fsl(arr: np.ndarray, dim: int) -> pa.FixedSizeListArray:
        return pa.FixedSizeListArray.from_arrays(pa.array(arr.reshape(-1), pa.float32()), dim)

    return pa.Table.from_arrays(
        [
            pa.array(ids),
            pa.array(rng.integers(0, 101, size=n, dtype=np.int32)),
            pa.array(rng.choice(CATEGORIES, size=n)),
            pa.array(status),
            pa.array(text),
            pa.array(price),
            pa.array(price),
            pa.array(created_at),
            pa.array(np.full(n, 7, dtype=np.int32)),
            pa.nulls(n, pa.string()),
            pa.array(tags, pa.list_(pa.string())),
            fsl(vec_small, 16),
            fsl(embedding, 128),
        ],
        schema=SCHEMA,
    )


def step(table, message: str) -> None:
    print(f"  v{table.version:<3} {message}  ({table.count_rows()} rows)")


def try_step(table, message: str, fn) -> None:
    """Runs an optional step; a failure is reported but does not stop the script."""
    try:
        fn()
        step(table, message)
    except Exception as e:  # noqa: BLE001 - keep going, report what failed
        print(f"  skip {message}: {type(e).__name__}: {e}", file=sys.stderr)


def make_blobs(out: Path) -> None:
    """Writes blobs.lance. lance's default thresholds decide the kind: up to
    64 KiB inline, up to 4 MiB packed, above that dedicated."""
    path = out / f"{BLOB_TABLE}.lance"
    rng = np.random.default_rng(SEED)
    # The external value points at a file next to the tables. lance does not
    # copy it; the descriptor keeps the absolute URI.
    ext_dir = out / "external"
    ext_dir.mkdir(exist_ok=True)
    schema = pa.schema([pa.field("id", pa.int64()), pa.field("name", pa.string()), lance.blob_field("payload")])

    def batch(start: int, sizes: list) -> pa.Table:
        values, names = [], []
        for i, size in enumerate(sizes):
            if size is None:
                values.append(None)
                names.append(None)
            elif isinstance(size, str):
                f = ext_dir / size
                f.write_bytes(rng.bytes(200_000))
                values.append(f.resolve().as_uri())
                names.append(size)
            else:
                values.append(rng.bytes(size))
                names.append(f"obj_{start + i:03d}.bin")
        return pa.table(
            [pa.array(range(start, start + len(sizes)), pa.int64()), pa.array(names, pa.string()), lance.blob_array(values)],
            schema=schema,
        )

    kib, mib = 1024, 1024 * 1024
    first = (
        [kib * k for k in (1, 3, 6, 10, 15, 20, 28, 36, 44, 50, 58, 63)]  # inline
        + [kib * k for k in (100, 180, 300, 450, 700, 1000, 1500, 2500)]  # packed
        + [5 * mib, 6 * mib]  # dedicated
        + ["clip_000.bin", None]  # external, null
    )
    second = (
        [kib * k for k in (2, 8, 16, 32, 48, 60)]
        + [kib * k for k in (120, 400, 900, 3000)]
        + [int(4.5 * mib)]
        + ["clip_001.bin"]
    )
    params = dict(data_storage_version="2.2", allow_external_blob_outside_bases=True)
    ds = lance.write_dataset(batch(0, first), str(path), **params)
    print(f"  v{ds.version:<3} create {len(first)} rows")
    ds = lance.write_dataset(batch(len(first), second), str(path), mode="append", **params)
    print(f"  v{ds.version:<3} append {len(second)} rows")
    # One packed and one dedicated value: their bytes stay in the sidecar files.
    ds.delete("id = 14 OR id = 21")
    print(f"  v{ds.version:<3} delete rows 14 (packed) and 21 (dedicated)  ({ds.count_rows()} rows)")


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)

    if (out / f"{BLOB_TABLE}.lance").exists():
        print(f"skip {out / (BLOB_TABLE + '.lance')}: already exists")
    else:
        print(f"pylance {lance.__version__}, writing {out / (BLOB_TABLE + '.lance')}")
        make_blobs(out)

    if (out / f"{jqara.TABLE}.lance").exists():
        print(f"skip {out / (jqara.TABLE + '.lance')}: already exists")
        jqara.ensure_fts(out)
    else:
        print(f"writing {out / (jqara.TABLE + '.lance')}")
        jqara.make_jqara(out)

    if (out / f"{TABLE}.lance").exists():
        print(f"skip {out / (TABLE + '.lance')}: already exists")
        return 0

    rng = np.random.default_rng(SEED)
    centers = rng.standard_normal((N_CLUSTERS, 128), dtype=np.float32)
    db = lancedb.connect(str(out))
    print(f"lancedb {lancedb.__version__}, writing {out / (TABLE + '.lance')}")

    # 1. Create with 40,000 rows.
    table = db.create_table(TABLE, make_batch(rng, centers, 0, 40_000))
    step(table, "create 40,000 rows")

    # 2. Append 20,000 rows three times (one new fragment each).
    next_id = 40_000
    for _ in range(3):
        table.add(make_batch(rng, centers, next_id, 20_000))
        next_id += 20_000
        step(table, "append 20,000 rows")
    after_appends = table.version

    # 3. A sparse delete and a dense delete (most of the second fragment).
    table.delete("id % 997 = 0")
    step(table, "delete sparse rows (id % 997 = 0)")
    table.delete("id >= 40000 AND id < 58000")
    step(table, "delete dense rows (id 40000..57999)")

    # 4. Update some rows.
    table.update(where="id % 1000 = 1", values={"small_int": -1})
    step(table, "update rows (id % 1000 = 1)")

    # 5. Add a column (adds a data file to every existing fragment).
    table.add_columns({"score": "CAST(small_int AS DOUBLE) * 1.5"})
    step(table, "add column score")

    # 6. Indices. Each one is optional so that one API change does not lose the rest.
    indices = [
        ("embedding", "IVF_PQ", IvfPq(distance_type="l2", num_partitions=64, num_sub_vectors=16)),
        ("vec_small", "IVF_HNSW_SQ", HnswSq(distance_type="l2", num_partitions=16)),
        ("id", "BTREE", BTree()),
        ("category", "BITMAP", Bitmap()),
        ("tags", "LABEL_LIST", LabelList()),
        ("text", "INVERTED", FTS()),
    ]
    for column, kind, config in indices:
        try_step(
            table,
            f"index {column} {kind}",
            lambda c=column, cfg=config: table.create_index(c, config=cfg),
        )

    # 7. Append after indexing (leaves unindexed rows).
    batch = make_batch(rng, centers, next_id, 5_000).append_column(
        pa.field("score", pa.float64()), pa.nulls(5_000, pa.float64())
    )
    table.add(batch)
    step(table, "append 5,000 rows after indexing")

    # 8. Tags on intermediate versions.
    try_step(
        table,
        f"tag after-appends -> v{after_appends}",
        lambda: table.tags.create("after-appends", after_appends),
    )
    try_step(
        table,
        f"tag indexed -> v{table.version}",
        lambda: table.tags.create("indexed", table.version),
    )

    print("done")
    return 0


if __name__ == "__main__":
    sys.exit(main())
