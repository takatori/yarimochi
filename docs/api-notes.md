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
| 依存 | `lance`、`lance-file`、`lance-io`。`lance-index` は、インデックス内部の画面を作るときに足す |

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
- **インデックスを作ったバージョン。** `IndexMetadata.dataset_version` は「index を作った(最後に更新した)ときの dataset version」です。index を足した commit はそれより後のバージョンになります。サンプルでは 8〜13 で、CreateIndex の commit は v9〜v14 でした。ただし 1 を足せば commit のバージョンになるとは限らないので(間に別の commit が入りうる)、画面には `built on vN` と出しています。`created_at` も記録されています(古い lance で作った index では None)。

## ファイル解剖とエンコーディング(ビュー 5、6)

プローブは `crates/yarimochi-core/examples/probe_file.rs` です。

```bash
cargo run -p yarimochi-core --example probe_file -- ./sample_db/demo.lance [fragment] [file]
```

### 確かめた API

| 用途 | 呼び出し | 実際の戻り値 |
| --- | --- | --- |
| ファイルを開く | `ScanScheduler::new(ds.object_store(base_id).await?, SchedulerConfig::default_for_testing())` のあと `open_file(&ds.data_dir().join(name), &CachedFileSize::new(size))` | `FileScheduler` |
| メタデータ | `FileReader::read_all_metadata(&scheduler)` | `CachedFileMetadata` |
| ページ | `metadata.column_infos[i].page_infos[j]` | `num_rows`、`priority`、`buffer_offsets_and_sizes`、`encoding` |
| エンコーディング | `format!("{:?}", page_info.encoding)` | `Structural(PageLayout { layout: Some(MiniBlockLayout(..)) })` の形の文字列 |
| 元サイズ | `ds.scan()` に `with_fragments`、`project`、`limit` を付けて読み、`array.to_data().get_slice_memory_size()` を合計 | バイト数 |

`CachedFileMetadata` の主なフィールドは `file_schema`、`column_metadatas`、`column_infos`、`num_rows`、`file_buffers`、`num_data_bytes`、`num_column_metadata_bytes`、`num_global_buffer_bytes`、`num_footer_bytes`、`major_version`、`minor_version` でした。
設計書の「ファイルメタデータの読み方」の表の予想とおおむね合っています。

`describe_encoding(page)` もありますが、`{:#?}` の複数行の文字列を返します。yarimochi は 1 行の `{:?}` を自前で構文解析して木にしています(`encodings.rs`)。

### フッタと位置表

フッタと 2 つの位置表は、ファイルから直接読んでいます。`sample_db` のフラグメント #0 の最初のデータファイル(25,017,648 B)では、次のとおりでした。

| 領域 | 位置 | サイズ |
| --- | --- | --- |
| データページ | 0 | 25,012,672 |
| グローバルバッファ 0(スキーマ) | 25,012,672 | 573 |
| カラムメタデータ | 25,013,245 | 4,139 |
| 位置表 CMO(13 列 × 16 B) | 25,017,384 | 208 |
| 位置表 GBO(1 個 × 16 B) | 25,017,592 | 16 |
| フッタ | 25,017,608 | 40 |

各領域は隙間なく並び、合計がファイルサイズに一致しました。
`CachedFileMetadata.num_column_metadata_bytes`(4,347)は、カラムメタデータと CMO 表の合計です。`num_footer_bytes`(4,976)は、データページより後ろ全部の合計でした。名前から想像する範囲と違うので、画面ではフッタから直接求めた値を使っています。

### 実データで分かったこと

