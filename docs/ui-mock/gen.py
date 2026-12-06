"""Generates the yarimochi UI mock screens (shared shell + per-screen body).

Run `python3 docs/ui-mock/gen.py` to rebuild the standalone HTML files next to
this script. Open main.html in a browser; the left menu links the screens and
the "?" buttons show explanations on hover.

Setting YARIMOCHI_CANVAS_OUT to a directory also writes the `.dc.html` variant
used by the Claude design canvas the mock was drawn on.
"""
import os
import pathlib
import re

HERE = pathlib.Path(__file__).parent
CANVAS_OUT = os.environ.get("YARIMOCHI_CANVAS_OUT")

BASE_CSS = """body{margin:0;background:#08090a}
a{color:#a3abb6}a:hover{color:#ffffff}
.nv{display:block;padding:10px 12px;text-decoration:none;font-size:13px;line-height:24px}
.nv:hover{background:#121519}
.mono{font-family:'JetBrains Mono',ui-monospace,monospace;font-variant-numeric:tabular-nums}
.card{border:1px solid #1c1f24}
.lbl{font-family:'JetBrains Mono',ui-monospace,monospace;font-size:11px;color:#8b939e;letter-spacing:.05em}
.q{position:relative;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;margin-left:6px;padding:0;border:1px solid #2f343c;background:transparent;color:#8b939e;font:11px 'JetBrains Mono',monospace;cursor:help;vertical-align:middle}
.q:hover,.q:focus{color:#ffffff;border-color:#ff5a36;outline:none}
.tt{display:none;position:absolute;z-index:9;top:30px;left:0;width:280px;padding:10px 12px;background:#14171b;border:1px solid #2f343c;color:#dfe3e8;font:12.5px/1.6 Inter,'Noto Sans JP',sans-serif;text-align:left;letter-spacing:0;white-space:normal}
.q:hover .tt,.q:focus .tt{display:block}
"""

NAV = [
    ("テーブル形式", [("概観", "Main"), ("ストレージマップ", "Storage"), ("バージョン履歴", None), ("フラグメント", "Fragments")]),
    ("ファイル形式", [("ファイル解剖", "Anatomy"), ("エンコーディングと圧縮", "Encoding")]),
    ("インデックス", [("インデックス一覧", None), ("クエリの流れ", None)]),
]
ACTIVE = ' aria-current="page" style="background: #121519; color: #ffffff; box-shadow: inset 2px 0 0 #ff5a36"'


def tip(text, right=False):
    pos = ' style="left: auto; right: 0"' if right else ""
    return f'<button type="button" class="q">?<span class="tt" role="tooltip"{pos}>{text}</span></button>'


def nav(active):
    out = []
    for group, items in NAV:
        out.append(f'<div>\n<div class="lbl" style="padding: 0 12px 4px">{group}</div>')
        for label, key in items:
            href = f"{key}.dc.html" if key else "#"
            out.append(f'<a class="nv" href="{href}"{ACTIVE if key == active else ""}>{label}</a>')
        out.append("</div>")
    return "\n".join(out)


def page(key, title, css, header_chips, body, height):
    chips = "\n".join(header_chips)
    return f"""<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<title>yarimochi {title}</title>
<script src="./support.js"></script>
</head>
<body>
<x-dc>
<helmet>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&family=Noto+Sans+JP:wght@400;500;700&display=swap">
<style>
{BASE_CSS}{css}</style>
</helmet>
<div style="display: flex; flex-wrap: wrap; min-height: 100vh; background: #08090a; color: #f2f3f5; font-family: Inter, 'Noto Sans JP', system-ui, sans-serif; font-size: 13px; line-height: 1.5">

<nav aria-label="ビュー" style="flex: 1 1 232px; box-sizing: border-box; padding: 20px 14px; border-right: 1px solid #1c1f24; background: #08090a; display: flex; flex-direction: column; gap: 18px">
<div style="display: flex; align-items: center; gap: 10px; padding: 0 8px">
<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#ff5a36" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20 15 9"/><path d="M13 5l6 0 0 6-4 2-4-4z"/></svg>
<span style="font-family: 'JetBrains Mono', monospace; font-weight: 500; font-size: 14px; letter-spacing: .04em">yarimochi</span>
</div>
<button type="button" class="card" style="background: transparent; display: flex; justify-content: space-between; align-items: center; padding: 10px 12px; min-height: 44px; color: #f2f3f5; font: inherit; cursor: pointer; text-align: left">
<span><span class="lbl" style="display: block">テーブル</span><span class="mono" style="font-size: 13px">demo.lance</span></span>
<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#8b939e" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
</button>
{nav(key)}
<div class="lbl mono" style="margin-top: auto; padding: 0 12px">lance 15.0.0</div>
</nav>

<main style="flex: 999 1 560px; min-width: 0; box-sizing: border-box; padding: 24px 32px 40px; display: flex; flex-direction: column; gap: 20px">

<header style="display: flex; flex-wrap: wrap; align-items: center; gap: 12px">
<div style="flex: 1 1 280px; min-width: 0">
<div class="lbl mono" style="overflow-wrap: anywhere">sample_db / demo.lance</div>
<h1 style="margin: 2px 0 0; font-size: 20px; font-weight: 600; letter-spacing: -.01em">{title}</h1>
</div>
{chips}
</header>
{body}
</main>
</div>
</x-dc>
<script type="text/x-dc" data-dc-script data-props='{{"$preview":{{"width":1440,"height":{height}}}}}'>
class Component extends DCLogic {{
renderVals() {{
return {{}};
}}
}}
</script>
</body>
</html>
"""


