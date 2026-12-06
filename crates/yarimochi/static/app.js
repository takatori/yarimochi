// yarimochi viewer. Plain ES module, no build step (docs/design.md).
// Routes: #/<dataset>/<view>?v=<version>

const VIEWS = [
  ['テーブル形式', [
    ['overview', '概観'],
    ['storage', 'ストレージマップ'],
    ['versions', 'バージョン履歴'],
    ['fragments', 'フラグメント'],
  ]],
  ['ファイル形式', [[null, 'ファイル解剖'], [null, 'エンコーディングと圧縮']]],
  ['インデックス', [[null, 'インデックス一覧'], [null, 'クエリの流れ']]],
];
const TITLES = Object.fromEntries(VIEWS.flatMap(([, items]) => items.filter(([k]) => k)));

const KIND_LABEL = {
  data: 'データファイル', index: 'インデックス', manifest: 'マニフェスト', deletion: '削除ファイル',
  transaction: 'トランザクション', ref: 'タグ・ブランチ', branch: 'ブランチ', other: 'その他',
};
const KIND_COLOR = {
  data: 'var(--data)', index: 'var(--index)', manifest: 'var(--manifest)', deletion: 'var(--deletion)',
  transaction: 'var(--other)', ref: 'var(--other)', branch: 'var(--other)', other: 'var(--other)',
};
const KIND_DIR = {
  data: 'data/', index: '_indices/', manifest: '_versions/', deletion: '_deletions/',
  transaction: '_transactions/', ref: '_refs/', branch: 'tree/', other: '(その他)',
};

// Operation names from lance's transaction files.
const OP_LABEL = {
  Overwrite: '作成・上書き', Append: '追記', Delete: '削除', Update: '更新', Merge: 'カラム追加',
  CreateIndex: 'インデックス作成', Rewrite: 'コンパクション', Restore: '復元', Project: 'カラム削除',
  DataReplacement: 'データ置換', UpdateConfig: '設定変更', ReserveFragments: 'ID 予約', Clone: '複製',
};
const opLabel = (op) => (op ? OP_LABEL[op] ?? op : '記録なし');

// ---------------------------------------------------------------- helpers
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const int = (n) => (n == null ? '–' : Number(n).toLocaleString('en-US'));
function bytes(n) {
  if (n == null) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return i === 0 ? `${n} B` : `${v.toFixed(1)} ${u[i]}`;
}
// data/1011...e.lance -> data/1011…e.lance, so long file names fit a narrow column.
const shortPath = (p) => p.replace(/([0-9a-f-]{8})[0-9a-f-]{10,}([0-9a-f]{6}\.\w+)$/, '$1…$2');
const pct = (a, b) => (b ? `${((a * 100) / b).toFixed(1)}%` : '–');
const tip = (text, right = false) =>
  `<button type="button" class="q">?<span class="tt" role="tooltip"${right ? ' style="left:auto;right:0"' : ''}>${text}</span></button>`;
const when = (iso) => (iso ? new Date(iso).toLocaleString('ja-JP') : '–');
const whenShort = (iso) => (iso ? new Date(iso).toLocaleString('ja-JP', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '–');

async function api(path) {
  const res = await fetch(path);
  const body = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
  return body;
}

function raw(data) {
  return `<details class="raw"><summary class="lbl" style="cursor:pointer">元の値を見る</summary><pre>${esc(JSON.stringify(data, null, 2))}</pre></details>`;
}

// ---------------------------------------------------------------- routing
function route() {
  const [path, query] = location.hash.replace(/^#\/?/, '').split('?');
  const [ds, view] = path.split('/').map(decodeURIComponent);
  const params = new URLSearchParams(query || '');
  return { ds, view: view || 'overview', params };
}
function href(ds, view, params = {}) {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '')).toString();
  return `#/${encodeURIComponent(ds)}/${view}${q ? `?${q}` : ''}`;
}

let datasets = [];

async function init() {
  const [health, list] = await Promise.all([api('/healthz'), api('/api/datasets')]);
  datasets = list;
  document.getElementById('lance-version').textContent = `lance ${health.lance_version}`;
  const sel = document.getElementById('ds-select');
  sel.innerHTML = list.map((d) => `<option value="${esc(d.name)}">${esc(d.name)}</option>`).join('');
  sel.addEventListener('change', () => { location.hash = href(sel.value, route().view); });
  window.addEventListener('hashchange', render);
  if (!list.length) {
    document.getElementById('main').innerHTML = '<div class="err">Lance のデータセットが見つかりませんでした。</div>';
    return;
  }
  if (!route().ds) location.replace(href(list[0].name, 'overview'));
  else render();
}

