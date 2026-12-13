# 引き継ぎメモ

2026-12-06 時点。テーブル全体の地図を入口にして、フラグメント、データファイル、カラムへ降りていく構成の画面がブラウザで動いています。はじめに作った 6 画面(概観、ストレージマップ、バージョン履歴、フラグメント、ファイル解剖、エンコーディングと圧縮)は、この構成に作り替えました(「4. 設計書とのずれ」)。
このメモは、続きを担当する人(または作業エージェント)が、会話の経緯を知らなくても進められるように書いています。

## 1. 現在地

| もの | 場所 | 状態 |
| --- | --- | --- |
| 設計書 | `docs/design.md` | 一通り書いてある。ただし下の「設計書とのずれ」を先に読むこと |
| lance API の確認記録 | `docs/api-notes.md` | ビュー 1〜6 の分は確認済み |
| inspect 層 | `crates/yarimochi-core/src/` | `storage.rs`(走査)、`dataset.rs`(概観、バージョン、差分、フラグメント、ストレージマップ)、`map.rs`(地図: フラグメント × カラムの格子)、`columns.rs`(データセット全体のカラム)、`files.rs`(データファイルのレイアウト、カラムのサイズ)、`encodings.rs`(エンコーディングの木と分類)、`blobs.rs`(blob v2 の値の置き場所) |
| CLI | `crates/yarimochi/src/main.rs` | clap。`storage` と `serve` |
| サーバー | `crates/yarimochi/src/server.rs` | axum。`/healthz` と `/api/datasets/...`(概観、`storage`、`versions`、`versions/{v}/diff`、`fragments`、`map`、`columns`、`columns/{name}`、`files/layout`、`files/columns`) |
| フロント | `crates/yarimochi/static/` | 素の HTML と ES モジュール。ビルド工程なし。`include_str!` でバイナリに埋め込む。画面の構成は README の「画面の構成」 |
| サンプルデータ生成 | `docker/sample/` | Python の lancedb と pylance で `demo.lance` と `blobs.lance` を生成する。あるテーブルは飛ばして、ないテーブルだけを作る。Rust の `make-sample` はまだない |
| 開発環境 | `flake.nix`、`rust-toolchain.toml`、`justfile` | Nix で Rust 1.100.1 と protoc を入れる。`just` でコマンドを一覧 |

確認できていること:

- `cargo test`、`cargo clippy --all-targets -D warnings`、`cargo fmt --check` が通る。
- `dataset.rs` のテストは、テストの中で lance を使って小さなデータセット(作成、追記、削除の 3 バージョン)を作り、それに対して確かめている。
- `sample_db/demo.lance`(15 バージョン、6 フラグメント、インデックス 6 個)で全 API が応答し、各画面がヘッドレス Chrome で描画できることを確かめた。

確認できていないこと:

- `docker/Dockerfile`(yarimochi 本体のイメージ)はまだない。`compose.yaml` にあるのはサンプル生成だけ。
- 古いバージョンが大量にあるデータセットでの速さ。バージョン一覧は全バージョンのマニフェストを読む。キャッシュはまだない。
- 指定フォント(JetBrains Mono、Inter)での見た目。フォントは同梱しておらず、手元にあるものを使う。

## 2. 決まっていること