def chip(text, muted=False):
    color = "; color: #a3abb6" if muted else ""
    return f'<span class="card mono" style="padding: 6px 10px; font-size: 12px{color}">{text}</span>'


RO = '<span class="mono" style="padding: 6px 10px; font-size: 12px; border: 1px solid #1c1f24; color: #7fd6ae">読み取り専用</span>'
H2 = 'style="margin: 0; font-size: 13px; font-weight: 600; letter-spacing: .04em"'
TABLE_CSS = """td,th{padding:8px 12px;text-align:left;border-top:1px solid #16191d;font-weight:400;vertical-align:middle}
th{color:#8b939e;font-size:11px;letter-spacing:.06em;border-top:none}
"""
CELL_CSS = """.c{box-sizing:border-box;min-width:0;padding:8px 8px;border:1px solid #262a31;margin-left:-1px;font-family:'JetBrains Mono',monospace;font-size:11px;line-height:1.5;white-space:nowrap;overflow:hidden}
.hi{background:#1c4270;color:#ffffff;border-color:#4d9fff}
.gh{border-style:dashed;color:#8b939e}
.tag{display:inline-block;width:16px;line-height:16px;text-align:center;border:1px solid #ff5a36;color:#ff5a36;font-family:'JetBrains Mono',monospace;font-size:10px;margin-right:6px}
"""

# ---------------------------------------------------------------- Main
def sw(color):
    return f'<span aria-hidden="true" style="display: inline-block; width: 10px; height: 10px; background: {color}; margin-right: 8px"></span>'


def tile(label, value, sub):
    return f"""<div class="tile" style="flex: 1 1 200px; padding: 18px 20px">
<div class="lbl">{label}</div>
<div class="mono" style="font-size: 34px; font-weight: 400; letter-spacing: -.03em; line-height: 1.2; margin-top: 6px">{value}</div>
<div class="lbl mono" style="margin-top: 6px">{sub}</div>
</div>"""


R = 'class="mono" style="text-align: right"'
main_body = f"""
<section aria-label="主要な数値" style="display: flex; flex-wrap: wrap; border: 1px solid #1c1f24; overflow: hidden">
{tile("有効な行数", "104,480", "物理 124,000 · 削除済み 19,520")}
{tile("フラグメント", "6", "データファイル 11")}
{tile("バージョン", "15", "タグ 1 · ブランチ 0")}
{tile("ディスク上の合計", '426.0 <span style="font-size: 15px; color: #8b939e">MB</span>', "446,693,376 バイト")}
</section>

<section class="card" style="padding: 18px 20px">
<div style="display: flex; justify-content: space-between; align-items: center; gap: 12px">
<h2 {H2}>容量の内訳{tip("テーブル 1 つはディレクトリ 1 つです。データ本体、バージョンごとのマニフェスト、インデックスが別々の場所に置かれます。")}</h2>
<a href="Storage.dc.html" style="font-size: 13px; color: #ff5a36; padding: 10px 0">ストレージマップで見る →</a>
</div>
<div role="img" aria-label="ディレクトリ別の容量。data が 78.8%、_indices が 20.8%、その他が 0.4%" style="display: flex; height: 18px; overflow: hidden; margin-top: 8px; gap: 1px">
<div style="flex: 335.8 1 0; background: #4d9fff"></div>
<div style="flex: 88.6 1 0; background: #a88bff"></div>
<div style="flex: 1.6 1 0; background: #8b94a1"></div>
</div>
<div style="overflow-x: auto; margin-top: 10px">
<table style="width: 100%; border-collapse: collapse; font-size: 13px">
<tr><th scope="col">ディレクトリ</th><th scope="col">中身</th><th scope="col" style="text-align: right">ファイル数</th><th scope="col" style="text-align: right">サイズ</th><th scope="col" style="text-align: right">割合</th></tr>
<tr><td class="mono">{sw("#4d9fff")}data/</td><td style="color: #a3abb6">カラムデータ本体</td><td {R}>11</td><td {R}>335.8 MB</td><td {R}>78.8%</td></tr>
<tr><td class="mono">{sw("#a88bff")}_indices/</td><td style="color: #a3abb6">インデックス 6 個</td><td {R}>14</td><td {R}>88.6 MB</td><td {R}>20.8%</td></tr>
<tr><td class="mono">{sw("#8b94a1")}_versions/</td><td style="color: #a3abb6">マニフェスト</td><td {R}>15</td><td {R}>0.7 MB</td><td {R}>0.2%</td></tr>
<tr><td class="mono">{sw("#ff8f8f")}_deletions/</td><td style="color: #a3abb6">削除ファイル</td><td {R}>3</td><td {R}>0.6 MB</td><td {R}>0.1%</td></tr>
<tr><td class="mono">{sw("#56646f")}_transactions/</td><td style="color: #a3abb6">コミットの記録</td><td {R}>15</td><td {R}>0.3 MB</td><td {R}>0.1%</td></tr>
</table>
</div>
</section>

<section class="card" style="padding: 18px 20px">
<h2 {H2}>最近のバージョン{tip("更新のたびに新しいバージョンができます。既存のファイルは書き換えず、ファイルを足すことで変更を表します。")}</h2>
<div style="overflow-x: auto; margin-top: 6px">
<table style="width: 100%; border-collapse: collapse; font-size: 13px">
<tr><th scope="col">バージョン</th><th scope="col">操作</th><th scope="col">内容</th><th scope="col" style="text-align: right">増えたファイル</th></tr>
<tr><td class="mono">v15</td><td>追記</td><td style="color: #a3abb6">20,000 行を追加</td><td {R}>+1</td></tr>
<tr><td class="mono">v14</td><td>インデックス作成</td><td style="color: #a3abb6"><span class="mono">text</span> に全文検索</td><td {R}>+3</td></tr>
<tr><td class="mono">v13</td><td>インデックス作成</td><td style="color: #a3abb6"><span class="mono">tags</span> に Label List</td><td {R}>+1</td></tr>
<tr><td class="mono">v12</td><td>インデックス作成</td><td style="color: #a3abb6"><span class="mono">category</span> に Bitmap</td><td {R}>+1</td></tr>
</table>
</div>
</section>
"""

