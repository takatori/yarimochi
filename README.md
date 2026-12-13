<p align="center">
  <img src="assets/logo/icon.svg" width="128" height="128" alt="yarimochi: a spear pointing at a grid of fragments">
</p>

<h1 align="center">yarimochi</h1>

<p align="center">
  <strong>See how a Lance table really sits on disk.<br>Manifests, fragments, data files, pages and indices, drawn from the bytes themselves.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/rust-1.100-dea584" alt="Rust 1.100">
  <img src="https://img.shields.io/badge/lance-15.0.0-ff5a36" alt="lance 15.0.0">
  <img src="https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue" alt="License: MIT OR Apache-2.0">
  <img src="https://img.shields.io/badge/status-v0.1%20in%20progress-8b939e" alt="status: v0.1 in progress">
</p>

<p align="center">
  English | <a href="README.ja.md">日本語</a>
</p>

---

yarimochi is a read-only viewer for [Lance](https://lance.org) / [LanceDB](https://lancedb.com) tables. It does not show your data; it shows how the data is stored: which versions exist, which fragments and files each version points to, how each column is split into pages and encoded, and which fragments each index covers. A small Rust server reads the table with the lance crates and serves a web UI to your browser.

<p align="center">
  <img src="assets/screenshots/map.png" width="800" alt="The table map: the manifest on top, one row per fragment, one cell per column with its encoding and size, purple bands for index coverage and an unindexed fragment framed in vermilion">
</p>

## Why

LanceDB OSS is embedded: a table is just a directory. That makes it easy to use and hard to see. When a table grows slow or large, the answers are in the files, and they are not easy to read.

- **One map of the table** — fragments as rows, columns as cells, data files as frames, index coverage as bands. Click any box to go down into it.
- **Down to the bytes** — the footer, the offset tables, the column metadata, and each page with its buffers, chunks and encodings (mini-block, full-zip, constant; bitpacking, FSST, dictionary, rle, …).
- **Across versions** — pick a version and the same place is shown as it was; switch on the diff to see which files that commit added.
- **Hands off your data** — it never writes to the dataset, and the server listens on `127.0.0.1` only.

```mermaid
flowchart LR
  B["🌐 browser"] -->|"HTTP · JSON"| S
  subgraph Y["yarimochi"]
    S["server · axum"]
    C["inspect layer · yarimochi-core"]
    S --> C
  end
  C -->|"lance 15.0.0"| D
  subgraph D["table.lance/"]
    V["_versions/ · manifests"]
    F["data/ · .lance files"]
    X["_deletions/"]
    I["_indices/"]
  end
```

## Screens

The URL is the place, so every view can be linked. Lance's own terms are used as they are: manifest, fragment, data file, page, buffer, chunk.

<p align="center">
  <img src="assets/screenshots/column.png" width="800" alt="A column: each page drawn as boxes inside boxes, miniblock meta, miniblock data with chunk 0 opened into header, rep, def and values, the dictionary and the repetition index">
</p>

<p align="center">
  <img src="assets/screenshots/data-file.png" width="800" alt="A data file: the byte map with data pages and the tail, the 40-byte footer and the offset tables">
</p>

| Screen | What it shows |
| --- | --- |
| Map | The manifest, the schema, every fragment and data file, the encoding and size of each column per file, index coverage. With the diff on, the files the chosen version added. |
| Storage | Every file in the directory as a treemap; files the latest version no longer references are marked. |
| Fragments | Data files, the deletion file, physical, deleted and live rows, the indices that cover it. |
| Data Files | The byte map, the footer, the offset tables and the column metadata, in the order a reader follows them. |
| Columns | All columns with sizes and compression ratios, and the pages of one column drawn for every data file. |
| Indices | Every index with its type, column, the version it was built on, rows, files, size and coverage. |
| Index Structure | One index drawn by type (BTree pages, Bitmap keys, IVF partitions and HNSW levels, inverted tokens), and every file of it with its byte layout. |
| Query | Run a filter, a full-text search or a nearest search once; see the plan as a tree (root on top, like DataFusion's `EXPLAIN FORMAT tree`), and per step the files it read with the ranges, its time, and what it did inside the index. |

Optimize is designed and on the way.

## Quick Start

You need [Nix](https://nixos.org) (with flakes) and, for the sample table, Docker. Rust, `protoc`, `just` and ONNX Runtime (for query embeddings) come from the flake.

```bash
direnv allow     # or: nix develop
just sample      # write a sample LanceDB to ./sample_db: demo (15 versions, 6 indices), blobs (blob v2)
                 # and jqara (Japanese Wikipedia passages with embeddings, from JQaRA)
just serve       # open http://127.0.0.1:8080
```

Point it at your own tables with `just serve /path/to/lancedb`. In Query, `nearest(vec, text('...'), k = 10)` embeds the text with the model the vector column names in its field metadata (`yarimochi:embedding`, or LanceDB's `embedding_functions` for a sentence-transformers model), fetched from Hugging Face on first use into `~/.cache/yarimochi/models`. `hybrid(vec, text, '...', k = 10)` runs that vector search and a full-text search and fuses them by reciprocal rank (RRF), as LanceDB does. Outside the Nix shell, set `ORT_DYLIB_PATH` to an ONNX Runtime library (1.31 or later). The first build compiles lance and takes a few minutes. `just` alone lists every recipe.

```bash
just storage     # what the files of ./sample_db add up to, by kind
just check       # tests, clippy and rustfmt
just deny        # dependency advisories, licenses and sources (cargo-deny)
```

## Documentation

- [Design](docs/design.md): what yarimochi is for, and the views
- [Handover](docs/handover.md): decisions, open questions and what comes next
- [API notes](docs/api-notes.md): what the lance 15.0.0 API returns on real data
- [AGENTS.md](AGENTS.md): rules for coding agents working here

The documents are in Japanese.

## License

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or [MIT license](LICENSE-MIT), at your option.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in this work by you, as defined in the Apache-2.0 license, shall be dual licensed as above, without any additional terms or conditions.

---

<sub>A <i>yarimochi</i> (槍持ち) was the attendant who carried his lord's spear, kept it and handed it over when it was needed. Lance is the spear.</sub>