| 項目 | 決定 | 理由 |
| --- | --- | --- |
| 名前 | yarimochi | Lance(槍)の世話をする従者、という役割から |
| 目的 | 構造を見る、状態を診断する、メンテナンスを実行する | 学習にも運用にも使えるものにしたい |
| 初版の範囲 | 読み取り専用のビューアだけ(設計書のビュー 1〜10) | 小さく始める。診断は第 2 段階、実行は第 3 段階 |
| 実装言語 | Rust | LanceDB / Lance 本体が Rust で、同じクレートを直接使える |
| 実行形態 | ローカルのコマンドと Docker の両方。配布物は実行ファイル 1 つ | フロントの静的ファイルもバイナリに埋め込む |
| 見た目の方向 | 暗い背景、直角、細い罫線、等幅フォントのラベル、強調は朱色 1 色 | 角丸カードを並べた見た目は「Bootstrap っぽい」と却下された |
| 説明文の出し方 | 既定では隠す。見出し横の「?」にカーソルを載せたときだけ出す | 画面の文字が多すぎたため |
| 画面の構成 | テーブルの地図を入口にして、箱をクリックして降りる。全画面に場所(パンくず)を置き、バージョンで中身が変わる画面(Map、Fragments、Columns)にはバージョンの帯(ラベルは ver)を置く。前のバージョンとの差は、バージョンの帯の右端の切り替えで地図に重ねる。左のメニューは残す | 層ごとに画面を並べる構成では、同じ対象が複数の画面に出て、全体の関係も見えなかった。メニューは利用者の希望で残した(検索のときなどに使う)。右上の「見方」のタブ(構造、変更、容量、診断、クエリ)は、構造と容量がメニューの Map と Storage と、診断とクエリがメニューのグレーの項目と重なるのでなくした。「読み取り専用」のラベルも、押せないのにボタンの形だったのでなくした。Data Files(ファイルは書き換えられない)と Storage(ディレクトリ全体を出し、バージョンを見ていない)では、押しても図が変わらないのでバージョンの帯を出さない |
| 画面の語 | Lance / LanceDB の用語は英語で書く(メニュー、パンくず、見出し、表の列名、図のラベル、操作名。例: manifest、fragment、data file、deletion file、page、buffer、chunk、miniblock meta、dictionary、repetition index、footer、bitpacking、Append、CreateIndex)。Lance の用語でない説明の言葉と、「?」やホバーの説明文は日本語で書き、その中の用語だけ英語にする。メニューのグループは Overview、Table Format、File Format、Indices、Operations。未実装の項目はグレーで出す | Lance の仕様書と並べて読むときに対応が取れる。Map と Storage は yarimochi 独自の見方なので Overview に分けた |
| 図の約束 | 線は直線と直角の折れ線だけ。文字を減らしてレイアウトで伝える。数値は実データだけ。実寸が分からない幅は破線にする | 利用者の確定した好み |
| データファイルの画面 | バイトの地図、フッタ、位置表だけ。カラムメタデータとデータページは、カラムの画面のページの図で見せる | 読み手がたどる順に絞る。カラムの保存のしかたは 1 か所で見せる |

## 3. まだ決まっていないこと

1. **フロントの作り方。** 設計書は「素の HTML と ES モジュール、D3、ビルド工程なし」としている。一方で、見た目の参考に Langfuse が挙がっており、あの質感に寄せるなら React と shadcn/ui のほうが近道になる。モックは素の HTML と CSS だけで作れているので、当面は素の HTML で進めて問題ない。利用者の最終判断はまだ出ていない。
2. **固定する `lance` クレートのバージョン。** 15.0.0 に決めた(サンプルを書く pylance と同じ)。上げるときは `Cargo.toml` を書き換え、テストを通してから。
3. **診断のしきい値**(第 2 段階)。実データを見てから決める。
4. **パッケージ名の空き。** crates.io で `yarimochi` が空いているかは未確認。

## 4. 設計書とのずれ

`docs/design.md` は会話の途中で何度か書き換えたもので、次の点が最新の合意と食い違っています。迷ったらこのメモを優先してください。

- **解説パネル。** 設計書は「各ビューの右側に解説を常時表示」としているが、最新の合意は「既定で隠し、『?』のツールチップで出す」。
- **画面の構成。** 設計書は「12 個のビューを左のナビゲーションに、テーブル形式 → ファイル形式 → インデックス → クエリ → 運用の順に並べる」としている。最新の合意は、テーブルの地図を入口にして降りる構成(README の「画面の構成」)。設計書のビューとの対応は次のとおり。
  - ビュー 1 概観: なくした。行数やファイル数は地図の見出しに出す。
  - ビュー 2 ストレージマップ: 地図の「容量」の見方にした。
  - ビュー 3 バージョン履歴: 全画面にあるバージョンの帯と、地図の「変更」の見方に分けた。
  - ビュー 4 フラグメント: 一覧は地図の行になった。詳細はフラグメントの画面。
  - ビュー 5 ファイル解剖: データファイルの画面(バイトの地図、フッタ、位置表)に絞った。
  - ビュー 6 エンコーディングと圧縮: カラムの画面にした。データセット全体で集計し、ページの図をデータファイルごとに並べる。
  - ビュー 7〜12(インデックス、クエリ、診断、メンテナンス): 画面を増やすのではなく、地図やページの図に重ねる「見方」として足す方針。メニューには入口だけ置いてある(無効)。