# ---------------------------------------------------------------- Storage
STORAGE_CSS = """.cell{box-sizing:border-box;min-width:0;min-height:0;overflow:hidden;padding:8px 10px;font-size:12px;line-height:1.45}
.d{background:#132b46;color:#cfe3fb}
.i{background:#271f4a;color:#ddd4fb}
dt{font-family:'JetBrains Mono',ui-monospace,monospace;color:#8b939e;font-size:11px;letter-spacing:.06em}dd{margin:0 0 10px}
"""


def dcell(flex, name, size, extra=""):
    ex = f"<div>{extra}</div>" if extra else ""
    return f'<div class="cell d" style="flex: {flex} 1 0"><div class="mono" style="font-weight: 500">{name}</div><div class="mono">{size}</div>{ex}</div>'


def lg(color, text):
    return f'<span><span aria-hidden="true" style="display: inline-block; width: 10px; height: 10px; background: {color}; margin-right: 6px"></span>{text}</span>'


storage_body = f"""
<div style="display: flex; flex-wrap: wrap; gap: 18px; align-items: center; font-size: 13px; color: #c9ced6">
<span>面積 = ファイルサイズ{tip("行を追記するたびに新しいフラグメントができ、データファイルが 1 つ増えます。既存のファイルは書き換わりません。")}</span>
{lg("#4d9fff", "データ")}
{lg("#a88bff", "インデックス")}
{lg("#8b94a1", "その他")}
<span><span aria-hidden="true" style="display: inline-block; width: 10px; height: 10px; border: 2px solid #ff5a36; box-sizing: border-box; margin-right: 6px"></span>選択中</span>
</div>

<div style="display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-start">

<section class="card" aria-label="ファイルのツリーマップ" style="flex: 7 1 520px; min-width: 0; padding: 14px">
<div style="display: flex; gap: 2px; height: 560px">

<div style="flex: 335.8 1 0; min-width: 0; display: flex; flex-direction: column; gap: 2px">
<div class="mono" style="font-size: 12px; color: #9cc6ff">data/ · 335.8 MB · 78.8%</div>
<div style="flex: 1 1 0; min-height: 0; display: flex; gap: 2px">
<a class="cell d" href="Anatomy.dc.html" style="flex: 128.1 1 0; text-decoration: none; outline: 2px solid #ff5a36; outline-offset: -2px; background: #1c4270">
<div class="mono" style="font-weight: 500; color: #ffffff">フラグメント 0</div>
<div class="mono">128.1 MB</div>
<div>40,000 行</div>
</a>
<div style="flex: 207.7 1 0; min-width: 0; display: flex; flex-direction: column; gap: 2px">
<div style="flex: 95.8 1 0; min-height: 0; display: flex; gap: 2px">
{dcell(48, "フラグメント 1", "48.0 MB", "削除 4,000")}
{dcell(47.8, "フラグメント 2", "47.8 MB", "削除 320")}
</div>
<div style="flex: 96.1 1 0; min-height: 0; display: flex; gap: 2px">
{dcell(47.9, "フラグメント 3", "47.9 MB", "削除 15,200")}
{dcell(48.2, "フラグメント 5", "48.2 MB", "未インデックス")}
</div>
<div style="flex: 15.8 1 0; min-height: 40px; display: flex; gap: 2px">
<div class="cell d mono" style="flex: 9.6 1 0; padding: 6px 10px">フラグメント 4 · 9.6 MB</div>
<div class="cell d mono" style="flex: 6.2 1 0; padding: 6px 10px">追加列 · 6.2 MB</div>
</div>
</div>
</div>
</div>

<div style="flex: 90.2 1 0; min-width: 0; display: flex; flex-direction: column; gap: 2px">
<div class="mono" style="font-size: 12px; color: #c9b9ff">_indices/ · 88.6 MB</div>
<div class="cell i" style="flex: 38.9 1 0"><div class="mono" style="font-weight: 500">vec_small</div><div class="mono">IVF_HNSW_SQ</div><div class="mono">38.9 MB</div></div>
<div class="cell i" style="flex: 21.4 1 0"><div class="mono" style="font-weight: 500">embedding</div><div class="mono">IVF_PQ · 21.4 MB</div></div>
<div class="cell i" style="flex: 19.6 1 0"><div class="mono" style="font-weight: 500">text</div><div class="mono">INVERTED · 19.6 MB</div></div>
<div class="cell i mono" style="flex: 8.7 1 0; min-height: 34px; padding: 6px 10px">他 3 個 · 8.7 MB</div>
<div class="cell mono" style="flex: 1.6 1 0; min-height: 34px; padding: 6px 10px; background: #2a2f36; color: #d5dae0">その他 · 1.6 MB</div>
</div>

</div>
</section>

<aside class="card" aria-label="選択中のファイル" style="flex: 3 1 280px; min-width: 0; padding: 18px 20px">
<div class="lbl">選択中</div>
<h2 class="mono" style="margin: 4px 0 12px; font-size: 13px; font-weight: 500; overflow-wrap: anywhere">data/7c1e09b2-4f6a-4d1b-9a3e-5d20c8f1a4e7.lance</h2>
<dl style="margin: 0; font-size: 13px">
<dt>種別</dt><dd>データファイル</dd>
<dt>サイズ</dt><dd class="mono">128.1 MB</dd>
<dt>フラグメント</dt><dd class="mono">0</dd>
<dt>行数</dt><dd class="mono">40,000</dd>
<dt>作成されたバージョン</dt><dd class="mono">v1</dd>
</dl>
<a href="Anatomy.dc.html" style="display: flex; justify-content: space-between; padding: 12px 14px; background: #ff5a36; color: #08090a; font-weight: 600; text-decoration: none">ファイル解剖で開く <span aria-hidden="true">→</span></a>
</aside>

</div>
"""