function renderNav(ds, view) {
  document.getElementById('nav').innerHTML = VIEWS.map(([group, items]) => `
    <div><div class="lbl" style="padding:0 12px 4px">${group}</div>
    ${items.map(([key, label]) => key
      ? `<a class="nv" href="${href(ds, key)}"${key === view ? ' aria-current="page"' : ''}>${label}</a>`
      : `<span class="nv off" title="未実装">${label}</span>`).join('')}
    </div>`).join('');
  document.getElementById('ds-select').value = ds;
}

let renderSeq = 0;
async function render() {
  const { ds, view, params } = route();
  if (!ds) return;
  renderNav(ds, view);
  const main = document.getElementById('main');
  const seq = ++renderSeq;
  const fn = { overview, storage, versions, fragments }[view];
  if (!fn) { main.innerHTML = `<div class="err">不明なビュー: ${esc(view)}</div>`; return; }
  try {
    const html = await fn(ds, params);
    if (seq !== renderSeq) return; // a newer navigation won
    main.innerHTML = header(ds, TITLES[view], params) + html;
    afterRender[view]?.(ds, params);
  } catch (e) {
    if (seq !== renderSeq) return;
    main.innerHTML = header(ds, TITLES[view], params) + `<div class="err">${esc(e.message)}</div>`;
  }
}
const afterRender = {};

function header(ds, title, params) {
  const v = params.get('v');
  return `<header class="top">
    <div><div class="lbl" style="overflow-wrap:anywhere">${esc(ds)}</div><h1>${esc(title)}</h1></div>
    ${v ? `<a class="chip mono" href="${href(ds, route().view)}" title="最新に戻す">v${esc(v)} を表示中 ×</a>` : ''}
    <span class="chip ro">読み取り専用</span>
  </header>`;
}

// ---------------------------------------------------------------- 1. overview
async function overview(ds, params) {
  const [o, vs] = await Promise.all([
    api(`/api/datasets/${encodeURIComponent(ds)}?${new URLSearchParams(params.get('v') ? { version: params.get('v') } : {})}`),
    api(`/api/datasets/${encodeURIComponent(ds)}/versions`),
  ]);
  const total = o.storage.total_bytes;
  const recent = vs.versions.slice(-6).reverse();
  return `
  <section class="tiles" aria-label="主要な数値">
    ${tile('有効な行数', int(o.live_rows), `物理 ${int(o.physical_rows)} · 削除済み ${int(o.deleted_rows)}`)}
    ${tile('フラグメント', int(o.fragments), `データファイル ${int(o.data_files)} · 削除ファイル ${int(o.deletion_files)}`)}
    ${tile('バージョン', `v${o.version}`, `全 ${o.versions} 個 · タグ ${o.tags.length} · ブランチ ${o.branches}`)}
    ${tile('ディスク上の合計', bytes(total).replace(/ (\w+)$/, ' <small>$1</small>'), `${int(total)} バイト`)}
  </section>

  <section class="card">
    <div class="sec-head">
      <h2>容量の内訳${tip('テーブル 1 つはディレクトリ 1 つです。データ本体、バージョンごとのマニフェスト、インデックスが別々の場所に置かれます。古いバージョンのファイルも消すまでは残るので、ここに含まれます。')}</h2>
      <a href="${href(ds, 'storage')}" style="color:var(--accent);padding:10px 0">ストレージマップで見る →</a>
    </div>
    <div class="bar" role="img" aria-label="種別ごとの容量">
      ${o.storage.by_kind.map((k) => `<div title="${esc(KIND_DIR[k.kind])} ${bytes(k.bytes)}" style="flex:${k.bytes} 1 0;background:${KIND_COLOR[k.kind]}"></div>`).join('')}
    </div>
    <div class="tbl"><table>
      <tr><th>ディレクトリ</th><th>中身</th><th class="num">ファイル数</th><th class="num">サイズ</th><th class="num">割合</th></tr>
      ${o.storage.by_kind.map((k) => `<tr>
        <td class="mono"><span class="sw" style="background:${KIND_COLOR[k.kind]}"></span>${esc(KIND_DIR[k.kind])}</td>
        <td class="muted">${esc(KIND_LABEL[k.kind])}${k.kind === 'index' ? ` ${o.indices.length} 個` : ''}</td>
        <td class="num">${int(k.files)}</td><td class="num">${bytes(k.bytes)}</td><td class="num">${pct(k.bytes, total)}</td></tr>`).join('')}
    </table></div>
  </section>

  <div class="split">
  <section class="card main">
    <div class="sec-head">
      <h2>最近のバージョン${tip('更新のたびに新しいバージョンができます。既存のファイルは書き換えず、ファイルを足すことで変更を表します。')}</h2>
      <a href="${href(ds, 'versions')}" style="color:var(--accent);padding:10px 0">すべて見る →</a>
    </div>
    <div class="tbl"><table>
      <tr><th>バージョン</th><th>操作</th><th>日時</th><th class="num">増えたファイル</th></tr>
      ${recent.map((v) => `<tr class="click" onclick="location.hash='${href(ds, 'versions', { v: v.version })}'">
        <td class="mono">v${v.version}${v.tags.map((t) => ` <span class="pill acc">${esc(t)}</span>`).join('')}</td>
        <td>${esc(opLabel(v.operation))}</td><td class="muted mono nowrap">${whenShort(v.timestamp)}</td>
        <td class="num add">+${int(v.added)}</td></tr>`).join('')}
    </table></div>
  </section>
  <aside class="card">
    <div class="lbl">このバージョン</div>
    <dl style="margin-top:10px">
      <dt>ファイル形式</dt><dd class="mono">${esc(o.file_format)}</dd>
      <dt>書いたライブラリ</dt><dd class="mono">${esc(o.writer ?? '–')}</dd>
      <dt>作成日時</dt><dd class="mono">${when(o.timestamp)}</dd>
      <dt>カラム</dt><dd>${o.schema.filter((f) => f.parent == null).map((f) => `<span class="pill">${esc(f.name)}</span>`).join('')}</dd>
      <dt>インデックス</dt><dd>${o.indices.map((i) => `<span class="pill">${esc(i.name)}</span>`).join('') || '–'}</dd>
    </dl>
  </aside>
  </div>
  ${raw(o)}`;
}
function tile(label, value, sub) {
  return `<div class="tile"><div class="lbl">${label}</div><div class="v">${value}</div><div class="lbl" style="margin-top:6px">${sub}</div></div>`;
}