- **blob のサンプル。** 設計書は `demo` に `payload`(large_binary、blob)を置くとしている。実際は blob v2 のカラムを持つ別のテーブル `blobs.lance` にした。blob v2 は file version 2.2 以上が要り、`demo` は 2.1 で書いてあるため。
- **リポジトリ構成。** 設計書の構成図にある `server.rs`、`assets.rs`、`static/` などはまだ存在しない。

## 5. 次にやること

設計書の「実装フェーズ」に沿って進めます。直近の手順は次のとおりです。

### フェーズ 0、1 で済んだこと

- lance 15.0.0 を入れてビルドを通し、ビュー 1〜4 に使う API を実データで確かめた(`docs/api-notes.md`)。
- clap、axum、4 画面のフロントを作った。`storage.rs` の手書き JSON は serde に置き換えた。

### フェーズ 2 で済んだこと

- ファイル解剖(ビュー 5)とエンコーディングと圧縮(ビュー 6)。のちに、データファイルの画面とカラムの画面に作り替えた。カラムはデータセット全体で集計する。型別の集計はまだない。
- データページの図。ページのバッファ、ブロック、rep / def / 値、圧縮方式を箱の入れ子で描く(`app.js` の `pageFigure`)。
- エンコーディングは lance の protobuf 型に依存せず、`Debug` の文字列を構文解析して木にしている。解析できないときも原文は必ず出す。

### 画面の作り替えで済んだこと

- 共通の枠(場所、バージョンの帯)、テーブルの地図(前のバージョンとの差を重ねられる)、容量の画面、フラグメント、データファイル、カラムの画面。
- 地図のための API `GET /api/datasets/{ds}/map`(`map.rs`)。フラグメントごと、データファイルごとに、カラムの構造とサイズを 1 回で返す。

### 残っていること

