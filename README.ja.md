<p align="center">
  <img src="assets/logo/icon.svg" width="128" height="128" alt="yarimochi: フラグメントの格子を指す槍">
</p>

<h1 align="center">yarimochi</h1>

<p align="center">
  <strong>Lance のテーブルが、ディスクの上で実際にどう置かれているかを見る。<br>manifest、fragment、data file、page、index を、バイトそのものから描きます。</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/rust-1.100-dea584" alt="Rust 1.100">
  <img src="https://img.shields.io/badge/lance-15.0.0-ff5a36" alt="lance 15.0.0">
  <img src="https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue" alt="License: MIT OR Apache-2.0">
  <img src="https://img.shields.io/badge/status-v0.1%20in%20progress-8b939e" alt="status: v0.1 in progress">
</p>

<p align="center">
  <a href="README.md">English</a> | 日本語
</p>

---

yarimochi は [Lance](https://lance.org) / [LanceDB](https://lancedb.com) のテーブルを見るための、読み取り専用のビューアです。見せるのはデータの中身ではなく、データの置かれ方です。どのバージョンがあり、各バージョンがどの fragment とファイルを指しているか、各カラムがどう page に分かれてエンコードされているか、各 index がどの fragment を覆っているかを見せます。Rust の小さなサーバーが lance のクレートでテーブルを読み、ブラウザに画面を出します。

<p align="center">
  <img src="assets/screenshots/map.png" width="800" alt="テーブルの地図。上に manifest、fragment ごとに 1 行、カラムごとに 1 マスでエンコーディングとサイズを描き、index が覆う範囲を紫の帯、未インデックスの fragment を朱色の枠で示している">
</p>

## なぜ作るか

LanceDB の OSS 版は埋め込み型で、テーブルはただのディレクトリです。そのため使うのは簡単ですが、中は見えません。テーブルが遅くなったり大きくなったりしたときの答えはファイルの中にありますが、そのファイルは読みにくいものです。

- テーブルを 1 枚の地図で見る。fragment を行、カラムをマス、data file を枠、index が覆う範囲を帯で描きます。どの箱もクリックすると、その中へ降りられます。
- バイトまで降りる。footer、offset table、column metadata と、各 page の buffer、chunk、エンコーディング(mini-block、full-zip、constant、bitpacking、FSST、dictionary、rle など)を描きます。
- バージョンをまたいで見る。バージョンを選ぶと、同じ場所をそのときの状態で見られます。差を出す切り替えを入れると、その commit で増えたファイルが分かります。
- データには触らない。データセットには書き込まず、サーバーは `127.0.0.1` だけで待ち受けます。

```mermaid
flowchart LR
  B["🌐 ブラウザ"] -->|"HTTP · JSON"| S
  subgraph Y["yarimochi"]
    S["サーバー · axum"]
    C["inspect 層 · yarimochi-core"]
    S --> C
  end
  C -->|"lance 15.0.0"| D
  subgraph D["table.lance/"]
    V["_versions/ · manifest"]
    F["data/ · .lance ファイル"]
    X["_deletions/"]
    I["_indices/"]
  end
```

## 画面

URL がそのまま現在地を表すので、どの画面にもリンクできます。Lance の用語(manifest、fragment、data file、page、buffer、chunk など)は、画面でも英語のまま使います。

<p align="center">
  <img src="assets/screenshots/column.png" width="800" alt="カラムの画面。各 page を箱の入れ子で描き、miniblock meta、chunk 0 を header、rep、def、values に開いた miniblock data、dictionary、repetition index を並べている">
</p>

<p align="center">
  <img src="assets/screenshots/data-file.png" width="800" alt="data file の画面。data pages と末尾のバイトの地図、40 バイトの footer、offset table">
</p>

| 画面 | 見せるもの |
| --- | --- |
| Map | manifest、schema、全 fragment と data file、ファイルごとの各カラムのエンコーディングとサイズ、index が覆う範囲。差の切り替えを入れると、選んだバージョンで増えたファイル |
| Storage | ディレクトリの全ファイルのツリーマップ。最新のバージョンから参照されていないファイルには印が付く |
| Fragments | data file、deletion file、physical rows、deleted rows、live rows、覆っている index |
| Data Files | バイトの地図、footer、offset table、column metadata を、読み手がたどる順に並べる |
| Columns | 全カラムのサイズと圧縮率の一覧と、1 つのカラムの page を data file ごとに描いた図 |
| Indices | 全 index の種別、カラム、作ったときのバージョン(built on)、行数、ファイル数、サイズ、Coverage |
| Index Structure | index を種別ごとの図で描く(BTree の page、Bitmap の key、IVF の partition と HNSW の level、Inverted の token)。index のすべてのファイルとバイトの並びも出す |
| Query | フィルタ、全文検索、nearest 検索を 1 回実行し、plan の木、読んだファイルと範囲を 1 枚の図で見せる。plan を node ごとに進められる |

Optimize は、設計を済ませて作っているところです。Query で、index の中をどうたどったか(page、partition、HNSW のグラフ)を描く部分は次に作ります。

### 共通の操作

| 操作 | 場所 | 内容 |
| --- | --- | --- |
| 場所 | 上のパンくず | テーブル / バージョン / fragment / data file / カラム。URL は `#/<テーブル>[/frag/<ID>｜/file/<パス>｜/col/<カラム名>｜/idx]` |
| ver | バージョンの帯 | バージョンを選ぶと、同じ場所をそのバージョンで表示する(`?v=`)。タグも出る。中身がバージョンで変わる Map、Fragments、Columns、Indices にだけ出す |
| 差 | バージョンの帯の右端の切り替え | 地図の上に、選んだバージョンで増えたファイルを朱色で残す(`?lens=diff`) |

左のメニューは Lance の仕様書の分け方(Table Format、File Format、Indices)に合わせています。グレーの項目は未実装です。

## はじめ方

[Nix](https://nixos.org)(flakes を有効にしたもの)が要ります。サンプルのテーブルを作るには Docker も要ります。Rust、`protoc`、`just` は flake から入ります。

```bash
direnv allow     # 初回だけ。direnv を使わない場合は nix develop
just sample      # サンプルの LanceDB を ./sample_db に作る(15 バージョン、index 6 個)
just serve       # http://127.0.0.1:8080 を開く
```

自分のテーブルを見るときは `just serve /path/to/lancedb` のように渡します。初回のビルドは lance のコンパイルに数分かかります。`just` だけを実行すると、コマンドの一覧が出ます。

```bash
just storage     # ./sample_db のファイルを種類ごとに集計する
just check       # テスト、clippy、rustfmt
just deny        # 依存の脆弱性、ライセンス、取得元(cargo-deny)
```

画面には認証がないので、`127.0.0.1` 以外では待ち受けないでください。

### 直接実行する

```bash
cargo test
cargo run -- serve /path/to/lancedb --port 8080   # ブラウザの画面
cargo run -- storage /path/to/lancedb             # LanceDB のディレクトリ(中の全テーブル)
cargo run -- storage /path/to/table.lance         # テーブル 1 つ
cargo run -- storage /path/to/table.lance --json
```

Rust のバージョンは `rust-toolchain.toml` で固定し、`flake.nix` がそれを読みます。上げるときは `channel` を書き換えます。そのバージョンが rust-overlay にまだないときは、`nix flake update rust-overlay` も実行します。

### Docker でサンプルの LanceDB を作る

LanceDB(OSS 版)はサーバーではなく、ディスク上のディレクトリを読み書きするライブラリです。そのため Docker では「LanceDB を起動する」のではなく、コンテナの中で Python の LanceDB を動かして、ホストの `./sample_db` にテーブルを書き出します。yarimochi はそのディレクトリを読みます。

```bash
docker compose run --rm sample      # ./sample_db/demo.lance を作る(初回はイメージのビルドが入る)
```

- 生成スクリプトは `docker/sample/make_sample.py` です。作成、追記、削除、更新、カラム追加、index 6 種、index のあとの追記、タグ付けを行い、15 バージョンを積みます。
- 書き出し先は `LANCE_DATA=./other_dir docker compose run --rm sample` で変えられます。
- `demo.lance` がすでにあると、上書きせずにエラーで止まります。作り直すときは先に消してください。

## リポジトリの構成

```
crates/yarimochi-core/   読み取り専用の inspect 層(ライブラリ)
crates/yarimochi/        CLI とサーバー。static/ に画面の HTML、CSS、JS
docker/sample/           サンプルの LanceDB を作るコンテナ(Python の lancedb)
compose.yaml             docker compose の定義(いまは sample だけ)
flake.nix                Nix の開発シェル(Rust、protoc、just)
rust-toolchain.toml      Rust のバージョンの固定
assets/                  README のロゴとスクリーンショット
docs/design.md           設計書
docs/api-notes.md        lance の API を実データで確かめた記録
docs/handover.md         引き継ぎメモ: 決定事項、未決事項、次にやること
```

引き継ぐ人はまず `docs/handover.md` を読んでください。

## ライセンス

[Apache License, Version 2.0](LICENSE-APACHE) と [MIT License](LICENSE-MIT) のどちらかを選んで使えます。

貢献していただいたものは、特に断りがない限り、同じく両方のライセンスで提供されるものとします。

---

<sub>槍持ち(<i>yarimochi</i>)は、主人の槍を預かり、持ち運びと手入れを担い、必要なときに差し出した従者です。Lance は槍です。</sub>