# ---------------------------------------------------------------- Anatomy
C_FT, C_OF, C_CM, C_PG = "#ff5a36", "#eec77a", "#7fd3e6", "#4d9fff"
ANATOMY_CSS = CELL_CSS + """.sg{box-sizing:border-box;min-width:0;padding:10px 10px 12px;border:1px solid #2f343c;border-top-width:3px;margin-left:-1px}
.pg{flex:1 1 0;height:26px;background:#132b46;border-left:1px solid #08090a}
.arc{position:absolute;border:1px solid #8b939e;border-bottom:0;color:#8b939e;font:11px 'JetBrains Mono',monospace}
.arc b{position:absolute;left:-5px;bottom:-11px;font-weight:400}
.pk{padding:10px 12px;min-height:44px;background:transparent;border:1px solid #262a31;margin-left:-1px;color:#a3abb6;font:12px 'JetBrains Mono',monospace;cursor:pointer}
.mbk{display:flex;gap:6px;padding:8px;background:#1a1113;border:1px solid #3a2226}
.bx{box-sizing:border-box;padding:6px 8px;background:#132b46;border:1px solid #2f5e94;font:11px/1.5 'JetBrains Mono',monospace;white-space:nowrap}
.sec{border:1px solid #1c1f24}
.sh{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;padding:10px 14px;background:#0f1114;border-bottom:1px solid #1c1f24}
.no{display:inline-block;padding:1px 6px;margin-right:8px;color:#08090a;font:500 11px/18px 'JetBrains Mono',monospace}
.sb{padding:14px}
"""


def no(n, color):
    return f'<span class="no" style="background: {color}">{n}</span>'


def sec_head(n, color, name, where, tiptext):
    return (f'<div class="sh">{no(n, color)}<h2 style="margin: 0; font-size: 14px; font-weight: 600; letter-spacing: .02em">{name}</h2>'
            f'<span class="lbl mono">{where}</span><span style="margin-left: auto">{tip(tiptext, right=True)}</span></div>')


def pgs(n, color=None, label=""):
    style = f' style="flex: {n} 1 0; background: {color}"' if color else f' style="flex: {n} 1 0"'
    return f'<div class="pg"{style} title="{label}"></div>'


def mbk(name, sizes, hi=False):
    border = "; border-color: #ff5a36" if hi else ""
    return f"""<div style="display: flex; flex-wrap: wrap; align-items: center; gap: 10px">
<div class="lbl mono" style="flex: 0 0 76px{'; color: #ffffff' if hi else ''}">{name}</div>
<div class="mbk" style="flex: 1 1 300px; min-width: 0{border}">
<div class="bx">header<br>8 B</div>
<div class="bx" style="background: transparent; border-style: dashed; color: #8b939e">rep<br>なし</div>
<div class="bx" style="background: transparent; border-style: dashed; color: #8b939e">def<br>なし</div>
<div class="bx" style="flex: 1 1 0">buffer 1 · 値<br>{sizes}</div>
</div>
</div>"""


def trow(cells, hi=False, head=False):
    cls = "c hi" if hi else "c"
    st = "; color: #8b939e" if head else ""
    return ('<div style="display: flex; padding-left: 1px; margin-top: -1px">'
            + "".join(f'<div class="{cls}" style="flex: {f} 1 0{st}">{t}</div>' for f, t in cells) + "</div>")