- **カラムは葉のフィールドごとに 1 つです。** `tags`(list<string>)は `tags.item` の 1 カラムになり、13 フィールドで 13 カラムでした。
- **ページの並び順はカラムの順ではありません。** `embedding`(カラム 12)のページがファイルの先頭(オフセット 0)にあり、`id`(カラム 0)は 20,480,000 からでした。
- **選ばれた方式は、設計書の予想とほぼ一致しました。** 違ったのは `price_zstd` だけで、byte stream split は使われず、zstd + flat でした。乱数なので、圧縮率は 1.05 倍にとどまります。
- **constant のカラムはデータページが 0 バイトです。** `const_col` の値 `07 00 00 00` はメタデータ(`inline_value`)に入っていました。
- **`category` の辞書は LZ4 で圧縮されていました。** 辞書の番号は bitpacking です。
- **圧縮率(元サイズ ÷ ディスク上)。** `status`(RLE)60.2 倍、`category`(dictionary)16.8 倍、`tags` 9.0 倍、`id` 4.3 倍、`text`(FSST)3.9 倍。ベクトルは 1.0 倍でした。

## まだ確かめていないこと

設計書「注意点と要確認事項」のうち、ビュー 7 以降に関わるものは手を付けていません。

- `index_statistics` の JSON のキーと、ベクトルインデックスファイルの中身(ビュー 7〜9)
- `explain_plan` と `analyze_plan`(ビュー 10)
- タグの付いた古いバージョンを、クリーンアップがどう扱うか(第 2 段階)

## 読み取りの記録(Query のビューのため)

`examples/probe_io.rs` で確かめた(15.0.0)。

- `ReadParams.store_options` の `ObjectStoreParams.object_store_wrapper` に `WrappingObjectStore` を渡して `DatasetBuilder::with_read_params` で開くと、ローカルのファイルの読み取りもラッパーを通る。読み取りごとに、メソッド(`get_opts`、`head`)、パス、バイト範囲が順に取れる。
- probe では lance-io の `IOTracker` を使った。読み取りの一覧(`IoStats.requests`)は `test-util` フィーチャーのときだけ記録されるので、dev-dependency でだけ有効にしている。実装では、同じことをする自前のラッパーを inspect 層に置く。
- 開くとき: `_versions/latest_version_hint.json`、manifest の `head` と本体の 3 回(3,458 B)。
- `id = 60000`(全カラムを返す)は、BTree の page_lookup と page_data の 6 回のあと、deletion file を 1 回、data file を 30 回以上読み、1 行に 43 回 3.2 MB を読んだ。返すカラムを絞れば大きく減るはず(未確認)。
- `price > 99`(index なし)は、deletion file 4 個のあと、全 fragment の data file を読み、169 回 54.7 MB だった。plan は ProjectionExec の下に LanceRead が 2 段(filter に使うカラムを先に読み、残りのカラムを後から読む)。

## Query のビューの実装で分かったこと(15.0.0)

- `Scanner::analyze_plan` は plan を実行し、node ごとの metrics を付けた文字列を返す。読み取りの記録をこの実行の前後で区切れば、plan と読み取りが同じ実行のものになる。
- 読み取りの記録は `IOTracker` の `IoStats.requests` で取る。lance-io の `test-util` フィーチャーが要るので、yarimochi-core の通常の依存で有効にしている。
- object store のパスは絶対パス(先頭の `/` なし)。データセットのルートを `canonicalize` してから引くと、相対パスに直せる。
- IVF の `index.idx` は重心を global buffer に持ち、その global buffer はファイルの先頭にある。範囲を section で引くと data に見えるので、global buffer を先に調べる。
- `index_statistics` は IVF の partition ごとの行数と sub index の設定(HNSW なら level_offsets、entry_point、SQ の範囲)を返す。重心(`centroids`)と `uri`(絶対パス)も入るので、画面に返す前に落とす。
- HNSW の level ごとの node 数は、index.idx の schema metadata `lance:hnsw` にもある(partition ごとの JSON の配列)。

## Index Structure の図の材料(15.0.0)