// ---------------------------------------------------------------- 2. storage map
let storageData = null;
async function storage(ds, params) {
  const s = await api(`/api/datasets/${encodeURIComponent(ds)}/storage`);
  storageData = s;
  const unref = s.files.filter((f) => !f.referenced && ['data', 'deletion', 'index'].includes(f.kind));
  return `
  <div class="legend">
    <span>面積 = ファイルサイズ${tip('行を追記するたびに新しいフラグメントができ、データファイルが 1 つ増えます。既存のファイルは書き換わりません。破線の枠は、最新バージョンから参照されていない古いファイルです。')}</span>
    ${['data', 'index', 'deletion', 'other'].map((k) => `<span><span class="sw" style="background:${KIND_COLOR[k]}"></span>${KIND_LABEL[k]}</span>`).join('')}
    <span class="muted">最新から参照されないファイル ${int(unref.length)} 個 · ${bytes(unref.reduce((a, f) => a + f.bytes, 0))}</span>
  </div>
  <div class="split">
    <section class="card main" style="padding:14px" aria-label="ファイルのツリーマップ"><div class="tm" id="tm"></div></section>
    <aside class="card" id="tm-detail"><div class="lbl">選択中</div><p class="muted">セルをクリックすると詳細が出ます。</p></aside>
  </div>
  ${raw(s)}`;
}
afterRender.storage = (ds, params) => {
  const box = document.getElementById('tm');
  const groups = groupFiles(storageData.files);
  const draw = () => {
    const W = box.clientWidth, H = box.clientHeight;
    const out = [];
    squarify(groups, { x: 0, y: 0, w: W, h: H }).forEach(({ item: g, rect }) => {
      const labelled = rect.h > 60 && rect.w > 90;
      if (labelled) out.push(`<div class="lbl" style="position:absolute;left:${rect.x + 4}px;top:${rect.y}px;width:${Math.max(rect.w - 8, 0)}px;white-space:nowrap;overflow:hidden;color:#c9ced6">${esc(g.label)} · ${bytes(g.value)}</div>`);
      const top = labelled ? 18 : 0;
      const inner = { x: rect.x, y: rect.y + top, w: rect.w, h: Math.max(rect.h - top, 0) };
      squarify(g.children, inner).forEach(({ item: f, rect: r }) => {
        const big = r.w > 70 && r.h > 34;
        out.push(`<div class="cell k-${f.kind}" data-path="${esc(f.path)}" style="left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px;${f.referenced ? '' : 'border:1px dashed #8b939e;opacity:.6'}" title="${esc(f.path)} ${bytes(f.bytes)}">
          ${big ? `<div style="font-weight:500">${esc(cellLabel(f))}</div><div>${bytes(f.bytes)}</div>` : ''}</div>`);
      });
    });
    box.innerHTML = out.join('');
  };
  draw();
  box.addEventListener('click', (e) => {
    const cell = e.target.closest('.cell');
    if (!cell) return;
    box.querySelectorAll('.sel').forEach((c) => c.classList.remove('sel'));
    cell.classList.add('sel');
    showFile(ds, storageData.files.find((f) => f.path === cell.dataset.path));
  });
  new ResizeObserver(() => draw()).observe(box);
};
function cellLabel(f) {
  if (f.kind === 'data' && f.fragment != null) return `フラグメント ${f.fragment}`;
  if (f.kind === 'index' && f.index) return `${f.index} · ${f.path.split('/').pop()}`;
  if (f.kind === 'deletion' && f.fragment != null) return `削除 · フラグメント ${f.fragment}`;
  return f.path.split('/').pop();
}
function groupFiles(files) {
  const order = ['data', 'index', 'deletion', 'manifest', 'transaction', 'ref', 'branch', 'other'];
  const byKind = new Map();
  for (const f of files) {
    if (!byKind.has(f.kind)) byKind.set(f.kind, []);
    byKind.get(f.kind).push({ ...f, value: Math.max(f.bytes, 1) });
  }
  const groups = [];
  const small = [];
  for (const k of order) {
    const children = byKind.get(k);
    if (!children) continue;
    const g = { label: KIND_DIR[k], kind: k, children, value: children.reduce((a, c) => a + c.value, 0) };
    if (['data', 'index', 'deletion'].includes(k)) groups.push(g); else small.push(...children);
  }
  if (small.length) groups.push({ label: 'その他(マニフェストなど)', kind: 'other', children: small, value: small.reduce((a, c) => a + c.value, 0) });
  for (const g of groups) g.children.sort((a, b) => b.value - a.value);
  return groups.sort((a, b) => b.value - a.value);
}
function showFile(ds, f) {
  if (!f) return;
  document.getElementById('tm-detail').innerHTML = `
    <div class="lbl">選択中</div>
    <h2 class="mono" style="margin:4px 0 12px;font-weight:500;overflow-wrap:anywhere">${esc(f.path)}</h2>
    <dl>
      <dt>種別</dt><dd>${esc(KIND_LABEL[f.kind])}</dd>
      <dt>サイズ</dt><dd class="mono">${bytes(f.bytes)}(${int(f.bytes)} バイト)</dd>
      ${f.fragment != null ? `<dt>フラグメント</dt><dd class="mono"><a href="${href(ds, 'fragments', { f: f.fragment })}">${f.fragment}</a></dd>` : ''}
      ${f.index ? `<dt>インデックス</dt><dd class="mono">${esc(f.index)}</dd>` : ''}
      <dt>最新バージョンからの参照</dt><dd>${f.referenced ? 'あり' : ['data', 'deletion', 'index'].includes(f.kind) ? '<span class="rm">なし(古いバージョンだけが使う)</span>' : '–'}</dd>
    </dl>`;
}