anatomy_body = f"""
<section aria-label="ファイル全体の地図">
<div style="position: relative; padding-top: 44px">
<div class="arc" style="left: 2.6%; width: 63.6%; top: 4px; height: 40px"><b>▾</b></div>
<div class="arc" style="left: 67.8%; width: 14.4%; top: 14px; height: 30px"><b>▾</b></div>
<div class="arc" style="left: 83.8%; width: 10.6%; top: 24px; height: 20px"><b>▾</b></div>
<div style="display: flex; padding-left: 1px">
<div class="sg" style="flex: 58 1 0; border-top-color: {C_PG}">
<div style="display: flex; justify-content: space-between; gap: 8px"><span>{no("04", C_PG)}<b>データページ</b></span><span class="mono" style="color: #a3abb6">134,258,840 B</span></div>
<div role="img" aria-label="ページの並び。カラムごとにページ数が違う。選択中の category は 1 ページ" style="display: flex; margin-top: 8px">
{pgs(1, label="id")}{pgs(1, "#ff5a36", "category")}{pgs(1, label="status")}{pgs(2, "#1c4270", "text")}{pgs(2, "#1c4270", "text")}{pgs(4, label="embedding")}{pgs(4, label="embedding")}{pgs(4, label="embedding")}{pgs(8, "#1c4270", "payload")}{pgs(8, "#1c4270", "payload")}{pgs(8, "#1c4270", "payload")}{pgs(8, "#1c4270", "payload")}
</div>
</div>
<div class="sg" style="flex: 18 1 0; border-top-color: {C_CM}">{no("03", C_CM)}<b>カラムメタデータ</b><div class="mono" style="color: #a3abb6; margin-top: 8px">63,488 B</div></div>
<div class="sg" style="flex: 14 1 0; border-top-color: {C_OF}">{no("02", C_OF)}<b>位置表</b><div class="mono" style="color: #a3abb6; margin-top: 8px">224 B</div></div>
<div class="sg" style="flex: 10 1 0; border-top-color: {C_FT}">{no("01", C_FT)}<b>フッタ</b><div class="mono" style="color: #a3abb6; margin-top: 8px">40 B</div></div>
</div>
<div class="lbl" style="display: flex; justify-content: space-between; margin-top: 6px"><span>← ファイルの先頭</span><span>末尾 · ここから読む →</span></div>
</div>
</section>

<section class="sec" aria-label="フッタ">
{sec_head("01", C_FT, "フッタ", "@ 134,322,552 · 40 B", "読み手が最初に読む場所です。ファイル末尾の固定長 40 バイトで、ほかの領域の位置を持ちます。")}
<div class="sb">
<div style="display: flex; flex-wrap: wrap; padding-left: 1px">
<div class="c" style="flex: 2 1 170px"><span class="tag">A</span>u64 · 134,258,840 → 03</div>
<div class="c" style="flex: 2 1 170px"><span class="tag">B</span>u64 · 134,322,328 → 02</div>
<div class="c" style="flex: 2 1 170px"><span class="tag">C</span>u64 · 134,322,536 → 02</div>
<div class="c" style="flex: 1 1 120px">u32 · バッファ数 1</div>
<div class="c" style="flex: 1 1 100px">u32 · 列数 13</div>
<div class="c" style="flex: 1 1 100px">u16 × 2 · v2.1</div>
<div class="c" style="flex: 1 1 70px; color: #ff5a36">LANC</div>
</div>
</div>
</section>

<section class="sec" aria-label="位置表">
{sec_head("02", C_OF, "位置表", "@ 134,322,328 · 224 B", "カラムごとのメタデータがどこにあるかを並べた表です。欲しいカラムの行だけを引けば、そのカラムのメタデータへ直接飛べます。")}
<div class="sb" style="display: flex; flex-wrap: wrap; gap: 24px">
<div style="flex: 3 1 360px; min-width: 0">
<div class="lbl" style="margin-bottom: 7px"><span class="tag">B</span>カラムメタデータの位置 · 13 行 · 208 B</div>
{trow([(2, "カラム"), (3, "位置 u64"), (2, "サイズ u64")], head=True)}
{trow([(2, "0 id"), (3, "134,258,840"), (2, "4,812")])}
{trow([(2, "1 small_int"), (3, "134,263,652"), (2, "4,790")])}
{trow([(2, "2 category"), (3, "134,268,442 → 03"), (2, "4,884")], hi=True)}
{trow([(2, "… 12 まで"), (3, ""), (2, "")], head=True)}
</div>
<div style="flex: 2 1 260px; min-width: 0">
<div class="lbl" style="margin-bottom: 7px"><span class="tag">C</span>グローバルバッファの位置 · 1 行 · 16 B</div>
{trow([(2, "バッファ"), (3, "位置 u64"), (2, "サイズ u64")], head=True)}
{trow([(2, "0 スキーマ"), (3, "134,250,000"), (2, "8,840")])}
</div>
</div>
</section>

<section class="sec" aria-label="カラムメタデータ">
{sec_head("03", C_CM, "カラムメタデータ", "@ 134,258,840 · 63,488 B · 13 個", "カラムごとに、ページの行数、エンコーディング、各バッファの位置とサイズを持ちます。ここを読めば、データページのどこを読めばよいかが分かります。")}
<div class="sb">
<div style="display: flex; flex-wrap: wrap; padding-left: 1px" role="group" aria-label="カラムを選ぶ">
<button type="button" class="pk">id</button>
<button type="button" class="pk" aria-pressed="true" style="background: #121519; color: #ffffff; box-shadow: inset 0 -2px 0 #ff5a36">category</button>
<button type="button" class="pk">text</button>
<button type="button" class="pk">embedding</button>
<button type="button" class="pk">payload</button>
<button type="button" class="pk">ほか 8 列</button>
</div>
<div class="lbl" style="margin: 14px 0 7px">pages[0]</div>
{trow([(2, "length"), (2, "priority"), (4, "encoding"), (5, "buffer_offsets → 04"), (4, "buffer_sizes")], head=True)}
{trow([(2, "40,000"), (2, "0"), (4, "mini-block + dictionary"), (5, "412,672 · 412,736 · 432,832"), (4, "20 · 20,080 · 112")], hi=True)}
</div>
</section>

<section class="sec" aria-label="データページ">
{sec_head("04", C_PG, "データページ", "category · ページ 0 · @ 412,672 · 20,212 B", "実際の値が入る場所です。このページは mini-block 構造で、値を小さなブロックに分けて並べます。1 つの値を読むには、その値を含むブロック 1 個だけを読めば足ります。")}
<div class="sb">
<div style="display: flex; flex-wrap: wrap; gap: 24px; align-items: flex-start">

<div style="flex: 1 1 240px; min-width: 0">
<div class="lbl">バッファ 0 · ブロックメタデータ · 20 B{tip("ミニブロック 1 個につき 2 バイトです。下位 4 ビットが値の数の log2、上位 12 ビットが 8 バイト語の数を表します。最後のブロックは 0 で、ページの残り全部を意味します。")}</div>
<div style="display: flex; flex-direction: column; gap: 8px; margin-top: 8px">
<div style="display: flex; align-items: center; gap: 12px"><div class="bx" style="flex: 0 0 88px; text-align: center">0xC<br>0x101</div><div class="mono" style="font-size: 12px; color: #c9ced6">4,096 値<br>257 語(2,056 B)</div></div>
<div class="lbl" style="padding-left: 36px">⋮ × 9</div>
<div style="display: flex; align-items: center; gap: 12px"><div class="bx" style="flex: 0 0 88px; text-align: center">0x0<br>0x0</div><div class="mono" style="font-size: 12px; color: #c9ced6">残り全部<br>3,136 値(1,576 B)</div></div>
</div>
</div>

<div style="flex: 2 1 420px; min-width: 0">
<div class="lbl">バッファ 1 · ミニブロック · 20,080 B{tip("null やリストを含むカラムでは、rep と def のレベルが値の前に並びます。このカラムにはどちらもありません。")}</div>
<div style="display: flex; flex-direction: column; gap: 8px; margin-top: 8px">
{mbk("ブロック 0", "2,048 B · 4 bit × 4,096")}
<div class="lbl" style="padding-left: 86px">⋮</div>
{mbk("ブロック 3", "2,048 B · 行 12,288 – 16,383", hi=True)}
<div class="lbl" style="padding-left: 86px">⋮</div>
{mbk("ブロック 9", "1,568 B · 4 bit × 3,136")}
</div>
</div>

<div style="flex: 1 1 190px; min-width: 0">
<div class="lbl">バッファ 2 · 辞書 · 112 B{tip("値の種類が少ないカラムは、値そのものを 1 回だけ保存し、各行には番号だけを置きます。このカラムは 10 種類なので番号は 4 ビットで足ります。", right=True)}</div>
<div style="display: flex; flex-direction: column; padding-top: 1px; margin-top: 8px">
<div class="c" style="margin: -1px 0 0">0 → books</div><div class="c" style="margin: -1px 0 0">1 → garden</div><div class="c" style="margin: -1px 0 0">2 → kitchen</div><div class="c" style="margin: -1px 0 0; color: #8b939e">… 9 まで</div>
</div>
</div>

</div>

<div style="border-top: 1px dashed #2f343c; margin-top: 18px; padding-top: 14px; display: flex; flex-wrap: wrap; gap: 24px">
<div style="flex: 1 1 300px; min-width: 0">
<div class="lbl">ほかの構造 · <span style="color: #eec77a">full-zip</span> · embedding{tip("大きな値は行ごとに並べます。固定幅で null がなければ値が隙間なく並び、行番号 × 幅で直接飛べます。可変幅や null がある場合は、各値の前に制御語が付き、行の開始位置を別の索引が持ちます。")}</div>
<div style="display: flex; padding-left: 1px; margin-top: 8px"><div class="c" style="flex: 1 1 0">行 0 · 512 B</div><div class="c" style="flex: 1 1 0">行 1 · 512 B</div><div class="c" style="flex: 1 1 0">行 2 · 512 B</div><div class="c" style="flex: 0 1 30px; color: #8b939e">…</div></div>
</div>
<div style="flex: 1 1 300px; min-width: 0">
<div class="lbl">ほかの構造 · <span style="color: #c3c9d1">blob</span> · payload{tip("ページには位置とサイズだけを置き、大きな実体はファイル内の別の場所に書きます。", right=True)}</div>
<div style="display: flex; padding-left: 1px; margin-top: 8px"><div class="c" style="flex: 1 1 0">position · u64</div><div class="c" style="flex: 1 1 0">size · u64</div><div class="c gh" style="flex: 1 1 0">実体は別の場所</div></div>
</div>
</div>
</div>
</section>
"""