1. **利用者に新しい構成の画面を見せて要望を聞く。** 6 画面を見せたあとの要望(画面の重なり、現在地、全体の関係)を受けて、地図から降りる構成に作り替えた。作り替えたあとの画面はまだ利用者が触っていない。
2. `dump` と、Rust 版の `make-sample`。いまは Docker のサンプル生成で代わりにしている。
3. ビュー 7 以降(インデックス、クエリ)に使う API の確認(`docs/api-notes.md` の「まだ確かめていないこと」)。
4. カラムの型別の集計。
5. 解説文を `explain/*.md` に分ける。いまは画面の「?」の文言を `app.js` に直接書いている。
6. 大きなテーブルへの対応。地図はフラグメントを先頭の 40 行だけ描いて残りを「… 他 N フラグメント」に畳み、カラムが多いときは横にスクロールする。似た行をまとめる表示はまだない。
7. **インデックスの構造を図で見せる(利用者の要望。モックに沿って実装した)。** サーバーは `indexes.rs` の `index_detail` と `index_figure.rs`、画面は `static/ixfig.js` の Index Structure。モック(`~/Desktop/agent-output/2026-12-06_2257_yarimochi_index-structure-mock.html`)の描画を一般化して移し、数値は index のファイルから読む: IVF は Fable の作り直し案(`~/Desktop/agent-output/2026-12-07_1753_yarimochi_ivf-redesign-mock.html`)に沿って、01 split(partition ごとの行数と centroid)、02 on disk(auxiliary.idx のバイトの帯を partition で区切り、選んだ partition の並びを拡大)、03 one row(選んだ partition の 1 行目が何バイトになるか)の 3 つの帯で描く。partition はクリックで選び、URL の `p` に残す。HNSW は 03 に選んだ partition の level ごとのノード数を描く。右は fragment ごとの行数と、選んだ partition の行の fragment ごとの数。BTree は page の min / max と page ごと fragment ごとの行数(page_data の `ids`)、Bitmap と LabelList は key ごと fragment ごとの roaring の大きさと行数、Inverted は token(FST から名前を引く)ごとの posting の block 数とバイト数、doc id と fragment の対応。右に fragment の data file と index に入っているかを出す。決めたこと: Index Structure は構造の図だけにし、検索の動きは載せない。インデックスのファイルは書き換えられないので、バージョンの帯は出さず、見出しに作成したバージョンを出す。LabelList の「1 行が 2 つの bitmap に入る例」はモックにあったが、実データの行を選ぶ方法を決めていないので出していない。
8. **検索したときに、どのデータにどうアクセスするかを見せる(利用者の要望。実装した)。** サーバーは `query.rs` の `run`、画面は `static/ixfig.js` の Query。クエリを `analyze_plan` で 1 回実行し、そのときの読み取りを `IOTracker` ですべて記録する。plan と読み取りは同じ実行から取る。結果の row address は、同じクエリを `_rowaddr` 付きでもう 1 回実行して取る。
   - 図は plan の木で、DataFusion の `EXPLAIN FORMAT tree` にならって root を上に置く(モック `~/Desktop/agent-output/2026-12-13_1400_yarimochi_plan-tree-mock-v4.html`)。箱は「step と演算子名」「主な引数」「metrics の要点と、IOTracker が記録した読み取り(ファイル数、バイト数、回数)」「自分の時間」の 4 段。子が親に渡した行数を線の横に書く。左の縦線は、読んだファイルが index なら `--index`、data file なら `--data`。open と prep のような plan の外の step は、左に破線の箱で置く。
   - 自分の時間は、その演算子の `elapsed`(args にある。下の演算子を含む)から、いちばん長い子の `elapsed` を引いた推定で、帯の枠を破線にする。子に `elapsed` のないとき(全文検索の下の段など)は出さない。
   - 右の欄は、何も選んでいないときは全体の時間、時間のかかった演算子の上位 6 つ、クエリ全体の読み取り(open、prep、plan の中に分けて、ファイルごと)。step を選ぶと、演算子の短い説明(`NOTE`)とこの step での動き(`describe`)、読んだファイル(ファイルごとの回数、重なりを除いたバイト数、範囲の帯)、index の step では index の中(read、calc、lance の行と、Index Structure へのリンク)、時間の内訳、引数と metrics の全文。
   - 結果は木の下の Result の表に、step を選んでいるかどうかにかかわらず出す。順位、row address(unindexed の印)、`_distance`、先頭の文字列のカラム(最大 3 つ)と、fragment ごとの行数。
   - index の step では「index の中を図で開く」を押すと、木の下に全幅で index の図が開く(前の版で常に開いていたもの。BTree、Bitmap、LabelList、Inverted は plan の条件を index の行に当てて計算した page、key、token、IVF は rank、auxiliary.idx の中、scan、結果の出どころ、HNSW の道の再計算)。
   - 決めたこと: 前の版の右の storage の帯(全ファイルの帯に読んだ範囲を重ねる図)と、index の図を常に開く表示はなくした。Fable と相談し、情報は右の欄の表と、押したときだけ開く図に残した。
   - まだ: HNSW の level 0 でたどった node(lance の記録になく再現できない)。演算子への読み取りの割り当ては推定。
9. **optimize の仕組みをアニメーションで見せる(利用者の要望。未着手)。** 対象は、コンパクション(小さなフラグメントをまとめ、削除行を物理的に消す)、インデックスの最適化(未インデックスのフラグメントをインデックスに取り込む)、旧バージョンのクリーンアップ(参照されなくなったファイルを消す)など。どのファイルが読まれ、何が新しく書かれ、どれが参照されなくなるかを、地図の上で動きとして見せたい。設計書では第 3 段階の「メンテナンス」(ビュー 12)のプレビューに当たる。実行はせず、プレビューを動きで見せるところまでなら読み取り専用のまま作れる見込み。