// Squarified treemap (Bruls, Huizing, van Wijk). items: [{value}], sorted desc.
function squarify(items, rect) {
  const out = [];
  const total = items.reduce((a, i) => a + i.value, 0);
  if (!total || rect.w <= 0 || rect.h <= 0) return out;
  const scale = (rect.w * rect.h) / total;
  let { x, y, w, h } = rect;
  let row = [];
  const worst = (r, side) => {
    const s = r.reduce((a, i) => a + i.value * scale, 0);
    const max = Math.max(...r.map((i) => i.value * scale));
    const min = Math.min(...r.map((i) => i.value * scale));
    return Math.max((side * side * max) / (s * s), (s * s) / (side * side * min));
  };
  const layoutRow = (r) => {
    const s = r.reduce((a, i) => a + i.value * scale, 0);
    if (w >= h) {
      const cw = s / h;
      let cy = y;
      for (const i of r) { const ch = (i.value * scale) / cw; out.push({ item: i, rect: { x, y: cy, w: cw, h: ch } }); cy += ch; }
      x += cw; w -= cw;
    } else {
      const ch = s / w;
      let cx = x;
      for (const i of r) { const cw = (i.value * scale) / ch; out.push({ item: i, rect: { x: cx, y, w: cw, h: ch } }); cx += cw; }
      y += ch; h -= ch;
    }
  };
  for (const item of items) {
    const side = Math.min(w, h);
    if (!row.length || worst([...row, item], side) <= worst(row, side)) row.push(item);
    else { layoutRow(row); row = [item]; }
  }
  if (row.length) layoutRow(row);
  return out;
}