- Bitmap と LabelList の `bitmaps` 列は、`RowAddrTreeMap::serialize_into`(lance-select の `mask.rs`)の形。先頭が fragment の数(u32)、続いて fragment ごとに番号(u32)、バイト数(u32)、roaring bitmap。バイト数 0 は fragment 全体を表す。行数は `roaring::RoaringBitmap::deserialize_from(..).len()` で取る。
- Inverted の `part_N_tokens.lance` の `_token_fst_bytes` は `fst::Map` のバイト列で、token から token id を引く。`part_N_invert.lance` は token id の順に 1 行ずつ並ぶ。`_posting` と `_impacts` は LargeBinary のリストで、リストの長さが block の数。
- IVF の auxiliary.idx は partition の順に行が並ぶ。partition の行数は `index_statistics` の `partitions[].size`。`lance:ivf` の値は IVF の情報を持つ global buffer の番号で、index.idx ではそれが centroids(demo では 64 × 128 × f32 = 32,924 B)。PQ の codebook は `storage_metadata` の `codebook_position` の global buffer。
- IVF の centroids は、`lance:ivf` の global buffer にある protobuf(`lance_index::pb::Ivf`)。`prost::Message::decode` で読み、`IvfModel::try_from` で `FixedSizeListArray` にする。IVF_HNSW_SQ では index.idx の `lance:ivf` の buffer にあり、auxiliary.idx の方は行数だけで centroids を持たない。
- query の vector と centroids の L2 距離(2 乗)の近い順に、`partitions_searched` 個の partition が探される。demo の `nearest(embedding, row(id = 60000), k = 5, nprobes = 3)` では p62、p46、p14 で、3 つの行数の合計 10,219 が plan の `index_comparisons` 10.22K と一致した。pylance で別に計算した値とも一致した。
- PQ の `storage_metadata` が `transposed: true` のとき、`__pq_code` は partition ごとに sub-vector の順に並ぶ。sub-vector 0 の code を partition の全行分、次に sub-vector 1 の全行分、と続く。行 i の code j は、partition の先頭の行を o、行数を n、sub-vector の数を m として `o * m + j * n + i` 番目の u8。
- PQ は centroid を引いた残り(residual)を符号にしている(Fable が pylance で復元して確かめた。引かずに復元すると誤差が大きい)。
- auxiliary.idx の `_rowid` は bitpacking され、demo の IVF_PQ では 340,032 B ÷ 81,917 行 ≈ 4.2 B / 行。u64 の 8 B ではない。
- HNSW の上の level の道は、entry point から、その level の `__neighbors` のうち query に近い方へ進めなくなるまで進む計算で、再計算できる。距離は `__sq_code` を `bounds` で戻した値(start + code × (end − start) / 255)で取る。level 0 でたどった node は lance の記録になく、再現できない。
- IVF_HNSW の index.idx は partition ごとに行が並び、partition の中は level 0 から順。partition ごとの `level_offsets` と `entry_point` は schema metadata の `lance:hnsw`(JSON 文字列の配列)。
- BTree の page_data は `batch_size`(page_lookup の metadata、既定 4096)行ごとに 1 page。`ids` の上位 32 bit が fragment の番号。
- MatchQuery の plan の引数には index の名前が出ない(`column=text, query=[compact], tokenized_query=[("compact", 0)]`)。Query のビューは、名前が出ないときは query の段階で読んだ index のファイルから使った index を決める。

## blob v2(15.0.0)

- blob v2 のカラムは file version 2.2 以上が要る。2.1 で書くと `Blob v2 requires file version >= 2.2` で失敗する。pylance では `lance.blob_field(name)` と `lance.blob_array(values)`、Rust では `lance::blob::blob_field` と `BlobArrayBuilder` で書く。
- `Field::is_blob_v2()` で見分けられる。Arrow の拡張型名は `lance.blob.v2`。閾値はフィールドのメタデータ `lance-encoding:blob-inline-size-threshold` と `lance-encoding:blob-dedicated-size-threshold` で、ないときは 64 KiB と 4 MiB(lance-table-runtime の `blob/thresholds.rs`)。値が inline の閾値以下なら inline、dedicated の閾値以下なら packed、それより大きければ dedicated。
- data file に入るのは行ごとの記述子 `struct<kind: u8, position: u64, size: u64, blob_id: u32, blob_uri: utf8>` で、full-zip の page 1 つになる。Rust の scan は既定(`BlobHandling::BlobsDescriptions`)でこの記述子を返す。
- kind は 0 inline、1 packed、2 dedicated、3 external。inline で position と size がどちらも 0 なら長さ 0 の値。inline の position は data file の中の絶対位置で、値は page の前(data の区画の先頭)に並ぶ。
- packed と dedicated の値は `data/<data file の名前から .lance を除いたもの>/<blob_id のビットを反転した 32 桁の 2 進数>.blob` に入る(lance-core の `utils::blob::blob_path`)。packed は複数の値を 1 ファイルに並べ、position がそのファイルの中の位置。dedicated は 1 ファイルに 1 つの値。blob_id は data file ごとに 1 から振られる。
- external は `blob_uri` だけを持ち、size は 0 のまま記録される。データセットの外の URI は `allow_external_blob_outside_bases=True` がないと書けない。書くときに URI の先は読まない(`s3://` の存在しない URI でも書けた)。
- 行を削除しても `.blob` ファイルは書き換えられない。削除した行の値のバイトは残り、どの live な行も指していない区画になる。dedicated の値の行を消すと、そのファイルを指す行がなくなる。

