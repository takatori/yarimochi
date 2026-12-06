// yarimochi viewer. Plain ES module, no build step (docs/design.md).
//
// Every screen sits on the same three controls:
//   place  #/<dataset>[/frag/<id> | /file/<path> | /col[/<name>]]   (the breadcrumb)
//   time   ?v=<version>                                              (the version strip)
//   lens   ?lens=diff|size on the table itself                       (structure / changes / capacity)
// The entry is the table map: fragments (rows) by columns. Clicking a box goes down.

const LENSES = [['', '構造'], ['diff', '変更'], ['size', '容量'], [null, '診断'], [null, 'クエリ']];
// The side menu, grouped as the Lance spec groups things. Menu and breadcrumb use
// Lance's own terms; explanatory labels stay Japanese.
// [kind, lens, label, title]; kind null = not built yet (shown greyed out).
const MENU = [
  ['Overview', [['', '', 'Map', '地図(フラグメント × カラム)'], ['', 'size', 'Storage', '容量']]],
  ['Table Format', [['frag', '', 'Fragments', 'フラグメント'], [null, '', 'Versions', 'バージョンとコミット'],
    [null, '', 'Deletion Files', '削除ファイル、更新と upsert'], [null, '', 'Row IDs', '行 ID と行アドレス']]],
  ['File Format', [['file', '', 'Data Files', 'データファイル'], ['col', '', 'Columns', 'カラム']]],
  ['Indices', [[null, '', 'Indices', 'インデックスの一覧'], [null, '', 'Index Structure', '種別ごとの構造図']]],
  ['Operations', [[null, '', 'Query', '検索の流れ'], [null, '', 'Optimize', 'optimize の仕組み'], [null, '', 'I/O', 'I/O の計測']]],
];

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

// Operation names from lance's transaction files: [label, short label for the version strip].
const OP = {
  Overwrite: ['作成・上書き', '作成'], Append: ['追記', '追記'], Delete: ['削除', '削除'], Update: ['更新', '更新'],
  Merge: ['カラム追加', '列追加'], CreateIndex: ['インデックス作成', '索引'], Rewrite: ['コンパクション', '整理'],
  Restore: ['復元', '復元'], Project: ['カラム削除', '列削除'], DataReplacement: ['データ置換', '置換'],
  UpdateConfig: ['設定変更', '設定'], ReserveFragments: ['ID 予約', '予約'], Clone: ['複製', '複製'],
};
const opLabel = (op, short = false) => (op ? OP[op]?.[short ? 1 : 0] ?? op : short ? '–' : '記録なし');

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

async function api(path) {
  const res = await fetch(path);
  const body = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
  return body;
}

function raw(data) {
  return `<details class="raw"><summary class="lbl" style="cursor:pointer">元の値を見る</summary><pre>${esc(JSON.stringify(data, null, 2))}</pre></details>`;
}

// ---------------------------------------------------------------- place, time, lens
function route() {
  const [path, query] = location.hash.replace(/^#\/?/, '').split('?');
  const [ds, kind = '', ...rest] = path.split('/').map(decodeURIComponent);
  return { ds, kind, id: rest.join('/'), params: new URLSearchParams(query || '') };
}
// A link to a place. `v` is kept from the current URL unless given.
function to(kind = '', id = '', params = {}) {
  const r = route();
  const q = new URLSearchParams(Object.entries({ v: r.params.get('v'), ...params }).filter(([, x]) => x != null && x !== '')).toString();
  return `#/${encodeURIComponent(r.ds)}${kind ? `/${kind}` : ''}${id !== '' && id != null ? `/${encodeURIComponent(id)}` : ''}${q ? `?${q}` : ''}`;
}
const dsApi = (ds, path = '', query = {}) => {
  const q = new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== '')).toString();
  return api(`/api/datasets/${encodeURIComponent(ds)}${path}${q ? `?${q}` : ''}`);
};
// The version list is needed by the strip and by the map; one request per render.
const versionCache = new Map();
function versionList(ds) {
  if (!versionCache.has(ds)) versionCache.set(ds, dsApi(ds, '/versions'));
  return versionCache.get(ds);
}

async function init() {
  const [health, list] = await Promise.all([api('/healthz'), api('/api/datasets')]);
  document.getElementById('lance-version').textContent = `lance ${health.lance_version}`;
  const sel = document.getElementById('ds-select');
  sel.innerHTML = list.map((d) => `<option value="${esc(d.name)}">${esc(d.name)}</option>`).join('');
  sel.addEventListener('change', () => { location.hash = `#/${encodeURIComponent(sel.value)}`; });
  window.addEventListener('hashchange', render);
  if (!list.length) {
    document.getElementById('main').innerHTML = '<div class="err">Lance のデータセットが見つかりませんでした。</div>';
    return;
  }
  if (!route().ds) location.replace(`#/${encodeURIComponent(list[0].name)}`);
  else render();
}

// A view returns { html, trail, after }: trail is the breadcrumb after the
// dataset and the version, [[label, href], ...]; after runs once the HTML is in place.
let renderSeq = 0;
async function render() {
  const { ds, kind, id, params } = route();
  if (!ds) return;
  document.getElementById('ds-select').value = ds;
  const main = document.getElementById('main');
  const seq = ++renderSeq;
  versionCache.clear();
  const lens = kind === '' ? params.get('lens') || '' : '';
  const view = { '': lens === 'size' ? capacity : tableMap, frag: fragmentView, file: fileView, col: id ? columnView : columnList }[kind];
  let vs = null, out;
  try {
    vs = await versionList(ds);
    if (!view) throw new Error(`不明な場所: ${kind}`);
    out = await view(ds, params, id);
  } catch (e) {
    out = { html: `<div class="err">${esc(e.message)}</div>` };
  }
  if (seq !== renderSeq) return; // a newer navigation won
  chrome(ds, vs, params, lens, out.trail || []);
  main.innerHTML = out.html;
  out.after?.();
}

function chrome(ds, vs, params, lens, trail) {
  const at = route().kind;
  document.getElementById('nav').innerHTML = MENU.map(([group, items]) => `
    <div><div class="lbl" style="padding:0 12px 4px">${group}</div>
    ${items.map(([kind, ln, label, title]) => (kind == null
      ? `<span class="nv off" title="${title}(未実装)">${label}</span>`
      : `<a class="nv" title="${title}" href="${to(kind, '', { lens: ln })}"${kind === at && (kind !== '' || (ln === 'size') === (lens === 'size')) ? ' aria-current="page"' : ''}>${label}</a>`)).join('')}
    </div>`).join('');
  const cur = Number(params.get('v') || vs?.latest);
  const base = lens === 'diff' ? diffBase(vs, cur, params) : null;
  const crumbs = [[ds, to('', '', { v: null })], ...(vs ? [[`v${cur}`, to()]] : []), ...trail];
  document.getElementById('crumbs').innerHTML = crumbs.map(([label, href], i) =>
    `<a href="${href}"${i === crumbs.length - 1 ? ' aria-current="page"' : ''}>${esc(label)}</a>`).join('<span>/</span>');
  document.getElementById('lens').innerHTML = LENSES.map(([key, label]) => (key == null
    ? `<span class="tab off" title="未実装">${label}</span>`
    : `<a class="tab${key === lens ? ' on' : ''}" href="${to('', '', { lens: key })}">${label}</a>`)).join('');
  // Time: one cell per version. Clicking keeps the place and the lens.
  const here = route();
  const keep = Object.fromEntries([...params].filter(([k]) => !['v', 'base'].includes(k)));
  const tl = document.getElementById('timeline');
  tl.innerHTML = (vs?.versions || []).map((x) => `<a class="tv${x.version === cur ? ' on' : ''}${x.version === base ? ' base' : ''}" href="${to(here.kind, here.id, { ...keep, v: x.version === vs.latest ? null : x.version })}"
      title="v${x.version} · ${esc(opLabel(x.operation))} · ${when(x.timestamp)} · ${int(x.live_rows)} 行 · ${int(x.fragments)} フラグメント">
      <b>v${x.version}</b><span>${esc(opLabel(x.operation, true))}</span>${x.tags.map((t) => `<i>${esc(t)}</i>`).join('')}</a>`).join('');
  const on = tl.querySelector('.on');
  if (on) tl.scrollLeft = on.offsetLeft - tl.clientWidth / 2;
}
// The version a diff compares against: ?base=, or the version just before.
function diffBase(vs, cur, params) {
  const list = vs.versions.map((x) => x.version);
  const asked = Number(params.get('base'));
  if (asked && list.includes(asked) && asked !== cur) return asked;
  return list[list.indexOf(cur) - 1] ?? null;
}
function tile(label, value, sub) {
  return `<div class="tile"><div class="lbl">${label}</div><div class="v">${value}</div><div class="lbl" style="margin-top:6px">${sub}</div></div>`;
}

// ---------------------------------------------------------------- the table map
// Rows are fragments, columns are the schema. A data file is the frame around the
// columns it holds; an index is the bar on the left edge of the cells it covers.
const MAP_ROWS = 40;
const STRUCT = { 'mini-block': 'mini', 'full-zip': 'full-zip', constant: 'const', blob: 'blob' };
const C_DEL = '#ff8f8f', C_ACC = '#ff5a36', C_MAN = '#8b94a1';

