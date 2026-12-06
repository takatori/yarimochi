# lance API の実地確認メモ(フェーズ 0)

2026-12-06 時点。lance 15.0.0 を使い、`docker/sample` で作った `sample_db/demo.lance` に対して確かめた結果です。
API を呼ぶプログラムは `crates/yarimochi-core/examples/probe.rs` にあります。

```bash
cargo run -p yarimochi-core --example probe -- ./sample_db/demo.lance
```

## ビルド

| 項目 | 結果 |
| --- | --- |
| 固定したバージョン | `lance = "=15.0.0"`(ワークスペースの `Cargo.toml`)。サンプルを書いた pylance 15.0.0 と同じ |
| Rust | 1.100.1(`rust-toolchain.toml`) |
| 初回ビルド | `cargo build -p yarimochi-core` が 4 分 36 秒(Apple Silicon、debug)。2 回目以降は数秒 |
| ビルドに要る道具 | 開発シェルに `protoc` を入れて `PROTOC` を設定してある。protoc 抜きでビルドできるかは確かめていない |
| 依存 | いまは `lance` だけで足りている。`lance-file`、`lance-index` などは、ファイル解剖とインデックス内部の画面を作るときに足す |

## 確かめた API

設計書「データ取得方法」の表のうち、ビュー 1〜4 に使うものです。

| 用途 | 呼び出し | 実際の戻り値 |
| --- | --- | --- |
| 開く | `Dataset::open(&str)` | `Dataset` |
| 古いバージョン | `ds.checkout_version(u64)` | `Dataset`。`impl Into<Ref>` を取るので、タグ名も渡せる |
| いまのバージョン | `ds.version()` | `Version { version, timestamp: DateTime<Utc>, metadata, manifest_size }` |
| 全バージョン | `ds.versions().await` | `Vec<Version>`、昇順。全マニフェストを読む |
| 行数 | `ds.count_rows(None)`、`ds.count_deleted_rows()` | `usize` |
| マニフェスト | `ds.manifest()` | `&Manifest`。`fragments`、`schema`、`writer_version`、`data_storage_format` などが公開フィールド |
| トランザクション | `ds.read_transaction_by_version(v)` | `Option<Transaction>`。操作名は `t.operation.name()` |
| タグ | `ds.tags().list()` | `HashMap<String, TagContents { version, created_at, .. }>` |
| インデックス | `DatasetIndexExt::describe_indices(None)` | `name()`、`index_type()`、`rows_indexed()`、`metadata()`(UUID とフィールド ID) |
| インデックス(版ごと) | `DatasetIndexExt::load_indices()` | `IndexMetadata { uuid, name, fields, fragment_bitmap, .. }` |

`Version.metadata` には次のキーが入っていました。バージョン一覧の行数とフラグメント数はここから読んでいます。

```
total_data_file_rows  total_data_files  total_deletion_file_rows  total_deletion_files
total_files_size      total_fragments   total_rows
```

## 実データで分かったこと

- **データファイルのパスは `data/` からの相対です。** `DataFile.path` は `1001...df1.lance` のような名前だけで、ディスク上では `data/1001...df1.lance` にあります。
- **削除ファイルのパスは記録されていません。** `DeletionFile.path` は `None` で、`_deletions/{fragment_id}-{read_version}-{id}.{arrow|bin}` を組み立てる必要があります。拡張子は `file_type.suffix()` で取れます。疎な削除は `arrow`、密な削除(サンプルではフラグメント #1 の 18,004 行)は `bin` でした。
- **リスト型のカラムは、データファイルに子のフィールドだけが記録されます。** `tags`(id 10)は、データファイルの `fields` に子の id 11 だけが入っていました。カラム名を出すときは、子から親へたどる必要があります。
- **更新は新しいフラグメントを作ります。** v7 の `update` で、更新された 82 行が新しいフラグメント #4 に書かれ、元の行は削除ファイルで消されていました。
- **カラム追加は、フラグメントごとにデータファイルを 1 つずつ足します。** v8 の `add_columns` で、5 つのフラグメントそれぞれに `score` だけを持つデータファイルが増えました。
- **ファイル形式は 2.2 でした。** `manifest.data_storage_format.version` の `Display` が `2.2` を返します。
- **操作名の実例。** `Overwrite`(作成)、`Append`、`Delete`、`Update`、`Merge`(カラム追加)、`CreateIndex`。
- **インデックスの種別名の実例。** `IVF_PQ`、`IVF_HNSW_SQ`、`BTree`、`Bitmap`、`LabelList`、`Inverted`。ベクトルは大文字とアンダースコア、スカラーはキャメルケースで、表記がそろっていません。
- **インデックスのファイル。** 6 個のインデックスで 12 ファイルでした。`_indices/{uuid}/` の中身はマニフェストに列挙されないので、ディレクトリの走査で集めています。

## まだ確かめていないこと

設計書「注意点と要確認事項」のうち、ビュー 5 以降に関わるものは手を付けていません。

- `FileReader` と `describe_encoding` によるファイル解剖とエンコーディング(ビュー 5、6)
- `index_statistics` の JSON のキーと、ベクトルインデックスファイルの中身(ビュー 7〜9)
- `explain_plan` と `analyze_plan`(ビュー 10)
- タグの付いた古いバージョンを、クリーンアップがどう扱うか(第 2 段階)