# ---------------------------------------------------------------- Encoding
ENC_CSS = TABLE_CSS.replace("8px 12px", "8px 8px") + """.chip{display:inline-block;padding:1px 6px;border:1px solid currentColor;font-family:'JetBrains Mono',ui-monospace,monospace;font-size:11px;white-space:nowrap;margin-right:4px}
.mb{color:#7fd3e6}.fz{color:#eec77a}.bl{color:#c3c9d1}
.trk{height:6px;background:#1c1f24;overflow:hidden;min-width:70px}
.fil{height:6px;background:#4d9fff}
.box{border:1px solid #262a31;padding:10px 12px}
"""


def erow(name, typ, chipcls, chiptxt, comp, pct, sizes, ratio, sel=False):
    tr = ' style="background: #121519; box-shadow: inset 2px 0 0 #ff5a36"' if sel else ""
    nm = ' style="color: #ffffff; font-weight: 500"' if sel else ""
    return (f'<tr{tr}><td class="mono"{nm}>{name}<div class="lbl mono">{typ}</div></td>'
            f'<td><span class="chip {chipcls}">{chiptxt}</span> {comp}</td>'
            f'<td><div class="trk" aria-hidden="true"><div class="fil" style="width: {pct}%"></div></div></td>'
            f'<td class="mono" style="text-align: right; white-space: nowrap">{sizes}</td>'
            f'<td class="mono" style="text-align: right">{ratio}</td></tr>')