async function tableMap(ds, params) {
  const v = params.get('v');
  const diffing = params.get('lens') === 'diff';
  const [o, M, vs, S] = await Promise.all([
    dsApi(ds, '', { version: v }), dsApi(ds, '/map', { version: v }), versionList(ds),
    diffing ? null : dsApi(ds, '/columns', { version: v }),
  ]);
  let diff = null, base = null;
  if (diffing) {
    base = diffBase(vs, M.version, params);
    diff = base == null ? { added: null, removed: [], unchanged: 0 } : await dsApi(ds, `/versions/${M.version}/diff`, { base });
  }
  const entry = vs.versions.find((x) => x.version === M.version);
  const facts = `<span class="lbl">${int(o.live_rows)} 行 · フラグメント ${int(o.fragments)} · データファイル ${int(o.data_files)} · 削除ファイル ${int(o.deletion_files)} · インデックス ${o.indices.length} · 形式 ${esc(o.file_format)}</span>`;
  const keys = `<div class="keys">
      <span><span class="sw" style="background:var(--data)"></span>データファイルとカラム</span>
      <span><span class="sw" style="background:var(--index)"></span>インデックスが覆う範囲</span>
      <span><span class="sw" style="background:var(--deletion)"></span>削除された行</span>
      <span><span class="sw" style="border:1px solid var(--accent)"></span>${diffing ? 'このバージョンで増えたもの' : 'インデックスなし'}</span></div>`;
  const head = diffing
    ? `<div class="row" style="justify-content:space-between">
        <div class="row" style="gap:10px"><h2>v${M.version} で変わったもの${tip('選んだバージョンで新しく参照されるようになったファイルだけを朱色で残し、変わらないものを薄くしています。Lance は既存のファイルを書き換えず、ファイルを足すことで更新を表します。外れたファイル(参照されなくなったファイル)は地図に出ないので、下の一覧に出します。比較元は時間の帯で白い枠が付いたバージョンです。')}</h2>
          <span class="lbl">${esc(opLabel(entry?.operation))} · ${when(entry?.timestamp)}</span></div>
        <label class="row" style="gap:8px"><span class="lbl">比較元</span><select id="base-sel" style="width:auto;min-height:32px;padding:4px 8px">
          ${vs.versions.filter((x) => x.version !== M.version).reverse().map((x) => `<option value="${x.version}"${x.version === base ? ' selected' : ''}>v${x.version} ${esc(opLabel(x.operation))}</option>`).join('')}</select></label>
      </div>`
    : `<div class="row" style="justify-content:space-between">
        <h2>テーブルの地図${tip('テーブルを「フラグメント(行の帯)× カラム」の格子として描いています。上の箱がマニフェストで、スキーマ(列の見出し)とインデックスの一覧を持ちます。青い枠がデータファイルで、囲んでいるカラムを持っています。セルの文字は、そのファイルの中でのカラムの構造(mini = mini-block、const = constant)とサイズです。紫の帯はインデックスが覆っているセルで、朱色の枠は覆われていないセルです。行の見出し、列の見出し、枠、セルをクリックすると、それぞれの中身へ降ります。')}</h2>${facts}</div>`;
  const added = diff ? (diff.added ? new Set(diff.added.map((f) => f.path)) : 'all') : null;
  const html = `
  ${head}
  <div class="mapwrap">${mapFigure(o, M, S, added)}</div>
  ${keys}
  ${diff ? diffList(diff, base) : ''}
  ${raw({ overview: o, map: M, ...(diff ? { diff } : {}) })}`;
  return {
    html,
    trail: diffing ? [[base == null ? '変更' : `変更 v${base} → v${M.version}`, to('', '', { lens: 'diff', base: params.get('base') })]] : [],
    after: () => document.getElementById('base-sel')?.addEventListener('change', (e) => { location.hash = to('', '', { lens: 'diff', base: e.target.value }); }),
  };
}