// ---------------------------------------------------------------- 3. versions
async function versions(ds, params) {
  const vs = await api(`/api/datasets/${encodeURIComponent(ds)}/versions`);
  const list = vs.versions;
  const target = Number(params.get('v') || vs.latest);
  const base = Number(params.get('base') || (target > list[0].version ? target - 1 : target));
  const diff = target !== base
    ? await api(`/api/datasets/${encodeURIComponent(ds)}/versions/${target}/diff?base=${base}`)
    : null;
  const opt = (sel) => list.map((v) => `<option value="${v.version}"${v.version === sel ? ' selected' : ''}>v${v.version} ${esc(opLabel(v.operation))}</option>`).join('');
  return `
  <div class="split">
  <section class="card main">
    <h2>バージョンの一覧${tip('バージョンは更新のたびに 1 つ増えます。各行の「操作」は _transactions/ の記録から読んでいます。行をクリックすると、1 つ前のバージョンとの差分を右に出します。')}</h2>
    <div class="tbl"><table>
      <tr class="nowrap"><th>バージョン</th><th>操作</th><th>日時</th><th class="num">有効な行数</th><th class="num">フラグメント</th><th class="num">増えた</th><th class="num">外れた</th></tr>
      ${list.slice().reverse().map((v) => `<tr class="click${v.version === target ? ' sel' : ''}" onclick="location.hash='${href(ds, 'versions', { v: v.version })}'">
        <td class="mono nowrap">v${v.version}${v.tags.map((t) => ` <span class="pill acc">${esc(t)}</span>`).join('')}</td>
        <td class="nowrap" title="${esc(v.operation ?? '')}">${esc(opLabel(v.operation))}</td>
        <td class="muted mono nowrap">${whenShort(v.timestamp)}</td>
        <td class="num">${int(v.live_rows)}</td><td class="num">${int(v.fragments)}</td>
        <td class="num add">${v.added ? `+${int(v.added)}` : ''}</td><td class="num rm">${v.removed ? `−${int(v.removed)}` : ''}</td></tr>`).join('')}
    </table></div>
  </section>
  <aside class="card">
    <h2>ファイルの差分${tip('2 つのバージョンが参照するファイルの集合を比べています。「増えた」は新しいバージョンで参照されるようになったファイル、「外れた」は参照されなくなったファイルです。外れたファイルもディスクには残っています。')}</h2>
    <div class="row" style="margin:12px 0">
      <select id="base-sel" style="flex:1 1 120px">${opt(base)}</select>
      <span class="lbl">→</span>
      <select id="target-sel" style="flex:1 1 120px">${opt(target)}</select>
    </div>
    ${diff ? diffBody(ds, diff) : '<p class="muted">同じバージョンです。</p>'}
  </aside>
  </div>
  ${raw(vs)}`;
}
afterRender.versions = (ds) => {
  const b = document.getElementById('base-sel'), t = document.getElementById('target-sel');
  const go = () => { location.hash = href(ds, 'versions', { v: t.value, base: b.value }); };
  b.addEventListener('change', go); t.addEventListener('change', go);
};
function diffBody(ds, d) {
  const item = (f, cls, sign) => `<tr title="${esc(f.path)}"><td class="${cls} mono">${sign}</td>
    <td><div class="mono ellipsis">${esc(shortPath(f.path))}</div><div class="lbl">${esc(KIND_LABEL[f.kind])}</div></td>
    <td class="num nowrap">${bytes(f.bytes)}</td></tr>`;
  return `
    <p class="mono" style="margin:0 0 8px"><span class="add">+${d.added.length}</span> · <span class="rm">−${d.removed.length}</span> · 変わらず ${int(d.unchanged)}</p>
    <div class="tbl"><table>
      ${d.added.map((f) => item(f, 'add', '+')).join('')}
      ${d.removed.map((f) => item(f, 'rm', '−')).join('')}
    </table></div>
    <p class="lbl" style="margin-top:10px">マニフェストとトランザクションのファイルは、バージョンごとに必ず 1 つずつ増えるので数えていません。</p>`;
}