## query の埋め込み(ort 2.0.0-rc.15、tokenizers 0.22.2)

- hotchpotch/bekko-embedding-v1-a8m(MIT)は ModernBERT の構成で、`onnx/model.onnx` の入力は `input_ids` と `attention_mask`(int64)、出力は `last_hidden_state`([batch, tokens, 384])。`1_Pooling/config.json` は mean pooling で、`config_sentence_transformers.json` の `prompts` は query も document も空、類似度は cosine。
- tokenizer は `<bos>` と `<eos>` を付ける。「日本で一番高い山は？」は 8 トークン。
- Rust(ort + tokenizers)で mean pooling と L2 正規化をした値は、Python の onnxruntime 1.32.0 と同じ ONNX ファイルで計算した値と、成分ごとに 1e-4 未満で一致した。「日本で一番高い山は？」と「富士山は日本の最高峰で、標高は3776メートルである。」の cosine は 0.5335、「寿司は日本の料理です。」とは 0.2125。
- `ort` の `load-dynamic` は、`ORT_DYLIB_PATH` がないと `onnxruntime` を探し、見つからないと panic する。yarimochi は `ort::init_from` を自分で呼び、ないときはエラーにする。nixpkgs 25.11 の onnxruntime 1.22.2 ではセッションの作成で SIGTRAP。Microsoft の配布物 1.32.0 と pip の 1.32.0 では動いた。
- `Session::run` は `&mut self` を取るので、サーバーでは `Mutex` で包んで使い回す。
- JQaRA test は 166,700 行(1,667 問 × 候補 100 件)で、`passage_row_id` で重複を除くと文章は 144,372 件。M 系の CPU で a8m の埋め込みは、短い文章で約 1,800 件/秒、全体の平均で約 190 件/秒、約 13 分かかった。

## ハイブリッド検索と日本語の全文検索(15.0.0)

- lance の `Scanner` には、ベクトル検索と全文検索を 1 つの plan にまとめる機能はない。`scanner/fts.rs` や `plan.rs` の "hybrid" は、index に入っている fragment と入っていない fragment(flat に検索する分)を合わせることを指す。LanceDB のハイブリッド検索は、2 つの検索を別々に実行して reranker(既定は RRF)でまとめる。
- INVERTED の `base_tokenizer` には `icu` がある(`lance-tokenizer` の `IcuTokenizer`。`icu_segmenter` の辞書による単語分割で、`compiled_data` なので辞書は組み込み)。日本語を単語に分けられ、pylance でも Rust でも追加の feature なしで使える。`lindera` と `jieba` は `tokenizer-lindera` などの feature が要る。
- `jqara.lance` の 144,372 件の `text` に `icu` で index を作るのに約 2 秒。「富士山」で 神体山、富士山、大宮・村山口登山道 などが返る。
- 全文検索の plan は `ProjectionExec → LanceRead → GlobalLimitExec → MatchQuery`。MatchQuery の args は `column=text, query=[...]` で、index の名前は出ない。