// `added`: null (structure lens), 'all', or the set of paths new in this version.
function mapFigure(o, M, S, added) {
  const cols = M.columns, HX = 150;
  const Wm = Math.max(1100, HX + cols.length * 64), cw = (Wm - HX) / cols.length;
  const isNew = (path) => added === 'all' || (added && added.has(path));
  const dim = (on) => (added && !on ? ' opacity="0.3"' : '');
  const link = (href, title, body) => `<a href="${href}">${title ? `<title>${esc(title)}</title>` : ''}${body}</a>`;
  const types = Object.fromEntries(o.schema.filter((f) => f.parent == null).map((f) => [f.name, f.data_type]));
  const indexOf = (c) => o.indices.filter((ix) => ix.columns.some((n) => n.split('.')[0] === c));
  const newIndex = (ix) => added === 'all' || (added && ix.uuids.some((u) => [...added].some((p) => p.includes(u))));
  const out = [];

  // Manifest: the schema (column headers) and the index list.
  out.push(sRect(0, 0, Wm, 74, C_MAN, { fill: 0.07 }));
  out.push(sText(9, 17, 'マニフェスト', { bold: true }));
  out.push(sText(9, 32, `v${M.version} · 形式 ${o.file_format}`, { size: 10, color: MUTE, mono: true }));
  out.push(link(to('col'), 'カラムの一覧へ', `<rect x="4" y="38" width="${HX - 12}" height="16" fill="transparent"/>${sText(9, 50, `スキーマ ${cols.length} カラム →`, { size: 10, color: MUTE, mono: true })}`));
  if (o.indices.length) out.push(sText(9, 66, `インデックス ${o.indices.length}`, { size: 10, color: '#c9b9ff', mono: true }));
  cols.forEach((c, i) => {
    const x = HX + i * cw;
    const name = c.length * 6 > cw - 2 ? `${c.slice(0, Math.floor((cw - 10) / 6))}…` : c;
    out.push(`<g${dim(false)}>${link(to('col', c), `${c} · ${types[c] ?? ''}`, `${sRect(x + 1, 36, cw - 2, 20, LINE, { fill: 0.3 })}${sText(x + cw / 2, 50, name, { size: 10, anchor: 'middle', mono: true })}`)}</g>`);
    const ixs = indexOf(c);
    if (ixs.length) {
      const fresh = ixs.some(newIndex);
      const label = ixs[0].index_type + (ixs.length > 1 ? ` +${ixs.length - 1}` : '');
      out.push(`<g${dim(fresh)}><title>${esc(ixs.map((ix) => `${ix.name} · ${ix.index_type} · ${int(ix.rows_indexed)} 行 · フラグメント ${ix.fragments.map((f) => `#${f}`).join(' ') || 'なし'}${ix.unindexed_fragments.length ? ` · 未インデックス ${ix.unindexed_fragments.map((f) => `#${f}`).join(' ')}` : ''}`).join('\n'))}</title>
        ${sRect(x + 1, 58, cw - 2, 14, fresh && added ? C_ACC : COL.dict, { fill: 0.16 })}${sText(x + cw / 2, 69, tw(label, 9) > cw - 4 ? `${label.slice(0, Math.floor((cw - 10) / 5.6))}…` : label, { size: 9, color: '#c9b9ff', anchor: 'middle', mono: true })}</g>`);
    }
  });

  // Fragments.
  let y = 86;
  const H = 58;
  const shown = M.fragments.slice(0, MAP_ROWS);
  const maxRows = Math.max(...M.fragments.map((f) => f.physical_rows || 0), 1);
  for (const f of shown) {
    const noIndex = o.indices.some((ix) => ix.unindexed_fragments.includes(f.id));
    const newDel = f.deletion && isNew(f.deletion.path);
    const rowNew = f.files.every((df) => isNew(df.path));
    const bw = ((HX - 21) * (f.physical_rows || 0)) / maxRows;
    const dw = f.deleted_rows ? Math.max((bw * f.deleted_rows) / (f.physical_rows || 1), 2) : 0;
    out.push(`<g${dim(rowNew || newDel)}>${link(to('frag', f.id), `フラグメント #${f.id} · 物理 ${int(f.physical_rows)} 行 · 削除 ${int(f.deleted_rows)} 行`, `
      <rect x="0" y="${y}" width="${HX - 6}" height="${H}" fill="transparent"/>
      ${sText(9, y + 18, `#${f.id}`, { bold: true, mono: true })}${sText(HX - 12, y + 18, `${int(f.live_rows)} 行`, { size: 10, color: MUTE, anchor: 'end', mono: true })}
      <rect x="9" y="${y + 24}" width="${Math.max(bw, 2)}" height="4" fill="${COL.data}"/>
      ${dw ? `<rect x="${9 + Math.max(bw, 2) - dw}" y="${y + 24}" width="${dw}" height="4" fill="${C_DEL}"/>` : ''}
      ${f.deletion ? sText(9, y + 41, `${newDel ? '+ ' : ''}削除 ${int(f.deleted_rows)} 行 .${f.deletion.file_type}`, { size: 9.5, color: newDel ? C_ACC : C_DEL, mono: true }) : ''}
      ${noIndex && !added ? sText(9, y + (f.deletion ? 53 : 41), 'インデックスなし', { size: 9.5, color: C_ACC }) : ''}`)}</g>`);
    for (const df of f.files) {
      const fresh = isNew(df.path);
      const at = df.cells.map((c) => cols.indexOf(c.column)).filter((i) => i >= 0).sort((a, b) => a - b);
      const g = [];
      // One frame per run of neighbouring columns.
      let run = [];
      const frame = () => {
        if (!run.length) return;
        const x0 = HX + run[0] * cw, x1 = HX + (run[run.length - 1] + 1) * cw;
        g.push(link(to('file', df.path), `${df.path} · ${int(df.bytes)} B · ${df.cells.length} カラム`,
          `<rect x="${x0 + 1}" y="${y}" width="${x1 - x0 - 2}" height="${H}" fill="${COL.data}" fill-opacity="0.05" stroke="${fresh && added ? C_ACC : COL.data}" stroke-width="${fresh && added ? 1.5 : 1}"/>${sText(x0 + 6, y + 12, bytes(df.bytes), { size: 9, color: MUTE, mono: true })}`));
        run = [];
      };
      for (const i of at) { if (run.length && i !== run[run.length - 1] + 1) frame(); run.push(i); }
      frame();
      for (const c of df.cells) {
        const i = cols.indexOf(c.column);
        if (i < 0) continue;
        const x = HX + i * cw;
        const empty = c.structures.length === 1 && c.structures[0] === 'constant';
        const label = (c.structures.map((s) => STRUCT[s] ?? s).join('/') || '?') + (c.pages > 1 ? ` ×${c.pages}` : '');
        const bars = indexOf(c.column).map((ix, k) => (ix.fragments.includes(f.id)
          ? `<rect x="${x + 5 + k * 4}" y="${y + 18}" width="3" height="${H - 24}" fill="${COL.dict}"/>`
          : ix.unindexed_fragments.includes(f.id) && !added ? `<rect x="${x + 5.5 + k * 4}" y="${y + 18.5}" width="2" height="${H - 25}" fill="none" stroke="${C_ACC}"/>` : '')).join('');
        g.push(link(to('col', c.column, { frag: f.id }), `${c.column} · #${f.id} · ${c.structures.join(', ')}${c.compression.length ? ` · ${c.compression.join(', ')}` : ''} · ${c.pages} ページ · ${int(c.bytes)} B`,
          `${sRect(x + 5, y + 18, cw - 10, H - 24, empty ? LINE : COL.data, { fill: empty ? 0 : 0.2 })}${bars}
           ${sText(x + cw / 2 + 2, y + 32, label, { size: 9.5, color: empty ? MUTE : INK, anchor: 'middle', mono: true })}${sText(x + cw / 2 + 2, y + 45, bytes(c.bytes), { size: 9, color: MUTE, anchor: 'middle', mono: true })}`));
      }
      out.push(`<g${dim(fresh)}>${g.join('')}</g>`);
    }
    y += H + 6;
  }
  if (M.fragments.length > shown.length) {
    out.push(sText(9, y + 12, `… 他 ${int(M.fragments.length - shown.length)} フラグメント`, { size: 10.5, color: MUTE, mono: true }));
    y += 22;
  }
  // Totals per column over the whole version.
  if (S) {
    const by = Object.fromEntries(S.columns.map((c) => [c.column, c]));
    out.push(sText(9, y + 12, 'ディスク上', { size: 10, color: MUTE, mono: true }), sText(9, y + 26, '圧縮率', { size: 10, color: MUTE, mono: true }));
    cols.forEach((c, i) => {
      const s = by[c];
      if (!s) return;
      out.push(sText(HX + i * cw + cw / 2, y + 12, bytes(s.disk_bytes), { size: 9.5, anchor: 'middle', mono: true }));
      out.push(sText(HX + i * cw + cw / 2, y + 26, s.ratio == null ? '∞' : `${s.ratio.toFixed(2)}×`, { size: 9.5, color: MUTE, anchor: 'middle', mono: true }));
    });
    y += 30;
  }
  return `<div style="min-width:${Wm > 1100 ? Wm : 0}px">${svg(y + 4, out.join(''), Wm)}</div>`;
}

function diffList(d, base) {
  if (!d.added) return '<p class="lbl" style="margin-top:12px">最初のバージョンです。すべてのファイルがこのバージョンで増えました。</p>';
  const item = (f, cls, sign) => `<tr title="${esc(f.path)}"><td class="${cls} mono" style="width:24px">${sign}</td>
    <td class="mono">${f.kind === 'data' && sign === '+' ? `<a href="${to('file', f.path)}">${esc(shortPath(f.path))}</a>` : esc(shortPath(f.path))}</td>
    <td class="muted">${esc(KIND_LABEL[f.kind])}</td><td class="num nowrap">${bytes(f.bytes)}</td></tr>`;
  return `<section class="card" style="margin-top:14px">
    <div class="row" style="justify-content:space-between"><h2>ファイルの差分 v${base} → v${d.target}</h2>
      <span class="mono"><span class="add">+${d.added.length}</span> · <span class="rm">−${d.removed.length}</span> · 変わらず ${int(d.unchanged)}</span></div>
    ${d.added.length + d.removed.length ? `<div class="tbl"><table>${d.added.map((f) => item(f, 'add', '+')).join('')}${d.removed.map((f) => item(f, 'rm', '−')).join('')}</table></div>` : '<p class="muted">データ、削除、インデックスのファイルは変わっていません。</p>'}
    <p class="lbl" style="margin-top:10px">マニフェストとトランザクションのファイルは、バージョンごとに必ず 1 つずつ増えるので数えていません。外れたファイルもディスクには残っています。</p>
  </section>`;
}

// ---------------------------------------------------------------- capacity: every file in the directory, by size
let storageData = null;
async function capacity(ds) {
  const s = await dsApi(ds, '/storage');
  storageData = s;
  const unref = s.files.filter((f) => !f.referenced && ['data', 'deletion', 'index'].includes(f.kind));
  const html = `
  <div class="legend">
    <span>面積 = ファイルサイズ${tip('ディレクトリにある全ファイルです。バージョンを切り替えても変わりません。行を追記するたびに新しいフラグメントができ、データファイルが 1 つ増えます。既存のファイルは書き換わりません。破線の枠は、最新バージョンから参照されていない古いファイルです。')}</span>
    ${['data', 'index', 'deletion', 'other'].map((k) => `<span><span class="sw" style="background:${KIND_COLOR[k]}"></span>${KIND_LABEL[k]}</span>`).join('')}
    <span class="muted">最新から参照されないファイル ${int(unref.length)} 個 · ${bytes(unref.reduce((a, f) => a + f.bytes, 0))}</span>
  </div>
  <div class="split">
    <section class="card main" style="padding:14px" aria-label="ファイルのツリーマップ"><div class="tm" id="tm"></div></section>
    <aside class="card" id="tm-detail"><div class="lbl">選択中</div><p class="muted">セルをクリックすると詳細が出ます。</p></aside>
  </div>
  ${raw(s)}`;
  return { html, trail: [['Storage', to('', '', { lens: 'size' })]], after: () => drawTreemap(ds) };
}
function drawTreemap(ds) {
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
}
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
      ${f.fragment != null ? `<dt>フラグメント</dt><dd class="mono"><a href="${to('frag', f.fragment)}">#${f.fragment}</a></dd>` : ''}
      ${f.index ? `<dt>インデックス</dt><dd class="mono">${esc(f.index)}</dd>` : ''}
      ${f.kind === 'data' && f.referenced ? `<dd><a href="${to('file', f.path)}" style="display:flex;justify-content:space-between;padding:12px 14px;background:var(--accent);color:var(--bg);font-weight:600;text-decoration:none">ファイルを開く <span aria-hidden="true">→</span></a></dd>` : ''}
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

// ---------------------------------------------------------------- fragment
async function fragmentView(ds, params, id) {
  const v = params.get('v');
  const [r, o] = await Promise.all([dsApi(ds, '/fragments', { version: v }), dsApi(ds, '', { version: v })]);
  const f = id === '' ? r.fragments[0] : r.fragments.find((x) => String(x.id) === String(id));
  if (!f) throw new Error(id === '' ? `v${r.version} にはフラグメントがありません。` : `v${r.version} にフラグメント #${id} はありません。`);
  const covering = o.indices.filter((ix) => ix.fragments.includes(f.id));
  const missing = o.indices.filter((ix) => ix.unindexed_fragments.includes(f.id));
  const html = `
  <label class="row" style="gap:10px">
    <span class="lbl">フラグメント</span>
    <select id="pick" style="flex:0 1 420px">
      ${r.fragments.map((x) => `<option value="${x.id}"${x.id === f.id ? ' selected' : ''}>#${x.id} · ${int(x.live_rows)} 行 · ファイル ${x.files.length}${x.deleted_rows ? ` · 削除 ${int(x.deleted_rows)}` : ''}</option>`).join('')}
    </select></label>
  <section class="card">
    <h2>フラグメント #${f.id}${tip('フラグメントは行の水平分割です。追記すると新しいフラグメントが増え、カラムを追加すると既存のフラグメントにデータファイルが足されます。削除は削除ファイルに記録され、データファイルは変わりません。')}</h2>
    <div class="tiles" style="margin-top:12px">
      ${tile('物理行数', int(f.physical_rows), 'データファイルに書かれた行')}
      ${tile('削除行数', int(f.deleted_rows), f.deletion ? esc(f.deletion.file_type) : '削除ファイルなし')}
      ${tile('有効な行数', int(f.live_rows), `削除率 ${pct(f.deleted_rows, f.physical_rows)}`)}
    </div>
    <div class="tbl" style="margin-top:12px"><table>
      <tr><th>ファイル</th><th>カラム</th><th>形式</th><th class="num">サイズ</th></tr>
      ${f.files.map((df) => `<tr><td class="mono" style="overflow-wrap:anywhere"><a href="${to('file', df.path)}">${esc(df.path)}</a></td>
        <td>${df.columns.map((c) => `<a class="pill" href="${to('col', c, { frag: f.id })}">${esc(c)}</a>`).join('')}</td>
        <td class="mono">${esc(df.file_format)}</td><td class="num">${bytes(df.bytes)}</td></tr>`).join('')}
      ${f.deletion ? `<tr><td class="mono rm" style="overflow-wrap:anywhere">${esc(f.deletion.path)}</td><td class="muted">削除された行の位置 · ${int(f.deleted_rows)} 行</td><td class="mono">${esc(f.deletion.file_type)}</td><td class="num">${bytes(f.deletion.bytes)}</td></tr>` : ''}
    </table></div>
    ${o.indices.length ? `<dl style="margin-top:14px">
      <dt>このフラグメントを覆うインデックス</dt><dd>${covering.map((ix) => `<span class="pill" title="${esc(ix.index_type)} · ${esc(ix.columns.join(', '))}">${esc(ix.name)}</span>`).join('') || '–'}</dd>
      ${missing.length ? `<dt>覆っていないインデックス</dt><dd>${missing.map((ix) => `<span class="pill acc" title="${esc(ix.index_type)} · ${esc(ix.columns.join(', '))}">${esc(ix.name)}</span>`).join('')}</dd>` : ''}
    </dl>` : ''}
  </section>
  ${raw(f)}`;
  return { html, trail: [['Fragments', to('frag')], [`#${f.id}`, to('frag', f.id)]], after: () => bindPick('frag') };
}

// ---------------------------------------------------------------- data file: how a reader walks it
const SECTION = {
  global_buffers: ['', 'グローバルバッファ', '#7fd6ae'],
  column_metadata: ['03', 'カラムメタデータ', '#7fd3e6'],
  cmo_table: ['02', '位置表 CMO', '#eec77a'],
  gbo_table: ['02', '位置表 GBO', '#eec77a'],
  footer: ['01', 'フッタ', 'var(--accent)'],
  padding: ['', '詰め物', '#2a2f36'],
};
// The select at the top of the fragment and data file screens.
function bindPick(kind) {
  document.getElementById('pick')?.addEventListener('change', (e) => { location.hash = to(kind, e.target.value); });
}
async function fileView(ds, params, id) {
  const fr = await dsApi(ds, '/fragments', { version: params.get('v') });
  // Largest first; with no path in the URL the largest file is shown.
  const files = fr.fragments.flatMap((f) => f.files.map((df) => ({ ...df, fragment: f.id }))).sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
  const path = id || files[0]?.path;
  if (!path) throw new Error(`v${fr.version} にはデータファイルがありません。`);
  const L = await dsApi(ds, '/files/layout', { path, version: params.get('v') });
  const colHref = (i) => to('col', L.columns[i]?.column, { frag: L.fragment });
  const tail = L.sections.filter((s) => s.kind !== 'data');
  const tailStart = tail[0]?.position ?? L.file_size;
  const pageBufs = L.columns.flatMap((c) => c.pages.flatMap((p) => p.buffers.map((b, k) => ({ ...b, col: c.index, page: p.index, k }))))
    .concat(L.columns.flatMap((c) => c.buffers.map((b, k) => ({ ...b, col: c.index, page: null, k }))))
    .filter((b) => b.size > 0).sort((a, b) => a.position - b.position);
  const dataSize = L.sections.find((s) => s.kind === 'data')?.size || 1;
  const pct2 = (n, d) => `${((n * 100) / d).toFixed(3)}%`;
  const F = L.footer;
  const html = `
  <label class="row" style="gap:10px">
    <span class="lbl">データファイル</span>
    <select id="pick" style="flex:0 1 760px">
      ${files.map((f) => `<option value="${esc(f.path)}"${f.path === path ? ' selected' : ''}>#${f.fragment} · ${esc(f.columns.length > 3 ? `${f.columns.length} カラム` : f.columns.join(', '))} · ${bytes(f.bytes)} · ${esc(shortPath(f.path))}</option>`).join('')}
    </select></label>
  <section aria-label="バイトの地図">
    <div class="row" style="justify-content:space-between">
      <h2>バイトの地図${tip('Lance ファイルは先頭にデータページ、末尾にメタデータを置きます。読み手は末尾のフッタ(01)から読み始め、位置表(02)、カラムメタデータ(03)の順にたどって、必要なデータページだけを読みます。上の帯はデータページで、幅はバイト数に比例し、濃淡の切り替わりがカラムの境目です。下の帯は末尾の部分を拡大したものです。カラムをクリックすると、そのカラムの保存のしかたを開きます。')}</h2>
      <span class="lbl">${int(L.file_size)} B · ${int(L.num_rows)} 行 · 形式 ${esc(L.file_format)}</span>
    </div>
    <div class="lbl" style="margin:12px 0 4px">データページ · @0 から ${int(dataSize)} B · ${L.columns.length} カラム</div>
    <div class="amap" role="img" aria-label="データページの並び">
      ${pageBufs.map((b) => `<a class="seg${b.col % 2 ? ' alt' : ''}" href="${colHref(b.col)}" style="left:${pct2(b.position, dataSize)};width:max(${pct2(b.size, dataSize)},1px)" title="${esc(L.columns[b.col].field)}${b.page != null ? ` · ページ ${b.page}` : ''} · バッファ ${b.k} · @${int(b.position)} · ${int(b.size)} B"></a>`).join('')}
    </div>
    <div class="lbl" style="margin:14px 0 4px">末尾 · @${int(tailStart)} から ${int(L.file_size - tailStart)} B</div>
    <div class="row" style="gap:0;align-items:stretch">
      ${tail.map((s) => `<div class="tailseg" style="flex:${Math.max(s.size, 1)} 1 0;border-top-color:${SECTION[s.kind][2]}" title="@${int(s.position)} · ${int(s.size)} B">
        ${SECTION[s.kind][0] ? `<span class="no" style="background:${SECTION[s.kind][2]}">${SECTION[s.kind][0]}</span>` : ''}<b>${SECTION[s.kind][1]}</b>
        <div class="mono muted">${int(s.size)} B</div></div>`).join('')}
    </div>
    <div class="lbl row" style="justify-content:space-between;margin-top:6px"><span>← 先頭</span><span>末尾 · ここから読む →</span></div>
  </section>

  <section class="sec">
    ${secHead('01', 'var(--accent)', 'フッタ', `@ ${int(F.offset)} · 40 B`, '読み手が最初に読む場所です。ファイル末尾の固定長 40 バイトで、ほかの領域の位置と、カラム数、形式の版、マジックバイト LANC を持ちます。')}
    <div class="sb cells">
      <div class="c"><span class="tag">A</span>u64 · ${int(F.column_meta_start)} → 03</div>
      <div class="c"><span class="tag">B</span>u64 · ${int(F.cmo_table_offset)} → CMO</div>
      <div class="c"><span class="tag">C</span>u64 · ${int(F.gbo_table_offset)} → GBO</div>
      <div class="c">u32 · バッファ数 ${F.num_global_buffers}</div>
      <div class="c">u32 · カラム数 ${F.num_columns}</div>
      <div class="c">u16 × 2 · v${F.major_version}.${F.minor_version}</div>
      <div class="c" style="color:var(--accent)">${esc(F.magic)}</div>
    </div>
  </section>

  <section class="sec">
    ${secHead('02', '#eec77a', '位置表', `CMO @ ${int(F.cmo_table_offset)} · GBO @ ${int(F.gbo_table_offset)}`, 'カラムごとのメタデータ(CMO)とグローバルバッファ(GBO)がどこにあるかを並べた表です。1 行 16 バイト(位置とサイズ)。欲しいカラムの行だけを引けば、そのカラムのメタデータ(03)へ直接飛べます。行をクリックすると、そのカラムの保存のしかたを開きます。')}
    <div class="sb split">
      <div class="main"><div class="lbl"><span class="tag">B</span>CMO · ${L.column_metadata.length} 行 × 16 B → 03 カラムメタデータ</div>
        <div class="tbl"><table><tr><th>カラム</th><th>型</th><th class="num">位置</th><th class="num">サイズ</th><th class="num">ページ</th><th class="num">データ</th><th></th></tr>
        ${L.column_metadata.map((r, i) => `<tr class="click" onclick="location.hash='${colHref(i)}'"><td class="mono">${i} ${esc(L.columns[i]?.field)}</td><td class="mono muted" style="font-size:12px">${esc(L.columns[i]?.data_type)}</td><td class="num">${int(r.position)}</td><td class="num">${int(r.size)}</td><td class="num">${int(L.columns[i]?.pages.length)}</td><td class="num">${bytes(L.columns[i]?.data_bytes)}</td><td class="num" style="color:var(--accent)">→</td></tr>`).join('')}
        </table></div></div>
      <aside style="padding:0"><div class="lbl"><span class="tag">C</span>GBO · ${L.global_buffers.length} 行 × 16 B</div>
        <div class="tbl"><table><tr><th>バッファ</th><th class="num">位置</th><th class="num">サイズ</th></tr>
        ${L.global_buffers.map((r, i) => `<tr><td class="mono">${i}${i === 0 ? ' スキーマ' : ''}</td><td class="num">${int(r.position)}</td><td class="num">${int(r.size)}</td></tr>`).join('')}
        </table></div></aside>
    </div>
  </section>
  ${raw(L)}`;
  return { html, trail: [['Fragments', to('frag')], [`#${L.fragment}`, to('frag', L.fragment)], [shortPath(path), to('file', path)]], after: () => bindPick('file') };
}
function secHead(n, color, name, where, text) {
  return `<div class="sh"><span class="no" style="background:${color}">${n}</span><h2 style="font-size:14px">${name}</h2><span class="lbl">${where}</span><span style="margin-left:auto">${tip(text, true)}</span></div>`;
}
function encTree(n) {
  const params = Object.entries(n.params).filter(([k]) => !['layers', 'num_buffers', 'has_large_chunk', 'repetition_index_depth', 'num_rep_values', 'num_def_values'].includes(k));
  return `<div class="enc">
    <div><span class="lbl">${esc(n.role ?? '')}</span> <b class="mono">${esc(n.name)}</b>
      ${params.map(([k, v]) => `<span class="lbl" style="margin-left:8px">${esc(k)}=<span style="color:#dfe3e8">${esc(v)}</span></span>`).join('')}</div>
    ${n.children.map(encTree).join('')}
  </div>`;
}


// ---------------------------------------------------------------- how one page is stored
// Buffer roles come from the server (files.rs, PageBuffer::role): [name, hover text, colour].
const COL = { data: '#4d9fff', dict: '#a88bff', toc: '#eec77a', aux: '#7fd6ae', meta: '#7fd3e6', none: '#56646f' };
const ROLE = {
  miniblock_meta: ['目次', 'ブロックの目次。各ミニブロックのサイズと値の数。読み手はここを見て、必要なブロックだけを読む', COL.toc],
  miniblock_data: ['ブロック本体', '値と rep・def を、ミニブロックごとにまとめたもの', COL.data],
  dictionary: ['辞書', 'ユニークな値の一覧。ブロックの中の値は、この辞書の番号', COL.dict],
  rep_index: ['行の索引', 'リストの行がどのブロックのどこから始まるか。途中の行から読むときに使う', COL.aux],
  values: ['値', '行ごとに、rep・def と値を隣り合わせて並べたもの', COL.data],
  rep: ['rep', 'リストの境界', COL.aux],
  def: ['def', 'null と空の位置', COL.aux],
  unknown: ['不明', '役割を判定できませんでした', COL.none],
};
const SUB = { values: '値', offsets: '区切り位置', run_lengths: '連続回数', 0: '' };

function scheme(n) {
  const b = n.children.find((c) => c.name === 'BufferCompression');
  const name = (b?.params.scheme || '').replace('CompressionAlgorithm', '');
  return { Lz4: 'LZ4', Zstd: 'zstd', Gzip: 'gzip' }[name] ?? (name || '汎用圧縮');
}
// One encoding node in plain words: [short label, hover text].
function stepWords(n) {
  const p = n.params;
  switch (n.name) {
    case 'InlineBitpacking': return ['ビット詰め', `元 ${p.uncompressed_bits_per_value} bit の値を、ブロックごとに必要な最小のビット幅に詰める。幅はブロックの中に書く`];
    case 'OutOfLineBitpacking': return ['ビット詰め', `元 ${p.uncompressed_bits_per_value} bit の値を、必要な最小のビット幅に詰める。幅はブロックの外に書く`];
    case 'Flat': return ['無圧縮', `1 値 ${p.bits_per_value} bit で、圧縮せずに並べる`];
    case 'Variable': return ['可変長', '値をつなげて 1 本に並べ、区切り位置を別に持つ'];
    case 'General': return [scheme(n), 'バッファ全体をまとめて圧縮する。読むときは全体を展開する'];
    case 'Fsst': return ['FSST', 'よく出る部分文字列を 1 バイトの記号に置き換える。記号表はメタデータに入る'];
    case 'Rle': return ['連長圧縮', '同じ値の連続を「値」と「連続回数」の 2 列に分ける'];
    case 'FixedSizeList': return ['固定長リスト', `1 値 = ${p.items_per_value} 要素。要素を続けて並べる`];
    case 'ByteStreamSplit': return ['バイト分割', '浮動小数のバイトを位置ごとに並べ替え、汎用圧縮を効きやすくする'];
    default: return [n.name, Object.entries(p).map(([k, v]) => `${k}=${v}`).join(' ')];
  }
}
// "...をビット詰めして保存" etc., for the summary sentence in the "?" tooltip.
function phrase(n) {
  if (!n) return '保存';
  switch (n.name) {
    case 'InlineBitpacking': case 'OutOfLineBitpacking': return 'ビット詰めして保存';
    case 'Fsst': return 'FSST で圧縮して保存';
    case 'Rle': return '連長圧縮して保存';
    case 'General': return `${scheme(n)} で圧縮して保存`;
    case 'Flat': return '圧縮せずに保存';
    case 'Variable': return '圧縮せずに可変長で保存';
    case 'FixedSizeList': return phrase(n.children[0]);
    default: return `${n.name} で保存`;
  }
}
const SCHEMATIC = '破線の区画は、実際の幅が分からないので模式的に描いています。';
function pageSentence(p) {
  const t = p.tree;
  if (!t) return 'エンコーディングを解析できませんでした。下の原文を見てください。';
  const lane = (role) => t.children.find((c) => c.role === role);
  const items = Number(t.params.num_items || 0);
  const rows = `${int(p.rows)} 行${items && items !== p.rows ? `(要素 ${int(items)} 個)` : ''}`;
  const repdef = lane('rep_compression') || lane('def_compression');
  switch (t.name) {
    case 'ConstantLayout':
      return t.params.inline_value
        ? `${rows}がすべて同じ値です。値はカラムメタデータの中に入っていて、データページは 0 バイトです(constant)。`
        : `${rows}がすべて null です。値を持つ必要がないので、データページは 0 バイトです(constant)。`;
    case 'FullZipLayout':
      return `${rows}を、1 値ずつ丸ごと並べて保存しています(full-zip)。1 値が大きいのでブロックには分けず、1 行を読むときはその値だけを読みます。値は${phrase(lane('value_compression'))}しています。図は行 0 だけを開いて描いています。`;
    case 'MiniBlockLayout': {
      const v = lane('value_compression'), d = lane('dictionary');
      const values = d
        ? `値は ${int(t.params.num_dictionary_items)} 種類の値の辞書の番号として${phrase(v)}し、辞書本体は ${phrase(d)}しています。`
        : `値は${phrase(v)}しています。`;
      return `${rows}を、小さなブロックに分けて保存しています(mini-block)。${values}${repdef ? 'リストの境界(rep)と null・空(def)の情報も、同じブロックの中に入っています。' : ''}上の細い帯はバッファの実際のサイズ比です。図はブロック 0 だけを開いて描いています。${SCHEMATIC}`;
    }
    default: return `${t.name} で保存しています。`;
  }
}
// The encoding of a page without the counts that differ from page to page.
function encodingKey(tree) {
  return JSON.stringify(tree, (k, v) => (['num_items', 'num_visible_items', 'num_rep_values', 'num_def_values', 'has_large_chunk', 'num_dictionary_items', 'symbol_table'].includes(k) ? undefined : v));
}

// ---------------------------------------------------------------- page diagram (SVG)
// One picture of boxes inside boxes: buffer > block (or row) > rep / def / value >
// encoding. Only block 0 (row 0) is drawn open; the others stay closed next to it.
// There are no zoom lines, and the one connector (value -> dictionary) is a
// right-angled polyline. Every number comes from the file. Widths inside a block
// are unknown, so those boxes are dashed.
const W = 1000, PAD = 6, GAP = 4;
const INK = '#dfe3e8', MUTE = '#a3abb6', LINE = '#3a4049';
// Rough text width: full-width characters take `size`, the rest about 0.62 of it.
const tw = (s, size) => [...String(s ?? '')].reduce((a, ch) => a + (ch.charCodeAt(0) > 0xff ? size : size * 0.62), 0);
const sRect = (x, y, w, h, color, { fill = 0.1, dash = false } = {}) =>
  `<rect x="${x}" y="${y}" width="${Math.max(w, 0)}" height="${Math.max(h, 0)}" fill="${color}" fill-opacity="${fill}" stroke="${color}"${dash ? ' stroke-dasharray="4 3"' : ''}/>`;
const sText = (x, y, str, { size = 12, color = INK, anchor = 'start', bold = false, mono = false } = {}) =>
  `<text x="${x}" y="${y}" font-size="${size}" fill="${color}" text-anchor="${anchor}"${bold ? ' font-weight="600"' : ''} class="${mono ? 'svm' : 'svs'}">${esc(str)}</text>`;
const sGroup = (title, body) => `<g>${title ? `<title>${esc(title)}</title>` : ''}${body}</g>`;
// A connector made of horizontal and vertical segments only, ending in an arrowhead.
const sElbow = (pts, color) =>
  `<polyline points="${pts.map((q) => q.join(',')).join(' ')}" fill="none" stroke="${color}" stroke-width="1.2" marker-end="url(#ah)"/>`;
const svg = (h, body, w = W) => `<svg class="pdia" viewBox="0 0 ${w} ${h}" role="img"><defs><marker id="ah" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 L8 4 L0 8 z" fill="#a88bff"/></marker></defs>${body}</svg>`;

// Splits `width` in proportion to `sizes`.
function split(sizes, x, width, gap = GAP) {
  const total = sizes.reduce((a, b) => a + b, 0) || 1;
  const free = width - gap * (sizes.length - 1);
  return sizes.map((v) => { const r = { x, w: (free * v) / total }; x += r.w + gap; return r; });
}
const laneOf = (t, role) => t.children.find((c) => c.role === role);

// An encoding node as a box: { label, sub, tip, kids, cells }. A box inside a box
// means "stored inside". A plain (Flat) child becomes the bit width of its parent.
function encBox(n, role) {
  const kids = n.children.filter((c) => c.name !== 'BufferCompression');
  const [label, detail] = stepWords(n);
  const p = n.params;
  const flat = kids.length === 1 && kids[0].name === 'Flat' ? Number(kids[0].params.bits_per_value) : null;
  const box = { label, sub: '', tip: `${detail}(${n.name})`, kids: [] };
  const inner = () => kids.map((k) => encBox(k, kids.length === 1 && k.role === 'values' ? null : SUB[k.role] ?? k.role));
  switch (n.name) {
    case 'Flat':
      return { ...box, label: role || label, sub: `${p.bits_per_value} bit` };
    case 'InlineBitpacking': case 'OutOfLineBitpacking':
      if (flat != null) box.sub = `${p.uncompressed_bits_per_value} → ${flat} bit`;
      else { box.sub = `元 ${p.uncompressed_bits_per_value} bit`; box.kids = inner(); }
      break;
    case 'FixedSizeList': {
      const k = Number(p.items_per_value);
      box.sub = flat != null ? `${int(k)} × ${flat} bit` : `${int(k)} 要素`;
      box.cells = { count: k, open: flat != null || !kids[0] ? null : encBox(kids[0]) };
      break;
    }
    case 'Fsst': {
      const table = Number((p.symbol_table || '').match(/\d+/)?.[0]);
      if (table) box.sub = `記号表 ${int(table)} B`;
      box.kids = inner();
      break;
    }
    case 'Variable':
      box.kids = inner();
      if (!kids.some((k) => k.role === 'values')) box.kids.push({ label: 'バイト', sub: '', tip: '値のバイト列をつなげたもの', kids: [] });
      break;
    case 'General':
      if (flat != null) box.sub = `${flat} bit`; else box.kids = inner();
      break;
    default: box.kids = inner();
  }
  return role ? { label: role, sub: '', tip: '', kids: [box] } : box;
}
const headH = (b) => 22 + (b.sub ? 13 : 0);
function boxH(b) {
  if (b.cells) return headH(b) + (b.cells.open ? boxH(b.cells.open) + 20 + PAD : 20) + PAD;
  return b.kids.length ? headH(b) + Math.max(...b.kids.map(boxH)) + PAD : headH(b) + 3;
}
function boxW(b) {
  const own = Math.max(tw(b.label, 12), tw(b.sub, 10.5)) + 18;
  if (b.cells) return Math.max(own, 200);
  return Math.max(own, b.kids.reduce((a, k) => a + boxW(k) + GAP, -GAP) + 2 * PAD);
}
function drawBox(b, x, y, w, h) {
  const o = [sRect(x, y, w, h, LINE, { fill: 0.25 }), sText(x + 8, y + 16, b.label, { bold: true })];
  if (b.sub) o.push(sText(x + 8, y + 30, b.sub, { size: 10.5, color: MUTE, mono: true }));
  const top = y + headH(b), ih = h - headH(b) - PAD;
  if (b.cells) {
    const c = b.cells.open;
    o.push(cellsRow(x + PAD, top, w - 2 * PAD, ih, { count: b.cells.count, color: COL.data, name: '要素',
      open: c ? { w: boxW(c) + 2 * PAD, draw: (X, Y, Wd, Hd) => drawBox(c, X, Y, Wd, Hd) } : null }));
  } else if (b.kids.length) {
    const cols = split(b.kids.map(boxW), x + PAD, w - 2 * PAD);
    b.kids.forEach((k, i) => o.push(drawBox(k, cols[i].x, top, cols[i].w, ih)));
  }
  return sGroup(b.tip, o.join(''));
}

// A run of numbered cells of the same kind: [0][1][2] … [last]. With `open`, cell 0
// is drawn wide and its contents are drawn inside; the others stay closed.
// `exact: false` means the count is approximate, so no last cell is drawn.
function cellsRow(x, y, w, h, { count, exact = true, color, name = '', open = null, max = 24, tip = '' }) {
  if (count <= 0 || w <= 0) return '';
  const MIN = 24, DOTS = 22;
  const rest = count - (open ? 1 : 0);
  const lastW = Math.max(MIN, tw(int(count - 1), 10) + 10);
  const avail = w - (open ? open.w : 0);
  let n = rest, tail = 0, showLast = false;
  if (rest * MIN > avail || rest > max) {
    showLast = exact;
    tail = DOTS + (showLast ? lastW : 0);
    n = Math.max(0, Math.min(max, Math.floor((avail - tail) / MIN)));
  }
  const cw = n ? Math.min((avail - tail) / n, 56) : 0;
  const ow = open ? w - n * cw - tail : 0;
  const o = [];
  const cell = (cx, wd, i) => {
    o.push(sRect(cx + 1, y, wd - 2, h, color, { fill: 0.1 }));
    if (wd >= tw(int(i), 10) + 4) o.push(sText(cx + wd / 2, y + 14, int(i), { size: 10, color: MUTE, anchor: 'middle', mono: true }));
  };
  let cx = x;
  if (open) {
    o.push(sRect(cx + 1, y, ow - 2, h, color, { fill: 0.16 }));
    o.push(sText(cx + 9, y + 15, `${name} 0`, { size: 11, bold: true }));
    o.push(open.draw(cx + 1 + PAD, y + 22, ow - 2 - 2 * PAD, h - 22 - PAD));
    cx += ow;
  }
  for (let i = 0; i < n; i++, cx += cw) cell(cx, cw, i + (open ? 1 : 0));
  if (tail) {
    o.push(sText(cx + DOTS / 2, y + Math.min(h / 2 + 4, 14), '…', { anchor: 'middle', color: MUTE }));
    if (showLast) cell(cx + DOTS, lastW, count - 1);
  }
  return sGroup(tip, o.join(''));
}

// The parts of one block or one row, side by side: [{ label, color, tip, sub, box }].
// Their real widths are unknown, so they are dashed. The last part takes the spare width.
const partW = (q) => Math.max(tw(q.label, 12) + 18, tw(q.sub, 10.5) + 18, q.box ? boxW(q.box) + 2 * PAD : 0);
const partsW = (parts) => parts.reduce((a, q) => a + partW(q) + GAP, -GAP);
const partsH = (parts) => 22 + Math.max(...parts.map((q) => (q.box ? boxH(q.box) : q.sub ? 14 : 0))) + PAD;
function drawParts(parts, x, y, w, h) {
  const spare = w - partsW(parts);
  const o = [];
  parts.forEach((q, i) => {
    const wd = partW(q) + (i === parts.length - 1 ? spare : 0);
    const body = [sRect(x, y, wd, h, q.color, { fill: 0.1, dash: true }), sText(x + 8, y + 16, q.label, { bold: true, color: q.ink })];
    if (q.box) body.push(drawBox(q.box, x + PAD, y + 22, wd - 2 * PAD, h - 22 - PAD));
    else if (q.sub) body.push(sText(x + 8, y + 31, q.sub, { size: 10.5, color: MUTE, mono: true }));
    o.push(sGroup(q.tip, body.join('')));
    q.x = x; q.w = wd;
    x += wd + GAP;
  });
  return o.join('');
}

// b"\x07\0\0\0" (Rust Debug of bytes) -> [7, 0, 0, 0]
function debugBytes(lit) {
  const out = [];
  const body = lit.slice(2, -1);
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\') { out.push(body.charCodeAt(i)); continue; }
    const c = body[++i];
    if (c === 'x') { out.push(parseInt(body.substr(i + 1, 2), 16)); i += 2; } else out.push({ 0: 0, n: 10, r: 13, t: 9 }[c] ?? c.charCodeAt(0));
  }
  return out;
}
// What a constant page stores instead of data: one value in the column metadata.
function constantValue(p, dataType) {
  const lit = (p.raw.match(/inline_value: Some\((b"[^"]*")\)/) || [])[1];
  if (!lit) return null;
  const arr = debugBytes(lit);
  // Little-endian integer, only for integer columns of 1-8 bytes.
  const unsigned = arr.reduceRight((a, x) => a * 256n + BigInt(x), 0n);
  const signed = /^Int/.test(dataType || '') ? BigInt.asIntN(arr.length * 8, unsigned) : unsigned;
  const asInt = /^U?Int/.test(dataType || '') && arr.length >= 1 && arr.length <= 8 ? signed.toString() : null;
  return { hex: arr.map((x) => x.toString(16).padStart(2, '0')).join(' '), asInt, size: arr.length };
}

// The whole figure of one page. `brief` draws the buffers without their insides.
function pageFigure(p, dataType, brief) {
  const t = p.tree, P = t.params;
  const o = [];
  const mini = t.name === 'MiniBlockLayout', full = t.name === 'FullZipLayout', constant = t.name === 'ConstantLayout';
  const rep = laneOf(t, 'rep_compression'), def = laneOf(t, 'def_compression');
  const val = laneOf(t, 'value_compression'), dict = laneOf(t, 'dictionary');
  const sizeOf = (role) => p.buffers.find((b) => b.role === role)?.size;

  // Numbers per buffer, all from the file.
  const entry = P.has_large_chunk === 'true' ? 4 : 2;
  const blocks = mini && sizeOf('miniblock_meta') ? Math.floor(sizeOf('miniblock_meta') / entry) : 0;
  const items = Number(P.num_items || p.rows);
  const unit = items !== p.rows ? '要素' : '値';
  const repEntry = (Number(P.repetition_index_depth || 0) + 1) * 8;
  const repPerBlock = mini && blocks && sizeOf('rep_index') === repEntry * blocks;
  const rowBytes = full ? Number((P.details || '').match(/BitsPerValue\((\d+)\)/)?.[1] || 0) / 8 : 0;
  const note = {
    miniblock_meta: blocks ? `${entry} B × 約 ${int(blocks)}` : '',
    miniblock_data: blocks ? `約 ${int(blocks)} 個 × 約 ${int(Math.round(items / blocks))} ${unit}` : '',
    dictionary: Number(P.num_dictionary_items) ? `${int(P.num_dictionary_items)} 種類` : '',
    rep_index: repPerBlock ? `${repEntry} B × 約 ${int(blocks)}` : '',
    values: full ? (rowBytes ? `${int(p.rows)} 行 × ${int(rowBytes)} B` : `${int(p.rows)} 行`) : '',
  };

  // What goes inside the open block or row.
  const parts = [];
  const TINT = { [COL.aux]: '#a9e5c8', [COL.data]: '#9cc6ff' };
  const lanePart = (n, label, tip, color) => parts.push({ label, tip, color, ink: TINT[color], box: encBox(n) });
  if (mini) parts.push({ label: 'ヘッダ', tip: 'ブロックの先頭。中の区画のサイズが入る', color: '#8b939e', ink: MUTE });
  if (rep) lanePart(rep, 'rep', 'リストの境界。どこで新しいリストが始まるか', COL.aux);
  else if (full && Number(P.bits_rep)) parts.push({ label: 'rep', sub: `${P.bits_rep} bit`, tip: 'リストの境界', color: COL.aux, ink: '#a9e5c8' });
  if (def) lanePart(def, 'def', 'null や空のリストがどこにあるか', COL.aux);
  else if (full && Number(P.bits_def)) parts.push({ label: 'def', sub: `${P.bits_def} bit`, tip: 'null と空の位置', color: COL.aux, ink: '#a9e5c8' });
  if (val) lanePart(val, '値', dict ? '各要素の値。辞書の番号' : '各行の値', COL.data);
  const dictBox = dict ? encBox(dict) : null;
  const solo = full && parts.length === 1 ? parts[0].box : null;
  const openW = solo ? boxW(solo) : parts.length ? partsW(parts) : 0;
  const openH = solo ? boxH(solo) : parts.length ? partsH(parts) : 0;

  // Buffer boxes. The one that holds the blocks (or rows) takes the spare width.
  const bufs = p.buffers.map((b) => ({ ...b, name: (ROLE[b.role] || ROLE.unknown)[0], color: (ROLE[b.role] || ROLE.unknown)[2] }));
  const wide = bufs.findIndex((b) => b.role === (mini ? 'miniblock_data' : 'values'));
  const fixed = (b) => Math.max(140, tw(b.name, 12) + tw(`${int(b.size)} B`, 10.5) + 28, tw(note[b.role], 10.5) + 18,
    b.role === 'dictionary' && dictBox ? boxW(dictBox) + 2 * PAD : 0);
  const pageW = constant ? (bufs.length ? Math.min(bufs.length * 150, 520) : 300) : W;
  const spare = pageW - bufs.reduce((a, b, k) => a + (k === wide ? 0 : fixed(b)) + GAP, -GAP);
  let x = 0;
  bufs.forEach((b, k) => { b.x = x; b.w = k === wide ? spare : wide < 0 ? (pageW - GAP * (bufs.length - 1)) / bufs.length : fixed(b); x += b.w + GAP; });

  // True proportions, as a thin strip above the boxes.
  const total = p.buffers.reduce((a, b) => a + b.size, 0);
  let y = 0;
  if (bufs.length > 1 && total > 0 && !constant) {
    let sx = 0;
    o.push(sGroup('バッファの実際のサイズ比', bufs.map((b) => {
      const sw = (W * b.size) / total;
      const r = `<rect x="${sx}" y="0" width="${Math.max(sw - 1, 1)}" height="5" fill="${b.color}"/>`;
      sx += sw;
      return r;
    }).join('')));
    y = 11;
  }

  const HEAD = 42;
  const innerH = brief || constant ? 0 : Math.max(openH ? openH + 22 + PAD : 0, dictBox ? boxH(dictBox) : 0, 20);
  const boxHt = constant ? 78 : HEAD + (innerH ? innerH + PAD : 0);
  const yIn = y + HEAD;
  let dashed = false;
  bufs.forEach((b, k) => {
    const body = [sRect(b.x, y, b.w, boxHt, b.color, { fill: 0.07 }),
      sText(b.x + 9, y + 18, b.name, { bold: true }),
      sText(b.x + 9 + tw(b.name, 12) + 8, y + 18, `${int(b.size)} B`, { size: 10.5, color: MUTE, mono: true })];
    if (note[b.role]) body.push(sText(b.x + 9, y + 33, note[b.role], { size: 10.5, color: MUTE, mono: true }));
    o.push(sGroup(`buffer ${k} · ${(ROLE[b.role] || ROLE.unknown)[1]} · @${int(b.position)}`, body.join('')));
    if (brief || constant) return;
    const ix = b.x + PAD, iw = b.w - 2 * PAD;
    if (b.role === 'miniblock_meta' && blocks) {
      o.push(cellsRow(ix, yIn, iw, 20, { count: blocks, exact: false, color: b.color, tip: `目次の 1 項目(${entry} B)が、同じ番号のブロック 1 個のサイズと値の数を持つ` }));
    } else if (b.role === 'rep_index' && repPerBlock) {
      o.push(cellsRow(ix, yIn, iw, 20, { count: blocks, exact: false, color: b.color, tip: `索引の 1 項目(${repEntry} B)が、同じ番号のブロック 1 個に対応する` }));
    } else if (b.role === 'dictionary' && dictBox) {
      o.push(drawBox(dictBox, ix, yIn, iw, innerH));
    } else if (k === wide && parts.length) {
      const count = mini ? blocks : p.rows;
      dashed = dashed || !solo;
      o.push(cellsRow(ix, yIn, iw, innerH, { count, exact: !mini, color: b.color, name: mini ? 'ブロック' : '行',
        tip: mini ? 'ミニブロック。ブロック 0 だけを開いて描いている' : '1 行ぶんの枠。行 0 だけを開いて描いている',
        open: { w: Math.min(Math.max(openW + 2 * PAD + 2, 300), 560),
          draw: (X, Y, Wd, Hd) => (solo ? drawBox(solo, X, Y, Wd, Hd) : drawParts(parts, X, Y, Wd, Hd)) } }));
    }
  });
  let h = y + boxHt;

  if (constant) {
    // The page is empty; the value sits in the column metadata.
    if (!bufs.length) {
      o.push(sGroup('データページにはバッファがない', `${sRect(0, y, pageW, boxHt, COL.none, { fill: 0 })}
        ${sText(9, y + 18, 'データページ', { bold: true, color: MUTE })}${sText(pageW / 2, y + 55, '0 B', { size: 16, color: '#ff5a36', anchor: 'middle', mono: true })}`));
    }
    const v = constantValue(p, dataType);
    const mx = pageW + 16, cellText = v ? v.hex : 'null', cw = tw(cellText, 12) + 24;
    o.push(sGroup(v ? '値はカラムメタデータの inline_value に 1 個だけ入る' : '値はどこにも入らない。すべての行が null', [
      sRect(mx, y, 420, boxHt, COL.meta, { fill: 0.07 }),
      sText(mx + 9, y + 18, 'カラムメタデータ', { bold: true }),
      v ? sText(mx + 9 + tw('カラムメタデータ', 12) + 8, y + 18, `値 ${int(v.size)} B`, { size: 10.5, color: MUTE, mono: true }) : '',
      sRect(mx + PAD, y + 28, cw, 44, v ? COL.data : COL.none, { fill: v ? 0.16 : 0 }),
      sText(mx + PAD + cw / 2, y + (v?.asInt != null ? 46 : 54), cellText, { anchor: 'middle', mono: true, color: v ? INK : MUTE }),
      v?.asInt != null ? sText(mx + PAD + cw / 2, y + 63, `= ${v.asInt}`, { size: 10.5, anchor: 'middle', mono: true, color: MUTE }) : '',
      sText(mx + PAD + cw + 12, y + 54, `× ${int(p.rows)} 行`, { mono: true, color: MUTE }),
    ].join('')));
  }

  // The values of a dictionary page are numbers that point into the dictionary.
  const vp = parts[parts.length - 1], db = bufs.find((b) => b.role === 'dictionary');
  if (!brief && dict && db && vp?.x != null) {
    const x0 = vp.x + vp.w / 2, x1 = db.x + db.w / 2, yE = h + 16;
    o.push(sGroup('値は辞書の番号。番号で辞書を引くと元の値になる',
      `${sElbow([[x0, yIn + innerH - PAD], [x0, yE], [x1, yE], [x1, h + 1]], COL.dict)}${sText((x0 + x1) / 2, yE - 4, '番号', { size: 10.5, color: '#c9b9ff', anchor: 'middle' })}`));
    h = yE;
  }
  if (dashed) {
    o.push(sGroup(SCHEMATIC, `<line x1="0" y1="${h + 12}" x2="22" y2="${h + 12}" stroke="${MUTE}" stroke-dasharray="4 3"/>${sText(28, h + 16, '幅は模式', { size: 10.5, color: '#8b939e', mono: true })}`));
    h += 14;
  }
  return svg(h + 6, o.join(''));
}

// One page: its numbers, then the figure. `variant` is the letter of its structure when a
// column has several; `sameAs` names an earlier page drawn in full with the same structure.
function encPage(p, dataType, { variant = '', sameAs = '' } = {}) {
  const t = p.tree;
  const known = t && ['MiniBlockLayout', 'FullZipLayout', 'ConstantLayout'].includes(t.name);
  return `
    <div class="row" style="gap:6px;margin-bottom:6px">
      ${variant ? `<span class="vtag${variant === 'A' ? '' : ' odd'}">${variant}</span>` : ''}
      <span class="lbl">ページ ${p.index} · ${int(p.rows)} 行 · ${int(p.bytes)} B${sameAs ? ` · = ${esc(sameAs)}` : ''}</span>${tip(esc(pageSentence(p)))}
    </div>
    ${known ? pageFigure(p, dataType, !!sameAs) : `<p class="muted">この構造の図はまだありません。</p>`}
    <details class="raw"><summary class="lbl" style="cursor:pointer">lance の原文</summary>
      ${t ? encTree(t) : ''}<pre>${esc(p.raw)}</pre></details>`;
}

// ---------------------------------------------------------------- columns
const SCHEME_NOTE = {
  'mini-block': '小さな値の既定の構造です。圧縮後 32KiB 未満の小ブロックに分けて並べます。',
  'full-zip': 'ベクトル埋め込みなど大きな値の構造です。仕様上の境界は 1 値 256 バイトです。',
  constant: 'ページ内の値がすべて同じか、すべて null のときの構造です。値はメタデータに入り、データページは 0 バイトです。',
  blob: '大きなバイナリをデータとは別の領域に置く構造です。',
  bitpacking: '整数の、使っていない上位ビットを削ります。',
  fsst: '文字列など可変長データの主力の圧縮です。よく出る部分文字列を短い記号に置き換えます。',
  dictionary: 'ユニークな値が少ないとき、値を辞書に入れ、各行は辞書の番号だけを持ちます。',
  rle: '同じ値の連続を「値 × 回数」で表します。連続数 / 値数の比が 0.5 を下回るときに選ばれます。',
  flat: '固定幅のデータを無圧縮で並べます。',
  variable: '可変幅のデータを無圧縮で並べます(値 + オフセット)。',
  zstd: '汎用の圧縮(zstd)です。カラムの設定で有効にします。',
  lz4: '汎用の圧縮(lz4)です。',
  'byte-stream-split': '浮動小数のバイトを位置ごとに並べ替え、汎用圧縮を効きやすくします。',
};
// Structures and compressions of a column over all its pages. A count is shown
// only where the pages disagree.
function mixLabel(c) {
  const n = (count) => (count < c.pages ? ` ×${count}` : '');
  return Object.entries(c.structures).map(([k, count]) => `<span class="pill acc">${esc(k)}${n(count)}</span>`).join('')
    + Object.entries(c.compression).map(([k, count]) => `<span class="pill">${esc(k)}${n(count)}</span>`).join('')
    + (c.has_repdef ? '<span class="pill">rep/def</span>' : '');
}
// Sort keys of the column list. Columns with no bytes on disk (ratio ∞) sort as the best ratio.
const COL_SORT = {
  column: (c) => c.column, type: (c) => c.data_type, files: (c) => c.files, pages: (c) => c.pages,
  raw: (c) => c.raw_bytes, disk: (c) => c.disk_bytes, ratio: (c) => c.ratio ?? Infinity,
};
async function columnList(ds, params) {
  const S = await dsApi(ds, '/columns', { version: params.get('v') });
  const sort = params.get('sort') || '';
  const key = sort.replace(/^-/, ''), desc = sort.startsWith('-');
  const rows = S.columns.slice();
  if (COL_SORT[key]) rows.sort((a, b) => { const x = COL_SORT[key](a), y = COL_SORT[key](b); return (x < y ? -1 : x > y ? 1 : 0) * (desc ? -1 : 1); });
  const maxRatio = Math.max(...S.columns.map((c) => c.ratio || 0), 1);
  const totalRaw = S.columns.reduce((a, c) => a + c.raw_bytes, 0);
  const totalDisk = S.columns.reduce((a, c) => a + c.disk_bytes, 0);
  // Clicking a header sorts by it; clicking again reverses; a third click restores schema order.
  const th = (k, label, cls = '') => {
    const next = key !== k ? k : desc ? '' : `-${k}`;
    return `<th class="${cls}"><a class="sort${key === k ? ' on' : ''}" href="${to('col', '', { sort: next })}">${label}${key === k ? (desc ? ' ↓' : ' ↑') : ''}</a></th>`;
  };
  const html = `
  <section class="tiles">
    ${tile('元サイズ(Arrow)', bytes(totalRaw), `${int(S.files)} ファイルの合計${S.columns.some((c) => c.sampled) ? '(一部は推定値)' : ''}`)}
    ${tile('ディスク上', bytes(totalDisk), 'ページとカラム単位のバッファの合計')}
    ${tile('全体の圧縮率', totalDisk ? `${(totalRaw / totalDisk).toFixed(2)}×` : '–', '元サイズ ÷ ディスク上のサイズ')}
  </section>
  <section class="card">
    <div class="row" style="justify-content:space-between">
      <h2>カラムの一覧${tip('このバージョンの全データファイルを読んで、カラムごとに集計しています。見出しをクリックすると並べ替えます。構造(mini-block など)と圧縮方式は、ページごとに lance が決めます。「×3」は、その方式のページが 3 つあるという意味で、ページによって方式が違うときだけ付きます。元サイズは Arrow の配列として読んだときのバッファの合計です。圧縮率の帯は対数目盛で、ディスク上が 0 バイトのカラムは ∞ と表示します。')}</h2>
      <span class="lbl">${key ? `並び: ${{ column: 'カラム', type: '型', files: 'ファイル', pages: 'ページ', raw: '元サイズ', disk: 'ディスク上', ratio: '圧縮率' }[key] ?? ''} ${desc ? '降順' : '昇順'}` : '並び: スキーマの順'}</span>
    </div>
    <div class="tbl"><table>
      <tr>${th('column', 'カラム')}${th('type', '型')}${th('files', 'ファイル', 'num')}${th('pages', 'ページ', 'num')}<th>構造と圧縮</th>${th('raw', '元サイズ', 'num')}${th('disk', 'ディスク上', 'num')}${th('ratio', '圧縮率', 'num')}<th style="width:16%"></th></tr>
      ${rows.map((c) => `<tr class="click" onclick="location.hash='${to('col', c.column)}'">
          <td class="mono">${esc(c.column)}</td><td class="mono muted" style="font-size:12px">${esc(c.data_type)}</td>
          <td class="num">${int(c.files)}</td><td class="num">${int(c.pages)}</td>
          <td>${mixLabel(c)}</td>
          <td class="num">${bytes(c.raw_bytes)}</td><td class="num">${bytes(c.disk_bytes)}</td>
          <td class="num">${c.ratio == null ? '<span class="muted">∞</span>' : `${c.ratio.toFixed(2)}×`}</td>
          <td><div style="height:8px;background:var(--accent);width:${c.ratio == null ? 100 : Math.min(100, (100 * Math.log1p(c.ratio)) / Math.log1p(maxRatio))}%"></div></td></tr>`).join('')}
    </table></div>
  </section>
  ${raw(S)}`;
  return { html, trail: [['Columns', to('col')]] };
}

async function columnView(ds, params, name) {
  const v = params.get('v');
  const [S, D] = await Promise.all([dsApi(ds, '/columns', { version: v }), dsApi(ds, `/columns/${encodeURIComponent(name)}`, { version: v })]);
  const sum = S.columns.find((c) => c.column === name);
  const focus = params.get('frag');

  // Give every distinct structure a letter, in order of first appearance.
  const letters = new Map();
  const first = new Map();
  const pages = D.files.flatMap((f) => f.leaves.flatMap((l) => l.pages.map((p) => ({ f, l, p }))));
  for (const x of pages) {
    x.key = `${x.l.field}|${x.p.tree ? encodingKey(x.p.tree) : x.p.raw}`;
    if (!letters.has(x.key)) { letters.set(x.key, String.fromCharCode(65 + letters.size)); first.set(x.key, x); }
  }
  const several = letters.size > 1;
  const used = [...new Set(pages.flatMap((x) => (x.p.summary ? [x.p.summary.structure, ...x.p.summary.compression] : [])))];
  const fileBlock = (f) => `
    <div class="cfile${String(f.fragment) === focus ? ' on' : ''}" id="frag-${f.fragment}">
      <div class="row" style="gap:10px;margin-bottom:8px">
        <a class="mono" href="${to('frag', f.fragment)}">#${f.fragment}</a>
        <a class="mono" href="${to('file', f.path)}" title="${esc(f.path)}">${esc(shortPath(f.path))}</a>
        <span class="lbl">${int(f.num_rows)} 行</span>
      </div>
      ${f.leaves.map((l) => `${l.field !== D.column ? `<div class="lbl" style="margin-bottom:4px">${esc(l.field)}</div>` : ''}
        ${l.pages.map((p) => {
          const x = pages.find((y) => y.p === p), one = first.get(x.key);
          return encPage(p, l.data_type, { variant: several ? letters.get(x.key) : '',
            sameAs: one === x ? '' : `#${one.f.fragment}${one.l.pages.length > 1 || one.f === f ? ` ページ ${one.p.index}` : ''}` });
        }).join('')}`).join('')}
    </div>`;
  const html = `
  <div class="row" style="gap:0" role="group" aria-label="カラムを選ぶ">
    ${S.columns.map((c) => `<a class="pk${c.column === name ? ' on' : ''}" href="${to('col', c.column)}">${esc(c.column)}</a>`).join('')}
  </div>
  <section class="card">
    <div class="row" style="justify-content:space-between">
      <h2>${esc(name)} <span class="lbl" style="margin-left:8px">${esc(D.data_type)}</span>${tip('データファイルごとに、このカラムのページを並べています。図は箱の入れ子で、いちばん外側がページのバッファです。先頭のブロック(または行)だけを開いて、rep・def・値がどの方式で入っているかを描いています。同じ構造のページは、2 回目からバッファの箱だけにしています。構造が複数あるときは A・B の記号で区別します。')}</h2>
      <span class="lbl">${int(D.files.length)} ファイル · ${int(pages.length)} ページ · 構造 ${letters.size} 種類${sum ? ` · ${int(sum.raw_bytes)} B → ${int(sum.disk_bytes)} B · ${sum.ratio == null ? '∞' : `${sum.ratio.toFixed(2)}×`}` : ''}</span>
    </div>
    ${several ? `<div class="vstrip" role="group" aria-label="フラグメントごとの構造">
      ${D.files.map((f) => {
        const ls = [...new Set(pages.filter((x) => x.f === f).map((x) => letters.get(x.key)))];
        return `<a class="vcell${ls.some((s) => s !== 'A') ? ' odd' : ''}" href="#frag-${f.fragment}" data-frag="${f.fragment}" title="${esc(f.path)} · ${int(f.num_rows)} 行"><span class="mono">#${f.fragment}</span><b>${ls.join(' ')}</b></a>`;
      }).join('')}
    </div>` : ''}
    ${D.files.map(fileBlock).join('')}
    <div class="lbl" style="margin-top:14px">使われている方式</div>
    <dl class="notes">${used.map((u) => `<div><dt>${esc(u)}</dt><dd>${esc(SCHEME_NOTE[u] ?? '説明はまだありません。')}</dd></div>`).join('')}</dl>
  </section>
  ${raw(D)}`;
  return {
    html,
    trail: [['Columns', to('col')], [name, to('col', name)]],
    after: () => {
      if (focus != null) document.getElementById(`frag-${focus}`)?.scrollIntoView({ block: 'start' });
      // The strip scrolls inside the page; a plain #anchor would replace the route.
      document.querySelectorAll('.vcell').forEach((a) => a.addEventListener('click', (e) => {
        e.preventDefault();
        document.getElementById(`frag-${a.dataset.frag}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }));
    },
  };
}

init().catch((e) => {
  document.getElementById('main').innerHTML = `<div class="err">${esc(e.message)}</div>`;
});