10. **行 ID と行アドレスを見せる(利用者の要望。未着手)。** 検索では、インデックスで候補を見つけたあと、行アドレス(フラグメント番号 + フラグメント内の位置)で行のデータを取りに行く。安定した行 ID と、コンパクション後にインデックスの参照先を付け替える再利用インデックスも含めて見せたい。8 の「インデックス → データ」をつなぐ部分で、9 でインデックスの最適化が要る理由の説明にもなる。
11. **実際の I/O を計測して、アニメーションの元にする(利用者の要望。未着手)。** lance の読み込み側の `with_io_stats` で、どのファイルのどのバイトを何回の要求で読んだかを記録できる。8 と 9 のアニメーションを想像の図ではなく、この記録で動かしたい。必要なページだけを読む場合とファイル全体を読む場合の違いも見せられる。8 と 9 を作る前に方針を決める。
12. **コミットの仕組みと同時書き込みを見せる(利用者の要望。未着手)。** 1 回の更新が、読んだバージョンからトランザクションファイルと新しいマニフェストを作り、不可分にコミットする流れ。2 つの書き手が同時にコミットしたときの再試行と衝突も含む。embedded ではサーバーがなく、この仕組みだけで整合性を保っている。
13. **更新と upsert(merge_insert)、カラムの追加と削除が、ディスク上で何をするかを見せる(利用者の要望。未着手)。** サンプルの v7 で、更新は「古い行の削除 + 新しい行を新しいフラグメントに追記」になっていた。どの操作がデータを書き直し、どの操作がメタデータだけを変えるかを、地図の「変更」の見方で比べられるようにしたい。
14. **blob v2 の値の置き場所を見せる(利用者の要望。実装した)。** サーバーは `blobs.rs` の `blob_column`。`columns/{name}` の応答の `blob` に入り、カラムの一覧には `blob_v2` の印が付く。画面はカラムの画面の先頭の「blob v2 の値の置き場所」。01 size は値のサイズを対数の軸に並べ、inline と dedicated の閾値で区切る。02 files は fragment ごとに、記述子の列(削除した行は ×)、data file、`.blob` ファイル、external の URI を、全ファイル共通のバイトの目盛りで描く。ホバーで同じ行の部分が白い枠になる。容量の画面では `.blob` ファイルを、その data file の fragment のファイルとして数える(前は参照されていないファイルになっていた)。サンプルは `blobs.lance`(2 fragment、4 種類の kind、packed と dedicated の値を 1 つずつ削除)。まだ: カラムの一覧の「ディスク上」は記述子の page だけの大きさで、inline の値と `.blob` ファイルを含まない。列挙は data file ごとに先頭 200 行まで。削除した行の値が packed ファイルのどこにあるかは、記述子を scan で読めないので出せない(どの行も指していない区画として灰色で描く)。blob v1(`lance-encoding:blob` の large_binary)はサンプルがなく、確かめていない。
15. **文章から query の埋め込みを作って検索する(利用者の要望。実装した)。** Query で `nearest(vec, text('日本で一番高い山は？'), k = 10)` と書ける。サーバーは `embed.rs`、`query.rs` の prep の段で埋め込みを作る。
   - モデルは決め打ちにしない。vector のカラムのフィールドメタデータ `yarimochi:embedding` の JSON(`EmbeddingSpec`: Hugging Face の repo、revision、ONNX のファイル、tokenizer、pooling、正規化、query と文書の接頭辞、最大トークン数、元のカラム)で決める。LanceDB の embedding registry で書いたテーブル(schema メタデータの `embedding_functions`)は、sentence-transformers と huggingface の項目だけを読み、repo の `onnx/model.onnx` を使う。
   - 推論は `ort`(ONNX Runtime。`load-dynamic` で `ORT_DYLIB_PATH` から読む)と `tokenizers`(fancy-regex。C のライブラリなし)。モデルのファイルは最初に使うときに Hugging Face から `~/.cache/yarimochi/models/<repo>/<revision>/` に取り、読み込んだモデルはサーバーの中で使い回す。データセットには書き込まない。
   - ONNX Runtime は flake で Microsoft の配布物 1.32.0 を固定して取る。nixpkgs 25.11 の 1.22.2 では、`ort` 2.0.0-rc.15 がセッションを作るときに SIGTRAP で落ちた。
   - sample は `docker/sample/jqara.py` で `jqara.lance`(JQaRA test の文章 144,372 件。Wikipedia を 400 字で区切ったもの。`vec` は hotchpotch/bekko-embedding-v1-a8m の 384 次元、IVF_PQ cosine)と `jqara_questions.lance`(1,667 問。answers、正解の文章の `passage_id`、候補 100 件)を作る。モデルは `EMBED_SPEC` の JSON で差し替えられる。文書の埋め込みは Python の onnxruntime で、Rust と同じ ONNX ファイルから作る。Rust の値と Python の値が一致することを `embed.rs` の無視されたテスト(`cargo test -p yarimochi-core embed -- --ignored`)で確かめる。
   - 画面: prep の step に、モデル、revision、トークン数、次元数、読み込みと埋め込みの時間を出す。結果の表に、先頭の文字列のカラム(最大 3 つ、160 字まで)を出す(`query.rs` の `preview`。stable row id のテーブルでは出さない)。examples はデータセットごとに切り替える(`EXAMPLES_BY_DS`)。
   - ハイブリッド検索: `hybrid(vec, text, '日本で一番高い山は？', k = 10)`。lance には 1 回の scan でベクトルと全文検索を合わせる機能がない(lance の "hybrid" は index に入っている fragment と入っていない fragment を合わせる意味)。LanceDB と同じく、ベクトル検索と全文検索を別々に `analyze_plan` で実行し、RRF(1/(60 + 順位) の和。LanceDB の既定の reranker)で上位 k 件にまとめる。plan は 2 つの木を、yarimochi が計算する `RRF` の箱(破線)の下に並べる(`query.rs` の `under_rrf`、`rrf`)。読み取りはそれぞれの検索の木の演算子に割り当てる。Result の表に RRF の値と、ベクトル側と全文検索側の順位、`_distance`、`_score` を出す。全体の時間は 2 つの検索の和。
   - 日本語の全文検索の index: `jqara.lance` の `text` に INVERTED を `base_tokenizer="icu"`(ICU の辞書で単語に分ける。lance に組み込みで、feature も辞書のファイルも要らない)、stem と stop words なしで作る(`jqara.py` の `ensure_fts`。既にあるテーブルにも足す。2 秒ほど)。
   - まだ: 結果が JQaRA の正解の文章かどうかの印(`jqara_questions.lance` の `relevant` と照らす)。ハイブリッドの全文検索側の index の中(Query の `index` はベクトル側の index だけを持つので、MatchQuery の step では index の中を出さない)。k が 20 を超えると、各検索の結果が 20 件で切れたまま RRF をとる(`MAX_ADDRS`)。

