# yarimochi

yarimochi(槍持ち)は、LanceDB / Lance のテーブルを「見る・診断する・手入れする」ためのツールです。
データの中身ではなく、ディスク上の構造(マニフェスト、フラグメント、ファイルレイアウト、エンコーディング、インデックス)を相手にします。

名前は、主人の槍を預かり、持ち運びと手入れを担った従者「槍持ち」に由来します。Lance は槍です。

## いまの状態

初版(v0.1)は読み取り専用のビューアを目指しています。いまはフェーズ 1 の 4 画面がブラウザで動きます。

| 項目 | 状態 |
| --- | --- |
| 設計書 | `docs/design.md` にあります |
| 画面モック | 5 画面。`just mock` で開けます |
| ブラウザの画面 | 概観、ストレージマップ、バージョン履歴、フラグメントの 4 画面が動きます。`just serve` |
| ストレージ走査 | `yarimochi storage <PATH>` で動きます |
| サンプルデータ | Docker で生成できます(下の「Docker でサンプルの LanceDB を作る」) |
| lance API の確認記録 | `docs/api-notes.md` |
| ファイル解剖、エンコーディング、インデックス、クエリの画面 | 未着手 |

引き継ぐ人は、まず `docs/handover.md` を読んでください。

## 動かし方

Rust のツールチェーンは Nix で管理しています。バージョンは `rust-toolchain.toml` で固定し、
`flake.nix` がそれを読みます。開発シェルには、のちに lance 系クレートのビルドで使う `protoc` も入っています。

```bash
direnv allow     # 初回だけ。以後はこのディレクトリに入ると自動で開発シェルに入る
# direnv を使わない場合は nix develop
```

Rust のバージョンを上げるときは `rust-toolchain.toml` の `channel` を書き換えます。
そのバージョンが rust-overlay にまだ無いときは、`nix flake update rust-overlay` も実行します。

よく使うコマンドは `justfile` にまとめてあります。`just` だけを実行すると一覧が出ます。

```bash
just sample      # サンプルの LanceDB を ./sample_db に作る
just serve       # ブラウザで見る画面を起動する。http://127.0.0.1:8080 を開く
just storage     # ./sample_db のストレージの内訳を出す
just check       # テストとリンタ
```

`just serve ./path/to/lancedb` のように、別のディレクトリも渡せます。初回のビルドは lance のコンパイルに数分かかります。
画面には認証がないので、`127.0.0.1` 以外では待ち受けないでください。

直接実行するときは次のとおりです。

```bash
cargo test
cargo run -- serve /path/to/lancedb --port 8080   # ブラウザの画面
cargo run -- storage /path/to/lancedb          # LanceDB のディレクトリ(中の全テーブル)
cargo run -- storage /path/to/table.lance      # テーブル 1 つ
cargo run -- storage /path/to/table.lance --json
```

### Docker でサンプルの LanceDB を作る

LanceDB(OSS 版)はサーバーではなく、ディスク上のディレクトリを読み書きするライブラリです。
そのため Docker では「LanceDB を起動する」のではなく、コンテナの中で Python の LanceDB を動かして、
ホストの `./sample_db` にテーブルを書き出します。yarimochi はそのディレクトリを読みます。

```bash
docker compose run --rm sample      # ./sample_db/demo.lance を作る(初回はイメージのビルドが入る)
cargo run -- storage ./sample_db
```

- 生成スクリプトは `docker/sample/make_sample.py` です。設計書の「学習用サンプルデータ」に沿って、
  作成、追記、削除、更新、カラム追加、インデックス 6 種、インデックス後の追記、タグ付けを行い、15 バージョンを積みます。
  `payload`(blob)カラムと `--storage-version` の切り替えはまだ入れていません。
- 書き出し先は `LANCE_DATA=./other_dir docker compose run --rm sample` で変えられます。
- `demo.lance` がすでにあると、上書きせずにエラーで止まります。作り直すときは先に消してください。
- 将来 `yarimochi make-sample` ができたら、このコンテナは役目を終えます。

出力例:

```
/path/to/demo.lance
kind           files         size   share
data               1       2.9 MB   81.0%
index              1     683.6 KB   18.9%
manifest           1       4.0 KB    0.1%
deletion           1        120 B    0.0%
total              4       3.5 MB
```

## リポジトリの構成

```
crates/yarimochi-core/   読み取り専用の inspect 層(ライブラリ)
crates/yarimochi/        CLI とサーバー。static/ に画面の HTML、CSS、JS
docker/sample/           サンプルの LanceDB を作るコンテナ(Python の lancedb)
compose.yaml             docker compose の定義(いまは sample だけ)
flake.nix                Nix の開発シェル(Rust と protoc)
rust-toolchain.toml      Rust のバージョンの固定
docs/design.md           設計書
docs/api-notes.md        lance API を実データで確かめた記録
docs/handover.md         引き継ぎメモ: 決定事項、未決事項、次にやること
docs/ui-mock/            画面モック(HTML、スクリーンショット、生成スクリプト)
```