encoding_body = f"""
<div style="display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-start">

<section class="card" style="flex: 7 1 520px; min-width: 0; padding: 16px 18px">
<h2 {H2}>カラムとエンコーディング{tip("元サイズは、そのカラムを Arrow 配列として読んだときのバッファ合計です。バーは元サイズに対するディスク上サイズの割合を示します。")}</h2>
<div style="overflow-x: auto; margin-top: 4px">
<table style="width: 100%; border-collapse: collapse; font-size: 13px">
<tr><th scope="col">カラム · 型</th><th scope="col">構造 · 圧縮</th><th scope="col">ディスク / 元</th><th scope="col" style="text-align: right">元 → ディスク</th><th scope="col" style="text-align: right">圧縮率</th></tr>
{erow("id", "int64", "mb", "mini-block", "bitpacking", 25, "320 KB → 80 KB", "4.0×")}
{erow("category", "string", "mb", "mini-block", "dictionary", 4, "480 KB → 20 KB", "24×", sel=True)}
{erow("status", "int8", "mb", "mini-block", "RLE", 1, "40 KB → 0.4 KB", "100×")}
{erow("text", "string", "mb", "mini-block", "FSST", 61, "6.4 MB → 3.9 MB", "1.6×")}
{erow("price", "float64", "mb", "mini-block", "flat", 100, "320 KB → 320 KB", "1.0×")}
{erow("price_zstd", "float64", "mb", "mini-block", "BSS + zstd", 89, "320 KB → 286 KB", "1.1×")}
{erow("embedding", "float32[128]", "fz", "full-zip", "flat", 100, "20.5 MB → 20.5 MB", "1.0×")}
{erow("payload", "large_binary", "bl", "blob", "", 100, "99.6 MB → 99.6 MB", "1.0×")}
</table>
</div>
</section>

<aside class="card" aria-label="選択中のカラム" style="flex: 3 1 300px; min-width: 0; padding: 18px 20px">
<div class="lbl">選択中のカラム</div>
<h2 class="mono" style="margin: 4px 0 12px; font-size: 15px; font-weight: 500">category <span style="color: #8b939e; font-size: 12px">string</span></h2>
<div class="lbl" style="margin-bottom: 6px">エンコーディングの入れ子{tip("値の種類が 10 しかないため辞書になっています。同じ文字列でも text は値がほぼすべて異なるので、辞書ではなく FSST が選ばれます。", right=True)}</div>
<div class="box" style="border-color: #2c5560">
<div class="mono" style="font-size: 12px; color: #7fd3e6">mini-block</div>
<div class="box" style="margin-top: 8px">
<div class="mono" style="font-size: 12px">dictionary</div>
<div style="display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px">
<div class="box" style="flex: 1 1 110px"><div class="lbl">indices</div><div class="mono" style="font-size: 12px">fixed width</div><div class="lbl mono">bits_per_value=4</div><div class="mono" style="margin-top: 6px; padding: 4px 6px; background: #132b46; font-size: 11px">buffer</div></div>
<div class="box" style="flex: 1 1 110px"><div class="lbl">items</div><div class="mono" style="font-size: 12px">variable width</div><div class="lbl mono">10 個</div><div class="mono" style="margin-top: 6px; padding: 4px 6px; background: #132b46; font-size: 11px">buffer</div></div>
</div>
</div>
</div>
<a href="Anatomy.dc.html" style="display: flex; justify-content: space-between; margin-top: 14px; padding: 12px 14px; border: 1px solid #ff5a36; color: #ff5a36; text-decoration: none">ページの中身を見る <span aria-hidden="true">→</span></a>
</aside>

</div>
"""

# ---------------------------------------------------------------- Fragments
FRAG_CSS = CELL_CSS + """.col{flex:1 1 0;min-width:0;border:1px dashed #3a5f8a;padding:6px 8px;font:11.5px/2.2 'JetBrains Mono',monospace;white-space:nowrap;overflow:hidden}
.col b{display:block;color:#ffffff;font-weight:500}
.x{color:#ff8f8f;text-decoration:line-through}
.df{flex:3 1 260px;min-width:0;padding:10px;background:#0c1a2b;border:1px solid #2f5e94}
.fr{flex:1 1 96px;min-width:0;padding:10px;border:1px solid #2f343c;margin-left:-1px;font:11.5px/1.6 'JetBrains Mono',monospace}
"""


def col(name, rows, deleted=2):
    cells = "".join(f'<span class="x" style="display: block">{r}</span>' if i == deleted else f'<span style="display: block">{r}</span>' for i, r in enumerate(rows))
    return f'<div class="col"><b>{name}</b>{cells}</div>'


def frag(n, rows, note="", sel=False):
    st = ' style="background: #1c4270; border-color: #4d9fff; color: #ffffff"' if sel else ""
    nt = f'<div style="color: {"#ffd2c7" if sel else "#ff8f8f"}">{note}</div>' if note else ""
    return f'<div class="fr"{st}><b style="font-weight: 500">フラグメント {n}</b><div>{rows} 行</div>{nt}</div>'


