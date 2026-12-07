# AGENTS.md

yarimochi は Lance / LanceDB のテーブルのディスク上の構造を見せる、読み取り専用のビューアです。
Rust のサーバーと、ビルド工程のない HTML / JS の画面でできています。
経緯と現在地は `docs/handover.md`、lance の API を実データで確かめた記録は `docs/api-notes.md` にあります。作業の前に読んでください。

## やり取り

- ユーザーへの回答、質問、報告は日本語で書く。サブエージェントの報告を受けたあとも日本語で書く。
- まとまった日本語(ドキュメント、報告、PR の説明)を書いたら、yomiyasu スキル(`yomiyasu:yomiyasu`)で仕上げる。
- コードコメントとコミットメッセージは、既存に合わせて英語で書く。

## 構成

| 場所 | 中身 |
| --- | --- |
| `crates/yarimochi-core/` | inspect 層。lance を読むコードはここにだけ置く。HTTP を知らない |
| `crates/yarimochi/` | CLI(clap)とサーバー(axum) |
| `crates/yarimochi/static/` | 画面の HTML、CSS、JS。`include_str!` でバイナリに埋め込む。Index Structure と Query の図は `ixfig.js` |
| `docker/sample/`、`compose.yaml` | サンプルの LanceDB を作るコンテナ |

## 開発環境とコマンド

- Rust と protoc は Nix で入れる(`flake.nix`、`rust-toolchain.toml`)。direnv が効いていない環境では `direnv exec . <コマンド>` か `nix develop -c <コマンド>` で実行する。
- `just` で一覧が出る。主なものは `just sample`(サンプルを作る)、`just serve`(http://127.0.0.1:8080)、`just check`(テスト、clippy、fmt)。
- 画面のファイルはバイナリに埋め込まれるので、変えたらサーバーを起動し直す。

## 決まりごと

- 読み取り専用にする。対象のデータセットに書き込むコードを入れず、サーバーは `127.0.0.1` だけで待ち受ける。
- lance 系クレートはサンプルを書く pylance とバージョンをそろえて `=15.0.0` に固定する。上げるときはテストを通してから上げ、`deny.toml` の無視している advisory も見直す。
- 画面の数値は実データから求める。実寸が分からない部分を描くときは、模式図であることを示す。
- Lance / LanceDB の用語は、画面でも英語のまま書く(manifest、fragment、page、bitpacking など)。説明の文は日本語で書く。
- 色、文字、線、用語は `DESIGN.md` にそろえる。色は CSS 変数を使い、16 進の値を直書きしない。
- 図の線は直線か直角に曲がる線だけにする。文章で説明せず、位置、大きさ、入れ子で伝える。見た目は暗い背景、角丸なし、細い罫線、等幅のラベル、朱色 1 色の強調にそろえる。
- 地図を最初の画面にして、フラグメント、データファイル、カラムへ降りる構成にする。全画面に場所(パンくず)を置き、バージョンで中身が変わる画面(Map、Fragments、Columns)にはバージョンの帯を置く。サイドメニューも残す。

## 完了の確認

- `just check` を通す。依存を変えたら `just deny` も通す。CI(`.github/workflows/ci.yml`)は、この 2 つと workflow の監査(zizmor)を実行する。JS を変えたら `node --check` を `app.js` と `ixfig.js` に通す。
- 画面を変えたら、サンプル(`sample_db/demo.lance`)で表示し、スクリーンショットを目で確かめる。
- inspect 層の関数を足したら、テストの中で lance を使って小さなデータセットを作り、それに対して確かめる。
- 決定事項や残りの作業が変わったら `docs/handover.md` を、lance について新しく分かったことは `docs/api-notes.md` を直す。
