# yarimochi のよく使うコマンド。`just` だけで一覧が出る。

# コマンドの一覧を出す
default:
    @just --list --unsorted

# ブラウザで見る画面を起動する。起動したら http://127.0.0.1:8080 を開く
serve path="./sample_db" port="8080":
    @echo "http://127.0.0.1:{{port}} を開いてください(止めるときは Ctrl-C)"
    cargo run -q -- serve {{path}} --port {{port}}

# ストレージの内訳を表で出す(例: just storage ./sample_db/demo.lance)
storage path="./sample_db":
    cargo run -q -- storage {{path}}

# ストレージの内訳を JSON で出す
storage-json path="./sample_db":
    cargo run -q -- storage {{path}} --json

# サンプルの LanceDB を ./sample_db に作る(あるテーブルは上書きせずに飛ばす)
sample:
    docker compose run --rm sample

# サンプルを消して作り直す
[confirm("./sample_db を消して作り直します。よろしいですか? [y/N]")]
sample-reset:
    rm -rf ./sample_db
    docker compose run --rm sample

# テストを実行する
test:
    cargo test

# clippy とフォーマットの確認をする
lint:
    cargo clippy --all-targets -- -D warnings
    cargo fmt --check

# コードを整形する
fmt:
    cargo fmt

# 依存の脆弱性、ライセンス、取得元を確かめる(deny.toml。初回は RustSec の DB を取得する)
deny:
    cargo deny check

# テストとリンタをまとめて実行する(commit の前に)
check: test lint