fragments_body = f"""
<section class="card" style="padding: 16px 18px">
<div style="display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px">
<h2 {H2}>マニフェスト v15{tip("マニフェストは 1 つのバージョンの完全な記述です。スキーマ、フラグメントの一覧、インデックスの一覧を持ちます。書き換えられることはなく、更新のたびに新しいマニフェストが作られます。")}</h2>
<span class="lbl mono">_versions/ · 47 KB ← トランザクション 14-9f3c….txn</span>
</div>
<div style="display: flex; flex-wrap: wrap; gap: 8px 32px; margin-top: 10px; color: #c9ced6" class="mono">
<span>fields 14</span><span>version 15</span><span>file format 2.1</span><span>reader flags: 削除ファイルあり</span>
</div>
<div style="display: flex; flex-wrap: wrap; padding-left: 1px; margin-top: 12px">
{frag(0, "40,000")}
{frag(1, "20,000", "削除 4,000")}
{frag(2, "20,000", "削除 320", sel=True)}
{frag(3, "20,000", "削除 15,200")}
{frag(4, "4,000")}
{frag(5, "20,000")}
</div>
<div style="border-top: 1px dashed #3a3f48; margin-top: 14px; padding-top: 10px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center">
<span class="lbl">index section{tip("インデックスはマニフェストから参照されます。各インデックスは、作成時点で存在したフラグメントだけを覆います。フラグメント 5 はまだどのインデックスにも入っていません。")}</span>
<span class="c" style="margin: 0; border-color: #4b3f85; color: #ddd4fb">IVF_PQ · embedding</span>
<span class="c" style="margin: 0; border-color: #4b3f85; color: #ddd4fb">IVF_HNSW_SQ · vec_small</span>
<span class="c" style="margin: 0; border-color: #4b3f85; color: #ddd4fb">BTREE · id</span>
<span class="c" style="margin: 0; border-color: #4b3f85; color: #ddd4fb">ほか 3 個</span>
</div>
</section>

<div style="margin: -8px 0 -8px 20px; padding: 6px 0 6px 12px; border-left: 1px solid #ff5a36; color: #ff5a36; font: 11px 'JetBrains Mono', monospace">↓ フラグメント 2</div>

<section class="card" style="padding: 16px 18px">
<h2 {H2}>フラグメント 2{tip("フラグメントは行のまとまりです。カラムはデータファイルに分かれて入り、同じ行は各ファイルの同じ位置にあります。カラムを追加すると、既存のファイルはそのままで新しいデータファイルが足されます。")}</h2>
<div style="display: flex; flex-wrap: wrap; gap: 12px; margin-top: 12px; align-items: stretch">

<div class="lbl mono" style="flex: 0 0 64px; padding-top: 49px; line-height: 2.3; font-size: 11.5px">
<span style="display: block">行 15</span><span style="display: block">行 16</span><span style="display: block; color: #ff8f8f">行 17</span><span style="display: block">行 18</span><span style="display: block">行 19</span>
</div>

<div class="df">
<div class="mono" style="font-size: 12px; color: #cfe3fb; margin-bottom: 8px">データファイル · 46.6 MB · v2 で作成</div>
<div style="display: flex; gap: 6px">
{col("id", ["40015", "40016", "40017", "40018", "40019"])}
{col("category", ["music", "books", "garden", "music", "kitchen"])}
{col("embedding", ["[0.12, …]", "[0.80, …]", "[-0.4, …]", "[0.33, …]", "[0.07, …]"])}
</div>
</div>

<div class="df" style="flex: 1 1 130px">
<div class="mono" style="font-size: 12px; color: #cfe3fb; margin-bottom: 8px">データファイル · 1.2 MB · v8 で追加</div>
<div style="display: flex; gap: 6px">
{col("score", ["0.91", "0.34", "0.58", "0.77", "0.12"])}
</div>
</div>

<div style="flex: 1 1 150px; min-width: 0; padding: 10px; background: #1f1012; border: 1px solid #6b2a2f">
<div class="mono" style="font-size: 12px; color: #ffc9c9; margin-bottom: 8px">削除ファイル · .arrow{tip("削除してもデータファイルは変わりません。消した行の位置だけを削除ファイルに記録します。少数の削除は位置の配列、大量の削除はビットマップで持ちます。", right=True)}</div>
<div class="col" style="border-color: #8a3a40; color: #ffc9c9; flex: none"><b>位置 · 320 個</b><span style="display: block">17</span><span style="display: block">204</span><span style="display: block">205</span><span style="display: block; color: #c98a8a">…</span></div>
</div>

</div>
</section>
"""

PAGES = {
    "Main": page("Main", "概観", ".tile{box-shadow:-1px 0 0 #1c1f24,0 -1px 0 #1c1f24}\n" + TABLE_CSS,
                 [chip("v15 · 最新"), RO, chip("ファイル形式 2.1", True)], main_body, 900),
    "Storage": page("Storage", "ストレージマップ", STORAGE_CSS, [chip("v15 · 最新"), RO], storage_body, 900),
    "Fragments": page("Fragments", "フラグメント", FRAG_CSS, [chip("v15 · 最新"), chip("6 フラグメント · 124,000 行", True)], fragments_body, 900),
    "Anatomy": page("Anatomy", "ファイル解剖", ANATOMY_CSS,
                    [chip("フラグメント 0 · 7c1e09b2…a4e7.lance", True), chip("134,322,592 バイト"), chip("40,000 行 · 13 カラム")], anatomy_body, 1450),
    "Encoding": page("Encoding", "エンコーディングと圧縮", ENC_CSS,
                     [chip("フラグメント 0 · 7c1e09b2…a4e7.lance", True), chip("40,000 行 · 13 カラム")], encoding_body, 900),
}



def standalone(html):
    """Turns a canvas artboard into a plain HTML page any browser can open."""
    helmet = re.search(r"<helmet>\n(.*?)</helmet>\n", html, flags=re.S).group(1)
    html = html.replace('<script src="./support.js"></script>\n', helmet)
    html = re.sub(r"<x-dc>\n<helmet>.*?</helmet>\n", "", html, flags=re.S)
    html = re.sub(r"</x-dc>\n<script type=\"text/x-dc\".*?</script>\n", "", html, flags=re.S)
    return re.sub(r'href="([A-Za-z]+)\.dc\.html"', lambda m: f'href="{m.group(1).lower()}.html"', html)


for key, html in PAGES.items():
    (HERE / f"{key.lower()}.html").write_text(standalone(html), encoding="utf-8")
    if CANVAS_OUT:
        (pathlib.Path(CANVAS_OUT) / f"{key}.dc.html").write_text(html, encoding="utf-8")
    print(key)