// ---------------------------------------------------------------- 4. fragments
async function fragments(ds, params) {
  const v = params.get('v');
  const r = await api(`/api/datasets/${encodeURIComponent(ds)}/fragments${v ? `?version=${v}` : ''}`);
  const sel = params.has('f') ? Number(params.get('f')) : r.fragments[0]?.id;
  const maxRows = Math.max(...r.fragments.map((f) => f.physical_rows || 0), 1);
  const cur = r.fragments.find((f) => f.id === sel);
  return `
  <section class="card">
    <h2>v${r.version} のフラグメント${tip('フラグメントは行の水平分割です。追記すると新しいフラグメントが増え、カラムを追加すると既存のフラグメントにデータファイルが足されます。削除は削除ファイルに記録され、データファイルは変わりません。横幅は物理行数に比例します。')}</h2>
    <p class="lbl" style="margin:6px 0 0">${int(r.fragments.length)} フラグメント · 物理 ${int(r.physical_rows)} 行 · 削除 ${int(r.deleted_rows)} 行</p>
    <div class="frag-grid">
      ${r.fragments.map((f) => `<div class="frag-row${f.id === sel ? ' sel' : ''}">
        <a class="id" href="${href(ds, 'fragments', { v, f: f.id })}">#${f.id}</a>
        <div style="flex:0 0 max(${(70 * (f.physical_rows || 0)) / maxRows}%, ${28 * f.files.length}px);display:flex;gap:2px;min-width:0">
          ${f.files.map((df) => `<a class="df" href="${href(ds, 'fragments', { v, f: f.id })}" style="flex:${df.columns.length} 1 0;min-width:24px" title="${esc(df.path)}: ${esc(df.columns.join(', '))}">${esc(df.columns.length > 2 ? `${df.columns.length} カラム` : df.columns.join(', '))}</a>`).join('')}
        </div>
        ${f.deletion ? `<span class="del" title="${esc(f.deletion.path)}">削除 ${int(f.deleted_rows)}</span>` : ''}
        <span class="lbl" style="align-self:center;margin-left:6px">${int(f.live_rows)} 行</span>
      </div>`).join('')}
    </div>
  </section>
  ${cur ? fragmentDetail(ds, cur, r) : ''}
  ${raw(r)}`;
}
function fragmentDetail(ds, f, r) {
  return `
  <section class="card">
    <h2>フラグメント #${f.id}${tip('このフラグメントを構成するファイルです。データファイルごとに、どのカラムを持っているかが違います。カラム追加の操作は、新しいカラムだけを持つデータファイルを足します。')}</h2>
    <div class="tiles" style="margin-top:12px">
      ${tile('物理行数', int(f.physical_rows), 'データファイルに書かれた行')}
      ${tile('削除行数', int(f.deleted_rows), f.deletion ? esc(f.deletion.file_type) : '削除ファイルなし')}
      ${tile('有効な行数', int(f.live_rows), `削除率 ${pct(f.deleted_rows, f.physical_rows)}`)}
    </div>
    <div class="tbl" style="margin-top:12px"><table>
      <tr><th>データファイル</th><th>カラム</th><th>形式</th><th class="num">サイズ</th></tr>
      ${f.files.map((df) => `<tr><td class="mono" style="overflow-wrap:anywhere">${esc(df.path)}</td>
        <td>${df.columns.map((c) => `<span class="pill">${esc(c)}</span>`).join('')}</td>
        <td class="mono">${esc(df.file_format)}</td><td class="num">${bytes(df.bytes)}</td></tr>`).join('')}
      ${f.deletion ? `<tr><td class="mono rm" style="overflow-wrap:anywhere">${esc(f.deletion.path)}</td><td class="muted">削除された行の位置(${esc(f.deletion.file_type)})</td><td class="mono">–</td><td class="num">${bytes(f.deletion.bytes)}</td></tr>` : ''}
    </table></div>
  </section>`;
}

init().catch((e) => {
  document.getElementById('main').innerHTML = `<div class="err">${esc(e.message)}</div>`;
});