検討中の候補(まだ TODO にはしていない): タイムトラベル・タグ・ブランチ(`tree/`)、検索のパラメータ(`nprobes`、`refine_factor`、フィルタを検索の前にかけるか後にかけるか)、キャッシュの効き方、lance の新しい機能(MemWAL、クラスタリング)。LanceDB 側の機能(埋め込み関数、リランカー、ネームスペース)は構造を見るという目的から外れるので画面は作らず、LanceDB と Lance の層の違いを示す図 1 枚にとどめる方針。

7 は Index Structure、8 は Query のページとして作る(上の各項目の「決めたこと」)。9 は地図の「変更」の見方(2 つの時点の差を朱色で残す)と同じ見せ方を、実行前と実行後の比較に使い、その間を動きでつなぐ形が考えられる。図の約束(直線と直角の線だけ、数値は実データだけ)はそのまま守る。メニューには TODO 7〜13 の入口(Versions、Deletion Files、Row IDs、Index Structure、Query、Optimize、I/O)をグレーの状態で置いてある。Indices(一覧)は実装済み。

## 6. CI と依存の更新

- `.github/workflows/ci.yml`: main への push と PR で、`just check`、`node --check`、`cargo deny check`、zizmor(workflow の監査)を実行する。action はコミットの SHA で固定し、トークンはジョブごとに最小の権限にしている。
- Dependabot が cargo と github-actions の更新 PR を週 1 回作る(公開から 7 日たった版だけ)。lance 系は対象外で、pylance と合わせて手で上げる。
- `.github/workflows/dependabot-auto-merge.yml`: Dependabot の patch と minor の PR に auto-merge を設定する。main の ruleset「main · required CI」が CI の 3 ジョブを必須にしているので、CI が通ったときだけマージされる。major は手でマージする。
- ruleset は 2 つ。「main」は削除と force push を禁止する(誰も素通りできない)。「main · required CI」は必須のチェックで、リポジトリの管理者は素通りできる(main に直接 push するため)。
- `deny.toml` で無視している advisory は、lance の奥の依存から来るもの。lance を上げるときに見直す。

## 7. 注意

- **git にはコミットしていない。** ファイルを置いただけなので、内容を確認してからコミットすること。
- **既定は読み取り専用。** 初版には、対象のデータセットへ書き込む手段を持たせない。`make-sample` だけは新しいディレクトリに書くが、既存のディレクトリは上書きしない。
- **`lance` 系クレートは更新が速い。** 公式 CLI の lance-tools は 2026 年 7 月の 8.0.0 から 11 月末の 15.0.0 まで進んでいる。バージョンは固定し、API の違いは `yarimochi-core` の中で吸収する。
- **内部クレートの API は安定していない。** インデックスの中身を読むのに使う `lance-index` は、プロジェクト側が安定性を保証していない。依存する箇所を少数のモジュールに絞る。
