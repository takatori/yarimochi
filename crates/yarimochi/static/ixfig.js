// Index Structure and Query: one figure each, drawn from the numbers the server
// reads out of the index files (GET /indices/{name}) and from one recorded run of
// a query (GET /query). The drawing follows the mocks in docs/handover.md: index
// files on the left, row address in the middle, the fragments' data files on the
// right; for a query, the plan as a tree (root on top), and per step the files it read,
// its time, and on request the index figure with what the step fell in.
//
// Lines are horizontal or vertical only. Sizes are to scale unless the box is
// dashed, which means "not to scale" or "estimated".

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const int = (n) => (n == null ? '–' : Number(n).toLocaleString('en-US'));
function bytes(n) { const u = ['B', 'KB', 'MB', 'GB']; let v = n, i = 0; while (v >= 1024 && i < 3) { v /= 1024; i++; } return i === 0 ? `${n} B` : `${v.toFixed(1)} ${u[i]}`; }
const slug = (s) => String(s).replace(/[^A-Za-z0-9_]+/g, '-');
const f1 = (v) => Math.round(v * 10) / 10;
const sum = (a) => a.reduce((x, y) => x + y, 0);
const at = (o) => (o.k ? ` data-k="${o.k}"` : '') + (o.s ? ` data-s="${o.s}"` : '') + (o.tip ? ` data-tip="${esc(o.tip)}"` : '') + (o.r != null ? ` data-r="${o.r}"` : '') + (o.p != null ? ` data-p="${o.p}"` : '');
const R = (x, y, w, h, o = {}) => `<rect x="${f1(x)}" y="${f1(y)}" width="${f1(Math.max(w, 0))}" height="${f1(Math.max(h, 0))}" class="${o.c || 'bx'}"${o.pe ? ' pointer-events="none"' : ''}${at(o)}/>`;
const T = (x, y, s, o = {}) => `<text x="${f1(x)}" y="${f1(y)}" class="${o.c || ''}"${o.a ? ` text-anchor="${o.a}"` : ''}${at(o)}>${esc(s)}</text>`;
function P(pts, o = {}) {
  let d = `M${f1(pts[0][0])} ${f1(pts[0][1])}`;
  for (let i = 1; i < pts.length; i++) {
    const [x, y] = pts[i], [px, py] = pts[i - 1];
    if (f1(x) !== f1(px) && f1(y) !== f1(py)) throw new Error('diagonal line');
    d += f1(x) === f1(px) ? `V${f1(y)}` : `H${f1(x)}`;
  }
  return `<path d="${d}" class="${o.c || 'ln'}"${at(o)}/>`;
}
const key = (cls, label, w = 22) => `<span><svg width="${w}" height="10"><rect x=".5" y=".5" width="${w - 1}" height="9" class="${cls}"/></svg>${label}</span>`;

// Lanes shared by every figure: index files | row address | fragments.
const IX = 0, IW = 800, AX = 822, AW = 86, FX = 930, FW = 270, TOP = 24, W = 1200;

// ---------------------------------------------------------------- the index, as the figures read it
// One file's byte runs: one per field, one per global buffer, the metadata at the end.
function segsOf(layout, metadata, storage) {
  const out = [];
  const ivf = Number(metadata?.['lance:ivf']);
  layout.global_buffers.forEach((g, i) => {
    const n = i === ivf ? (layout.num_rows ? 'ivf' : 'ivf (centroids)') : storage?.codebook_position === i ? 'pq codebook' : `global buffer ${i}`;
    out.push({ n, p: g.position, b: g.size, kind: 'gbuf' });
  });
  for (const c of layout.columns) {
    const bs = c.pages.flatMap((p) => p.buffers);
    if (!bs.length) continue;
    out.push({ n: c.field, p: Math.min(...bs.map((b) => b.position)), b: sum(bs.map((b) => b.size)), kind: 'col' });
  }
  const tail = layout.footer.column_meta_start;
  if (tail < layout.file_size) out.push({ n: 'metadata', p: tail, b: layout.file_size - tail, kind: 'tail' });
  return out.sort((a, b) => a.p - b.p);
}

function model(D) {
  const fig = D.figure || {};
  const ix = { name: D.info.name, type: D.info.index_type, col: D.info.columns[0], uuid: D.info.uuids[0], made: D.info.dataset_version, files: [] };
  const files = {};
  for (const f of D.files.filter((x) => x.uuid === ix.uuid)) {
    ix.files.push(f.name);
    files[f.name] = { size: f.layout.file_size, rows: f.layout.num_rows, layout: f.layout, metadata: f.metadata, segs: segsOf(f.layout, f.metadata, fig.storage) };
  }
  const frags = D.frags.map((g, i) => ({ ...g, i, live: g.physical_rows - g.deleted_rows }));
  return { ix, files, frags, fig, info: D.info, stats: D.statistics };
}

// ---------------------------------------------------------------- shared pieces
// _indices/{uuid}/ as one bar, files sized by bytes.
function dirBar(X, o) {
  if (o.inQuery) return '';
  const fs = X.ix.files.map((n) => ({ n, size: X.files[n].size }));
  const total = sum(fs.map((f) => f.size)) || 1, min = 8;
  let s = T(IX, 12, `_indices/${X.ix.uuid.slice(0, 8)}…/`, { c: 'm' }) + T(IX + IW, 12, `${fs.length} files · ${int(total)} B`, { c: 'm', a: 'end' });
  let x = IX;
  const free = IW - min * fs.length;
  for (const f of fs) {
    const w = min + (f.size / total) * free, small = (f.size / total) * IW < min;
    s += R(x, TOP, w, 18, { c: 'ix' + (small ? ' dsh' : ''), k: 'file-' + slug(f.n), tip: `${f.n} · ${int(f.size)} B${small ? ' · 幅は実寸より広い' : ''}` });
    if (w > 150) s += T(x + 6, TOP + 13, f.n, { c: 'w' }) + T(x + w - 6, TOP + 13, bytes(f.size), { a: 'end' });
    x += w;
  }
  return s;
}

// A file: outline, name, size and a byte map of its real layout.
function fileBox(X, x, y, w, h, name, o = {}) {
  const F = X.files[name];
  if (!F) return '';
  let s = R(x, y, w, h, { c: 'file', k: 'file-' + slug(name) });
  const ty = o.bottom ? y + h - 34 : y;
  s += T(x + 8, ty + 14, name, { c: 'w' }) + T(x + w - 8, ty + 14, `${int(F.size)} B`, { a: 'end' });
  if (o.inQuery) return s; // the byte map of the file is already in the storage column
  const bx = x + 8, bw = w - 16, by = ty + 19;
  for (const g of F.segs) {
    const cls = g.kind === 'tail' ? 'mt' : g.kind === 'gbuf' ? 'ix2 nb' : 'ix nb';
    s += R(bx + (g.p / F.size) * bw, by, Math.max((g.b / F.size) * bw, 1), 7, { c: cls, k: 'b-' + slug(g.n), tip: `${g.n} · offset ${int(g.p)} · ${int(g.b)} B` });
  }
  s += R(bx, by, bw, 7, { c: 'bx', pe: true });
  return s;
}

function addrLane(rows) {
  const h = AW / 2, y = TOP;
  let s = T(AX, 12, 'row address', { c: 'm' });
  s += P([[IX + IW, y + 9], [AX, y + 9]]);
  s += R(AX, y, h, 18, { c: 'bx', tip: 'row address の上位 32 bit = fragment の番号' }) + R(AX + h, y, h, 18, { c: 'bx', tip: '下位 32 bit = fragment の中の行の位置' });
  s += T(AX + h / 2, y + 13, 'frag', { a: 'middle' }) + T(AX + h * 1.5, y + 13, 'offset', { a: 'middle' });
  s += T(AX + h / 2, y + 30, 'u32', { a: 'middle', c: 'm s' }) + T(AX + h * 1.5, y + 30, 'u32', { a: 'middle', c: 'm s' });
  rows.forEach((r, j) => {
    const ry = y + 44 + j * 20, cls = r.un ? 'frag un' : 'bx';
    s += R(AX, ry, h, 16, { c: cls, tip: r.tip }) + R(AX + h, ry, h, 16, { c: cls, tip: r.tip });
    s += T(AX + h / 2, ry + 12, r.f, { a: 'middle', c: 'w' }) + T(AX + h * 1.5, ry + 12, r.o, { a: 'middle', c: 'w' });
  });
  return s;
}

// Fragments: height by rows, data file as a byte bar with the indexed column's range.
function fragLane(X, rows = []) {
  const col = X.ix.col, maxRows = Math.max(...X.frags.map((g) => g.physical_rows), 1);
  let s = T(FX + 16, 12, `data/ · ${col}`, { c: 'm' }), y = TOP;
  const pos = {}, x = FX + 16, w = FW - 16;
  for (const g of X.frags) {
    const cov = g.indexed, un = !g.indexed, real = (g.physical_rows / maxRows) * 150, h = Math.max(18, real), clamp = real < 18;
    s += R(x, y, w, h, { c: 'frag' + (un ? ' un' : '') + (clamp ? ' dsh' : ''), k: 'f' + g.id,
      tip: `fragment ${g.id} · ${int(g.physical_rows)} rows · deleted ${int(g.deleted_rows)} · ${cov ? `${X.ix.name} に入っている` : 'index に入っていないので、検索ではカラム全体を読む'}${clamp ? ' · 高さは実寸より高い' : ''}` });
    if (cov) s += R(x, y, 5, h, { c: 'ix nb', k: 'f' + g.id });
    if (g.deleted_rows) s += R(x + w - 4, y, 4, Math.max((h * g.deleted_rows) / g.physical_rows, 1), { c: 'de', tip: `deleted ${int(g.deleted_rows)} / ${int(g.physical_rows)} rows` });
    s += T(x + 12, y + 13, '#' + g.id, { c: 'w' }) + T(x + 84, y + 13, int(g.physical_rows), { a: 'end' });
    if (g.size && g.column) {
      const bx = x + 94, bw = w - 94 - 12, [p, b] = g.column;
      s += R(bx, y + 5, bw, 8, { c: 'bx', tip: `${g.path} · ${int(g.size)} B · 幅はファイルごとにそろえている` });
      s += R(bx + (p / g.size) * bw, y + 5, Math.max((b / g.size) * bw, 1.5), 8, { c: 'da', k: 'f' + g.id, tip: `${col} · offset ${int(p)} · ${int(b)} B${cov ? '' : ' · index に入っていないので全体を読む'}` });
    }
    pos[g.id] = [y, h]; y += h + 10;
  }
  if (X.frags.some((g) => !g.indexed)) s += T(x, y + 4, 'unindexed', { c: 'un-l s' });
  const cov = X.frags.filter((g) => g.indexed);
  if (!rows.length && cov.length) {
    // the index points into every fragment it holds
    const bus = FX + 4, last = pos[cov[cov.length - 1].id][0] + 9;
    s += P([[AX + AW, TOP + 9], [x, TOP + 9]], {}) + P([[bus, TOP + 9], [bus, last]]);
    for (const g of cov.slice(1)) s += P([[bus, pos[g.id][0] + 9], [x, pos[g.id][0] + 9]]);
  }
  // result rows: row address → the row in its fragment
  rows.forEach((r, j) => {
    const p = pos[r.frag];
    if (!p) return;
    const ry = TOP + 44 + j * 20 + 8, [fy, fh] = p, g = X.frags.find((v) => v.id === r.frag);
    const ty = r.off != null ? fy + (r.off / Math.max(g.physical_rows, 1)) * fh : fy + Math.min(9, fh / 2), cx = AX + AW + 5 + j * 3;
    s += P([[AX + AW, ry], [cx, ry], [cx, ty], [FX + FW, ty]], { c: 'ln lk', tip: r.tip });
  });
  return { s, h: y + 10 };
}

// Which items (partitions, pages, keys, tokens) a set of reads fell in. The rows of an
// index file are stored in item order, so the data bytes of a column are cut in
// proportion to the items' row counts; metadata buffers are left out. An item counts
// when a read covers a good part of it, or it holds most of a read. An estimate.
function touched(X, name, fields, counts, reads) {
  const F = X.files[name], out = new Set();
  if (!F || !reads?.length) return out;
  const bufs = F.layout.columns.filter((c) => fields.includes(c.field))
    .map((c) => c.pages.flatMap((p) => p.buffers).filter((b) => !['miniblock_meta', 'rep_index'].includes(b.role)).sort((a, b) => a.position - b.position));
  const total = sum(counts) || 1;
  for (const bs of bs_(bufs)) {
    const bytesAll = sum(bs.map((b) => b.size)) || 1;
    for (const r of reads) {
      // the read, in this column's data bytes
      let acc = 0, lo = null, hi = null;
      for (const b of bs) {
        const a = Math.max(r.off, b.position), z = Math.min(r.off + r.len, b.position + b.size);
        if (z > a) { lo = lo ?? acc + (a - b.position); hi = acc + (z - b.position); }
        acc += b.size;
      }
      if (lo == null || hi - lo >= bytesAll) continue;
      let c0 = 0;
      counts.forEach((c, i) => {
        const a = (c0 / total) * bytesAll, z = ((c0 + c) / total) * bytesAll; c0 += c;
        const ov = Math.min(z, hi) - Math.max(a, lo);
        if (ov > 0 && (ov >= 0.3 * (z - a) || ov >= 0.5 * (hi - lo))) out.add(i);
      });
    }
  }
  return out;
}
const bs_ = (x) => x.filter((b) => b.length);

// Items an index node picks, computed from the plan's own arguments and the index
// rows (page min / max, keys, tokens). Exact where the condition can be read.
function picked(X, nodes) {
  const t = X.ix.type, G = X.fig, col = X.ix.col;
  const args = nodes.map((n) => n.args).join(' ');
  if (t === 'Inverted') {
    const toks = [...args.matchAll(/\("([^"]+)", \d+\)/g)].map((m) => m[1]);
    if (!toks.length) return null;
    return new Set((G.tokens || []).map((x, i) => (toks.includes(x.token) ? i : -1)).filter((i) => i >= 0));
  }
  const q = (args.match(/query=\[(.*?)\]@/) || [])[1];
  if (!q) return null;
  if (t === 'Bitmap' || t === 'LabelList') {
    const vals = t === 'LabelList' ? ((q.match(/List\(\[(.*)\]\)/) || [])[1] || '').split(',').map((v) => v.trim())
      : [...q.matchAll(new RegExp(`\\b${col} = ([^,)\\s]+)`, 'g'))].map((m) => m[1]);
    if (!vals.length) return null;
    return new Set((G.rows || []).map((r, i) => (vals.includes(String(r.key)) ? i : -1)).filter((i) => i >= 0));
  }
  if (t === 'BTree') {
    const conds = [...q.matchAll(new RegExp(`\\b${col} (=|>=|<=|>|<) (-?[\\d.]+)`, 'g'))].map((m) => [m[1], Number(m[2])]);
    if (!conds.length) return null;
    return new Set((G.pages || []).map((p, i) => {
      const lo = Number(p.min), hi = Number(p.max);
      const ok = conds.every(([op, v]) => (op === '=' ? lo <= v && v <= hi : op === '>' ? hi > v : op === '>=' ? hi >= v : op === '<' ? lo < v : lo <= v));
      return ok ? i : -1;
    }).filter((i) => i >= 0));
  }
  return null;
}

const fragTip = (X, pf) => (pf || []).map((n, i) => (n ? `#${X.frags[i]?.id} ${int(n)}` : '')).filter(Boolean).join(' · ');

// ---------------------------------------------------------------- IVF (PQ, SQ, flat, HNSW)
// Three questions, top to bottom: 01 split (how the rows are split into partitions),
// 02 on disk (where a partition sits in the files), 03 one row (what one row becomes).
// The chosen partition has the same white outline in every band and on the fragments.
// The figure draws its own row address and fragment lanes.
const cum = (a) => { const o = [0]; a.forEach((v) => o.push(o[o.length - 1] + v)); return o; };
const VX0 = 56, VX1 = 792;
const fmtD = (v) => (v == null ? '–' : Math.abs(v) >= 100 ? v.toFixed(1) : v.toFixed(2));
const vHead = (X, right) => T(0, 12, `_indices/${X.ix.uuid.slice(0, 8)}…/`, { c: 'm' }) + T(IW, 12, right, { c: 'm', a: 'end' }) + T(AX, 12, 'row address', { c: 'm' }) + T(FX, 12, `data/ · ${X.ix.col}`, { c: 'm' });
const vBox = (y, h, name, right) => R(0.5, y + 0.5, IW - 1, h, { c: 'file', k: 'file-' + slug(name) }) + T(8, y + 16, name, { c: 'b' }) + (right ? T(IW - 8, y + 16, right, { a: 'end' }) : '');
function vBand(y, no, name, jp, right, rc = 'w') {
  const x = 8 + (no ? 22 : 0);
  return (no ? T(8, y, no, { c: 'm' }) : '') + T(x, y, name, { c: 'b' }) + (jp ? T(x + name.length * 7.4 + 10, y, jp, { c: 'm jp' }) : '') + (right ? T(IW - 8, y, right, { c: rc, a: 'end' }) : '');
}

// One column per partition: a bar on an axis, and a cell for its centroid under it.
function vColumns(y, vals, o) {
  const n = vals.length, pitch = (VX1 - VX0) / Math.max(n, 1), cw = Math.max(pitch - (n > 32 ? 2 : 8), 2), BH = o.bh, big = Math.max(...vals, 1e-9), yb = y + BH, ids = o.ids || vals.map((_, i) => i);
  let s = P([[VX0 - 5, y], [VX0 - 5, yb]], { c: 'ln ax' }) + P([[VX0 - 5, yb + 0.5], [VX1, yb + 0.5]], { c: 'ln ax' });
  s += T(VX0 - 9, y + 4, o.fmt(big), { c: 'm x9', a: 'end' }) + T(VX0 - 9, yb + 3, '0', { c: 'm x9', a: 'end' }) + T(VX0 - 9, yb + 15, o.cell, { c: 'm x9', a: 'end' });
  if (o.mean != null) { const ym = yb - (o.mean / big) * BH; s += P([[VX0 - 5, ym], [VX1, ym]], { c: 'ln ax' }) + T(VX0 - 9, ym + 3, o.fmt(o.mean), { c: 'm x9', a: 'end' }); }
  const cx = [];
  vals.forEach((v, k) => {
    const x = VX0 + k * pitch, h = Math.max((v / big) * BH, 1), tip = o.tip?.(k), p = o.p?.(k);
    cx.push(x + cw / 2);
    if (p != null) s += R(x, y, cw, BH, { c: 'bx', p, tip }).replace('class="bx"', 'class="bx" stroke="none"');
    s += R(x, yb - h, cw, h, { c: o.cls(k), tip, p, k: p != null ? 'p' + p : undefined }) + R(x, yb + 6, cw, 10, { c: o.cellCls ? o.cellCls(k) : o.cls(k), tip: o.cellTip?.(k) ?? tip, p });
    const lab = o.label && o.label(k, v);
    if (lab) s += T(x + cw / 2, yb - h - 4, lab, { c: (o.labCls ? o.labCls(k) : '') + ' x9', a: 'middle' });
    if (o.idAll || k % 8 === 0 || o.mark?.(k)) s += T(x + cw / 2, yb + 28, ids[k], { c: (o.mark?.(k) ? 'w' : 'm') + (n > 32 ? ' x8' : ' x9'), a: 'middle' });
  });
  return { s, cx, yb, bottom: yb + 16 };
}

// A file at byte scale. Column runs are cut into partitions by row count, so the
// cut positions are proportional, not read from the pages.
function vStrip(y, size, segs, off, sel) {
  const xs = (p) => 8 + (p / Math.max(size, 1)) * (IW - 16), total = off[off.length - 1] || 1, mid = {};
  let s = '';
  for (const g of segs) {
    const xa = xs(g.a), xb = xs(g.b), cut = (i) => xa + (off[i] / total) * (xb - xa);
    if (g.parts) {
      mid[g.id] = {};
      for (let i = 0; i < off.length - 1; i++) {
        s += R(cut(i), y, cut(i + 1) - cut(i), 26, { c: i % 2 ? 'ixn2' : 'ixn', p: i, k: 'p' + i, tip: `${g.label} · partition ${i} · rows ${int(off[i])}–${int(off[i + 1] - 1)} · 区切りの位置は行数の比` });
        mid[g.id][i] = (cut(i) + cut(i + 1)) / 2;
      }
      for (const [i, c] of Object.entries(sel)) s += R(cut(+i), y - 3, Math.max(cut(+i + 1) - cut(+i), 2), 32, { c, pe: true });
      s += R(xa, y, xb - xa, 26, { c: 'bx', pe: true });
    } else s += R(xa, y, Math.max(xb - xa, 1), 26, { c: g.c || 'ix2', tip: g.tip });
    if (g.name) s += T(xa + 5, y + 17, g.name, { c: g.parts ? 'w' : 'ixk x9' });
    if (g.under) s += T(xa, y + 42, g.under, { c: 'm x9' });
  }
  return { s, mid, xs };
}

// The runs of auxiliary.idx: codebook and other buffers, _rowid, the codes, metadata.
function auxSegs(F, st, under = true) {
  const out = [];
  for (const g of F.segs) {
    const a = g.p, b = g.p + g.b;
    if (g.kind === 'col') out.push({ id: g.n === '_rowid' ? 'r' : 'c', a, b, parts: true, label: g.n, name: `${g.n} ${int(g.b)} B` });
    else if (g.kind === 'tail') out.push({ a, b, c: 'tc', tip: `metadata · ${int(g.b)} B` });
    else if (g.n === 'pq codebook') out.push({ a, b, name: 'codebook', under: under ? `${int(g.b)} B` : '', tip: `codebook · ${st.num_sub_vectors} × ${2 ** (st.nbits ?? 8)} × ${(st.dimension ?? 0) / st.num_sub_vectors} × f32 · ${int(g.b)} B` });
    else out.push({ a, b, tip: `${g.n} · ${int(g.b)} B` });
  }
  return out;
}

// Fragments as bars by rows; the chosen partition's rows per fragment under them.
function vFrag(X, o = {}) {
  let s = '';
  const fy = {}, FS = (W - FX - 8) / Math.max(...X.frags.map((f) => f.physical_rows), 1);
  X.frags.forEach((f, i) => {
    const y = 24 + i * 52, w = f.physical_rows * FS, un = !f.indexed;
    fy[f.id] = y + 21.5;
    s += T(FX, y + 11, `#${f.id}`, { c: 'b' }) + T(FX + 26, y + 11, `${int(f.physical_rows)} rows`);
    const note = [f.deleted_rows ? `${int(f.deleted_rows)} deleted` : '', un ? 'unindexed' : ''].filter(Boolean).join(' · ');
    if (note) s += T(W, y + 11, note, { c: (un && !o.query ? 'un-l' : f.deleted_rows ? 'dlk' : '') + ' x9', a: 'end' });
    s += R(FX, y + 17, Math.max(w, 2), 9, { c: un ? (o.query ? 'bxi' : 'unb') : 'da', k: 'f' + f.id, tip: `fragment ${f.id} · ${int(f.physical_rows)} rows${f.deleted_rows ? ` · deleted ${int(f.deleted_rows)}` : ''}${un ? ' · index に入っていないので、検索ではカラム全体を読む' : ''}` });
    if (un && o.scan) s += R(FX, y + 17, Math.max(w, 2), 9, { c: 'vr0', pe: true }) + T(FX, y + 39, o.scan, { c: 'x9' });
    const n = o.pf?.[i];
    if (n) s += R(FX, y + 30, Math.max(n * FS, 1), 5, { c: 'psel', k: 'f' + f.id, tip: `partition ${o.part} の行のうち ${int(n)} 行が fragment ${f.id} にある` }) + T(FX + n * FS + 6, y + 36, `${int(n)} ${o.pfLabel}`, { c: 'm x9' });
    for (const t of (o.ticks || []).filter((t) => t.f === f.id)) {
      const tx = FX + t.off * FS;
      s += R(tx - 1, y + 14, 2, 15, { c: o.query ? 'vrn' : 'tki', tip: t.tip });
      if (t.label) s += T(tx > W - 80 ? tx - 4 : tx + 5, y + (t.dy || 39), t.label, { c: 'w x9', a: tx > W - 80 ? 'end' : undefined });
    }
  });
  return { s, fy, h: 24 + X.frags.length * 52 };
}

// The (fragment, offset) pair of a row address, then a line to its fragment.
function addrPair(x, y, addr) {
  return T(x, y - 6, '_rowid の中身', { c: 'm x9' }) + R(x, y, 43, 24, { c: 'bxi', tip: 'row address の上位 32 bit = fragment の番号' }) + R(x + 43, y, 43, 24, { c: 'bxi', tip: '下位 32 bit = fragment の中の行の位置' })
    + T(x + 21.5, y + 10, 'frag', { c: 'm x9', a: 'middle' }) + T(x + 64.5, y + 10, 'offset', { c: 'm x9', a: 'middle' })
    + T(x + 21.5, y + 21, addr ? addr[0] : '–', { c: 'w', a: 'middle' }) + T(x + 64.5, y + 21, addr ? int(addr[1]) : '–', { c: 'w', a: 'middle' });
}

function figIVF(X, o) {
  const G = X.fig, sizes = G.sizes || [], n = sizes.length;
  if (!n) return { s: T(IX + 8, TOP + 34, 'partition の情報を読めなかった'), h: 110 };
  const st = G.storage || {}, dim = st.dimension ?? st.dim ?? 0, off = cum(sizes), tot = off[n], big = Math.max(...sizes), small = Math.min(...sizes);
  const fromSel = o.sel && o.sel.size ? Math.min(...o.sel) : null;
  const sel = [o.part, fromSel].find((p) => p != null && p >= 0 && p < n) ?? sizes.indexOf(big);
  const hn = !!G.levels, pq = !!st.num_sub_vectors, IXF = X.files['index.idx'], AUX = X.files['auxiliary.idx'];
  const first = G.first?.[sel];
  let s = vHead(X, `${X.ix.files.length} files · ${int(sum(X.ix.files.map((f) => X.files[f].size)))} B`);

  // 01 split
  const y1 = 24, BH = n > 32 ? 84 : 44, graphRows = hn ? sum(G.levels.map((l) => l[l.length - 1])) : 0;
  const graph = hn ? (G.graphs?.[sel] || []) : [], gl = [...graph].reverse();
  const sy = y1 + 62 + BH + 50, gy = sy + 76, ry = gy + gl.length * 28 + 14;
  const h1 = hn ? ry + 44 - y1 : 62 + BH + 52;
  s += vBox(y1, h1, 'index.idx', hn ? `${int(IXF?.size)} B · graph ${int(graphRows)} rows + centroids ${n} × ${dim} × f32` : `${int(IXF?.size)} B · centroids ${n} × ${dim} × f32 = ${int(n * dim * 4)} B`);
  s += vBand(y1 + 38, '01', 'split', `${int(tot)} rows を ${n} partitions に · 棒 = 行数 · 下の箱 = centroid ${int(dim * 4)} B · クリックで選ぶ`, `partition ${sel} · ${int(sizes[sel])} rows`);
  const C = vColumns(y1 + 62, sizes, {
    bh: BH, fmt: int, mean: n > 32 ? Math.round(tot / n) : null, cell: 'centroid', idAll: n <= 32, p: (k) => k,
    cls: (k) => (k === sel ? 'psel' : 'ix'), mark: (k) => k === sel,
    label: (k, v) => (n <= 32 || v >= big * 0.75 || v === small || k === sel ? int(v) : ''), labCls: (k) => (k === sel ? 'w' : ''),
    tip: (k) => `partition ${k} · ${int(sizes[k])} rows${G.pf ? ` · ${fragTip(X, G.pf[k])}` : ''}`,
    cellTip: (k) => `centroid ${k} · ${dim} × f32 = ${int(dim * 4)} B`,
  });
  s += C.s;

  // HNSW: index.idx holds one graph per partition
  let vxm = null;
  if (hn && IXF) {
    const cols = IXF.segs.filter((g) => g.kind === 'col').sort((a, b) => b.b - a.b), all = IXF.size, rows = G.levels.map((l) => l[l.length - 1]), goff = cum(rows);
    s += vBand(sy - 12, '02', 'on disk', '幅 = bytes · カラムごとの合計。partition の区切りは行数の比で、page の位置とは違う', '');
    let x = 8;
    cols.forEach((g) => {
      const w = (g.b / all) * (IW - 16), nm = g.n.replace(/\.item$/, '');
      for (let i = 0; i < n; i++) s += R(x + (goff[i] / goff[n]) * w, sy, (rows[i] / goff[n]) * w, 26, { c: i % 2 ? 'ixn2' : 'ixn', p: i, k: 'p' + i, tip: `${nm} · partition ${i} · ${int(rows[i])} rows` });
      s += R(x + (goff[sel] / goff[n]) * w, sy - 3, Math.max((rows[sel] / goff[n]) * w, 2), 32, { c: 'psel', pe: true }) + R(x, sy, w, 26, { c: 'bx', pe: true, tip: `${nm} · ${int(g.b)} B` });
      if (w > 160) s += T(x + 6, sy + 17, `${nm} ${int(g.b)} B`, { c: 'w' });
      x += w;
    });
    const dcol = cols.find((g) => /_distance/.test(g.n)), small2 = cols.filter((g) => (g.b / all) * (IW - 16) <= 160);
    s += T(8, sy + 42, `1 node あたり平均 ${int(Math.round(all / Math.max(graphRows, 1)))} B${dcol ? ` · neighbor までの距離が file の ${Math.round((dcol.b / all) * 100)}%` : ''}`, { c: 'm jp' });
    if (small2.length) s += T(IW - 8, sy + 42, small2.map((g) => `${g.n.replace(/\.item$/, '')} ${int(g.b)} B`).join(' · '), { c: 'm x9', a: 'end' });
    // 03 graph of the chosen partition, level by level, width by nodes
    const lx = 150, LW = 630, n0 = graph.find((L) => L.level === 0)?.count || 1, entry = G.entry?.[sel], lo = G.levels[sel];
    s += vBand(gy - 12, '03', 'graph', `partition ${sel} · 幅 = node 数 · 破線の箱は拡大`, `entry point ${entry ?? '–'}`, '');
    let prev = null;
    gl.forEach((L, j) => {
      const y = gy + j * 28, w = Math.max((L.count / n0) * LW, 1.5);
      s += T(8, y + 13, `L${L.level}`, { c: 'b' }) + T(110, y + 13, `${int(L.count)} ${L.count === 1 ? 'node' : 'nodes'}`, { a: 'end' }) + R(lx, y, w, 18, { c: L.level === 0 ? 'psel' : 'ix2', tip: `level ${L.level} · ${int(L.count)} nodes · index.idx の rows ${int(lo[L.level])}–${int(lo[L.level + 1] - 1)}(partition の中で)` });
      let cx = lx + Math.min(w, 8) / 2;
      if (L.ids) {
        const ex = lx + 62;
        s += P([[lx + w, y + 9], [ex, y + 9]]);
        L.ids.forEach((id, k) => { s += R(ex + k * 50, y, 46, 18, { c: 'sk', tip: `node ${id} · level ${L.level}${id === entry ? ' · entry point' : ''}` }) + T(ex + k * 50 + 23, y + 13, id, { c: (id === entry ? 'w' : '') + ' x9', a: 'middle' }); });
        cx = ex + Math.max(L.ids.indexOf(entry), 0) * 50 + 23;
        if (L.ids.length > 1) s += T(ex + L.ids.length * 50 + 4, y + 13, `neighbors ${L.nbr.toFixed(1)}`, { c: 'm x9' });
      } else s += T(L.level === 0 ? lx + 8 : lx + w + 8, y + 13, `neighbors ${L.nbr.toFixed(1)}${G.params?.m ? ` / ${L.level === 0 ? G.params.m * 2 : G.params.m}` : ''} · rows ${int(lo[L.level])}–${int(lo[L.level + 1] - 1)}`, { c: (L.level === 0 ? 'w' : 'm') + ' x9' });
      if (prev != null) s += P([[prev, y - 10], [prev, y - 5], [cx, y - 5], [cx, y]], { c: 'lni' });
      prev = cx;
    });
    // one row of level 0
    const m2 = (G.params?.m ?? 20) * 2, avg = graph.find((L) => L.level === 0)?.nbr ?? 0;
    s += T(8, ry + 11, '1 row (L0)');
    s += R(lx, ry, 6, 14, { c: 'psel', tip: '__vector_id u32 = 4 B · partition の中の何行目か' }) + T(lx + 11, ry + 11, '__vector_id u32', { c: 'x9' });
    [['__neighbors', 'u32'], ['_distance', 'f32']].forEach(([nm, ty], j) => {
      const bx = lx + 100 + j * 256, fill = (avg / m2) * 240;
      s += R(bx, ry, fill, 14, { c: 'ix', tip: `${nm} · 平均 ${avg} × ${ty} · partition ${sel} の level 0` }) + R(bx + fill, ry, 240 - fill, 14, { c: 'sk', tip: `最大 ${m2} × ${ty} = ${m2 * 4} B` });
      s += T(bx + 4, ry + 11, `${nm} ${avg} × ${ty}`, { c: 'x9' }) + T(bx, ry + 27, `最大 ${m2} × ${ty} = ${m2 * 4} B · 1.5 px = 1 B`, { c: 'm x9' });
    });
    vxm = lx + 3;
  }

  // auxiliary.idx
  const by = y1 + h1 + 26, h2 = pq ? 316 : st.bounds ? 176 : 100;
  let F = null;
  if (AUX) {
    const ridB = AUX.segs.find((g) => g.n === '_rowid')?.b ?? 0, ridRow = ridB / Math.max(tot, 1);
    s += vBox(by, h2, 'auxiliary.idx', `${int(AUX.size)} B`);
    s += vBand(by + 38, '02', 'on disk', '幅 = bytes', '');
    const S = vStrip(by + 50, AUX.size, auxSegs(AUX, st), off, { [sel]: 'psel' });
    s += S.s;
    const xr = S.mid.r?.[sel], xc = S.mid.c?.[sel], gy2 = y1 + h1 + 13;
    if (xc != null) {
      s += T(xc - 12, by + 92, `rows ${int(off[sel])}–${int(off[sel + 1] - 1)}`, { c: 'w x9', a: 'end' });
      if (!hn) {
        s += P([[C.cx[sel], C.bottom], [C.cx[sel], gy2], [xc, gy2], [xc, by + 47]], { c: 'lni' });
        if (xr != null) s += P([[xr, gy2], [xc, gy2]], { c: 'lni' }) + P([[xr, gy2], [xr, by + 47]], { c: 'lni' });
      } else if (vxm != null) {
        s += P([[vxm, ry + 14], [vxm, gy2], [xc, gy2], [xc, by + 47]], { c: 'lni' }) + T(xc + 8, gy2 + 4, '__vector_id = partition の中の何行目か', { c: 'm jp' });
      }
    }
    const addrY = (yy) => yy;
    let ay = null;
    if (pq) {
      // the partition's block enlarged: _rowid, then one run per sub-vector
      const m = st.num_sub_vectors, zy = by + 106, zx = 190, rb = sizes[sel] * ridRow, cb = sizes[sel] * m, zs = 600 / Math.max(rb + cb, 1), zr = rb * zs;
      if (xr != null) s += P([[xr, by + 79], [xr, zy]], { c: 'lni' });
      if (xc != null) s += P([[xc, by + 79], [xc, zy]], { c: 'lni' });
      s += T(8, zy + 9, `partition ${sel}`, { c: 'b' }) + T(8, zy + 23, `${int(sizes[sel])} rows の並び`, { c: 'm jp' });
      s += R(zx, zy, zr, 20, { c: 'psel', tip: `_rowid · ${int(sizes[sel])} rows · 1 行 約 ${ridRow.toFixed(1)} B(u64 を bitpacking)` }) + (zr > 120 ? T(zx + 5, zy + 14, `_rowid ≈ ${ridRow.toFixed(1)} B / row`, { c: 'w x9' }) : '');
      if (st.transposed) {
        const cw = (cb * zs) / m;
        for (let j = 0; j < m; j++) s += R(zx + zr + j * cw, zy, cw, 20, { c: j % 2 ? 'ix2' : 'ix1', tip: `sub-vector ${j} の code · ${int(sizes[sel])} 行 × u8 = ${int(sizes[sel])} B` }) + (cw > 14 ? T(zx + zr + (j + 0.5) * cw, zy + 14, j, { c: 'x9', a: 'middle' }) : '');
        s += T(zx, zy + 36, 'u64 を bitpacking', { c: 'm x9' }) + T(zx + zr, zy + 36, `__pq_code は sub-vector 0 … ${m - 1} の順に、それぞれ ${int(sizes[sel])} × u8 · transposed`, { c: 'm jp' });
      } else {
        s += R(zx + zr, zy, cb * zs, 20, { c: 'ix2', tip: `__pq_code · 行ごとに ${m} × u8` }) + T(zx + zr + 6, zy + 14, `__pq_code · 行ごとに ${m} × u8`, { c: 'w x9' });
      }
      // 03 one row
      const oy = by + 170, vx = 130, nb = st.nbits ?? 8, vb = dim * 4, sc = Math.min(1, 512 / Math.max(vb, 1)), bw = (vb * sc) / m, code = first?.code || [];
      s += vBand(oy, '03', 'one row', `partition ${sel} の 1 行目${first?.addr ? ` · row address (${first.addr[0]}, ${int(first.addr[1])})` : ''}`, `${int(vb)} B → ≈ ${f1(ridRow + m)} B`, '');
      const ra = oy + 12, rb2 = ra + 20, rc = rb2 + 24, rd = rc + 36, re = rd + 32;
      s += T(8, ra + 11, X.ix.col) + T(8, rb2 + 11, `− centroid ${sel}`) + T(8, rc + 12, 'codebook') + T(8, rc + 24, `${m} × ${2 ** nb} × ${dim / m} × f32`, { c: 'm x9' }) + T(8, rd + 13, '__pq_code') + T(8, re + 10, 'on disk');
      for (let j = 0; j < m; j++) {
        const x = vx + j * bw, cx = x + bw / 2;
        s += R(x, ra, bw, 14, { c: 'da', tip: `sub-vector ${j} · ${dim / m} × f32 = ${int(vb / m)} B` }) + R(x, rb2, bw, 14, { c: 'ix', tip: `sub-vector ${j} から centroid ${sel} の同じ部分を引いた残り` }) + P([[cx, rb2 + 14], [cx, rc]]);
        s += R(x + 2, rc, bw - 4, 26, { c: 'ix2', k: 'b-pq-codebook', tip: `codebook ${j} · ${2 ** nb} 本 × ${dim / m} × f32 = ${int(2 ** nb * (dim / m) * 4)} B` }) + (bw > 22 ? T(cx, rc + 17, 2 ** nb, { c: 'ixk x9', a: 'middle' }) : '');
        s += P([[cx, rc + 26], [cx, rd]]) + R(x + 2, rd, bw - 4, 18, { c: 'sk', tip: `code ${j} = ${code[j] ?? '–'} · codebook ${j} の ${2 ** nb} 本のうち、残りに近い 1 本の番号 · 拡大図` }) + (bw > 18 ? T(cx, rd + 13, code[j] ?? '–', { c: 'w x9', a: 'middle' }) : '');
      }
      const tx = vx + m * bw + 8;
      s += T(tx, ra + 11, `${dim} × f32 = ${int(vb)} B · ${sc < 1 ? `${f1(1 / sc)} B = 1 px` : '1 px = 1 B'}`, { c: 'dak' }) + T(tx, rb2 + 11, `引いた残りを ${m} 個に切る · 各 ${int(vb / m)} B`, { c: 'm jp' });
      s += T(tx, rc + 17, '近い 1 本の番号だけ残す', { c: 'm jp' }) + T(tx, rd + 13, `${m} × u${nb} · 破線は拡大`, { c: 'm jp' });
      s += R(vx, re, ridRow * sc, 12, { c: 'psel', tip: `_rowid · 約 ${ridRow.toFixed(1)} B` }) + R(vx + ridRow * sc, re, m * sc, 12, { c: 'ix2', tip: `__pq_code · ${m} B` }) + T(vx + (ridRow + m) * sc + 10, re + 10, `≈ ${ridRow.toFixed(1)} + ${m} B · ${sc < 1 ? `${f1(1 / sc)} B = 1 px` : '1 px = 1 B'} · ${X.ix.col} の 1 / ${Math.round(vb / (ridRow + m))}`);
      ay = re - 6;
      s += P([[vx + 330, re + 6], [AX, re + 6]], { c: 'lni' });
    } else if (st.bounds) {
      const oy = by + 112, ra = oy + 12, rb = ra + 22, sc = Math.min(4, 256 / Math.max(dim * 4, 1)), a = st.bounds.start, b = st.bounds.end, nbit = st.num_bits ?? 8;
      s += vBand(oy, '03', 'one row', `f32 を ${2 ** nbit} 段階に丸める${first?.addr ? ` · partition ${sel} の 1 行目 = row address (${first.addr[0]}, ${int(first.addr[1])})` : ''}`, `${int(dim * 4)} B → ≈ ${f1(ridRow + dim)} B`, '');
      s += T(8, ra + 11, X.ix.col) + T(8, rb + 11, 'on disk');
      for (let j = 0; j < dim; j++) s += R(130 + j * 4 * sc, ra, 4 * sc, 14, { c: 'da', tip: `次元 ${j} · f32 = 4 B` }) + R(130 + ridRow * sc + j * sc, rb, sc, 14, { c: j % 2 ? 'ix2' : 'ix1', tip: `次元 ${j} の code · u${nbit}${first?.code?.[j] != null ? ` = ${first.code[j]}` : ''}` });
      s += R(130, rb, ridRow * sc, 14, { c: 'psel', tip: `_rowid · 約 ${ridRow.toFixed(1)} B` });
      s += T(130 + dim * 4 * sc + 10, ra + 11, `${dim} × f32 = ${int(dim * 4)} B · ${sc} px = 1 B`, { c: 'dak' }) + T(130 + (ridRow + dim) * sc + 10, rb + 11, `_rowid ≈ ${ridRow.toFixed(1)} B + ${dim} × u${nbit}`);
      const qx = 560;
      s += P([[qx, rb + 7], [qx + 180, rb + 7]], { tip: `各次元を ${a.toFixed(3)} 〜 ${b.toFixed(3)} の範囲で ${2 ** nbit} 段階に丸める` }) + P([[qx, rb], [qx, rb + 14]]) + P([[qx + 180, rb], [qx + 180, rb + 14]]);
      s += T(qx - 6, rb + 11, a.toFixed(3), { c: 'x9', a: 'end' }) + T(qx + 186, rb + 11, b.toFixed(3), { c: 'x9' }) + T(qx + 90, rb + 2, `${2 ** nbit} steps = u${nbit}`, { c: 'm x9', a: 'middle' });
      ay = rb - 5;
      s += P([[qx + 232, rb + 7], [AX, rb + 7]], { c: 'lni' });
    }
    F = vFrag(X, { pf: G.pf?.[sel], part: sel, pfLabel: `in partition ${sel}`, ticks: first?.addr ? [{ f: first.addr[0], off: first.addr[1], tip: `row address (${first.addr[0]}, ${int(first.addr[1])})` }] : [] });
    if (ay != null) {
      s += addrPair(AX, addrY(ay), first?.addr);
      if (first?.addr && F.fy[first.addr[0]] != null) s += P([[AX + AW, ay + 12], [AX + AW + 10, ay + 12], [AX + AW + 10, F.fy[first.addr[0]]], [FX, F.fy[first.addr[0]]]], { c: 'lni' });
    }
  }
  F = F || vFrag(X, { pf: G.pf?.[sel], part: sel, pfLabel: `in partition ${sel}` });
  s += F.s;
  return { s, h: Math.max(by + h2 + 4, F.h), lanes: true, part: sel };
}

// A nearest step: why these partitions (rank), what was read, and where the rows came from.
function figIVFQuery(X, Rn, Q, stage, upto, np) {
  const G = X.fig, V = Rn.ivf, sizes = G.sizes || [], n = sizes.length, off = cum(sizes), hn = !!G.levels, st = G.storage || {};
  const order = V.order, probe = order.slice(0, np), now = stage === 1 ? 'vr' : 'vr0', later = stage === 2 ? 'vr' : 'ix1';
  const ixR = upto.filter((r) => /index\.idx$/.test(r.path)), auxR = upto.filter((r) => /auxiliary\.idx$/.test(r.path));
  const AUX = X.files['auxiliary.idx'], metric = (V.metric || 'l2').toUpperCase();
  let s = vHead(X, `read · index.idx ${bytes(sum(ixR.map((r) => r.len)))} · auxiliary.idx ${bytes(sum(auxR.map((r) => r.len)))}`);
  const ps = Q.nodes.map((nd) => nd.m.partitions_searched).find((x) => x != null), ic = Q.nodes.map((nd) => nd.m.index_comparisons).find((x) => x != null);

  // rank: distance to every centroid, nearest first
  const y1 = 24, BH = n > 32 ? 84 : 44, show = probe.slice(0, 3);
  const paths = hn ? show.map((p) => [p, V.paths?.[p]]).filter(([, P_]) => P_) : [];
  const pathH = paths.length ? 26 + (Math.max(...paths.map(([, P_]) => P_.upper.length)) + 1) * 36 + 30 : 0;
  const py = y1 + 62 + BH + 66, h1 = paths.length ? py - y1 + pathH + 14 : 62 + BH + 52;
  s += vBox(y1, h1, 'index.idx', `centroids を全部読む · partitions_ranked ${n}${ps != null ? ` · partitions_searched ${ps}` : ''}${ic != null ? ` · index_comparisons ${ic}` : ''}`);
  s += vBand(y1 + 38, '', 'rank', `query と centroid の ${metric} 距離 · 近い順 · 左の ${np} 本を探す`, show.map((p) => `p${p} ${fmtD(V.dist[p])}`).join(' · ') + (np > show.length ? ` ほか ${np - show.length}` : ''));
  const C = vColumns(y1 + 62, order.map((p) => V.dist[p]), {
    bh: BH, fmt: (v) => v.toFixed(1), cell: 'centroid', ids: order.map((p) => (n > 32 ? p : 'p' + p)), idAll: true,
    cls: (k) => (k < np ? now : 'ix'), cellCls: () => 'vr0', mark: (k) => k < np,
    label: (k, v) => (n <= 16 ? fmtD(v) : ''), labCls: (k) => (k < np ? 'w' : ''),
    tip: (k) => `partition ${order[k]} · ${metric} ${fmtD(V.dist[order[k]])} · ${int(sizes[order[k]])} rows · ${k + 1} 番目に近い`,
  });
  s += C.s;
  if (np < n) { const cut = (C.cx[np - 1] + C.cx[np]) / 2; s += P([[cut, y1 + 52], [cut, C.bottom + 14]], { c: 'lna' }) + T(cut + 6, y1 + 58, `nprobes = ${np}`, { c: 'w x9' }); }

  // HNSW: the way down each searched graph, worked out again from the stored graph and codes
  if (paths.length) {
    s += vBand(py - 12, '', 'path', 'partition ごとの graph を上の level から降りる · 箱 = 進んだ node と query までの距離', '再計算 · level 0 でたどった node は再現していない', 'm jp');
    paths.forEach(([p, P_], r) => {
      const bx = 8 + r * 262, got = (Rn.results.addrs || []).map((a, i) => ({ a, part: V.res?.[i] })).filter((x) => x.part === p);
      s += R(bx, py, 256, pathH, { c: 'ix0' }) + T(bx + 6, py + 15, `${r + 1}`, { c: 'm' }) + T(bx + 20, py + 15, `p${p}`, { c: 'b' }) + T(bx + 250, py + 15, `${fmtD(V.dist[p])} · ${int(sizes[p])} rows`, { c: 'x9', a: 'end' });
      const lv = [...P_.upper, { level: 0, hops: [P_.l0_enter], d: [P_.l0_d] }];
      let prev = null;
      lv.forEach((L, j) => {
        const y = py + 26 + j * 36, x0 = bx + 26;
        s += T(bx + 6, y + 16, `L${L.level}`, { c: 'm' });
        const fit = Math.min(L.hops.length, 5), hops = L.hops.slice(-fit), ds = L.d.slice(-fit);
        hops.forEach((id, k) => {
          const x = x0 + k * 46;
          s += R(x, y, 42, 26, { c: later, tip: `level ${L.level} · node ${id} · query まで ${fmtD(ds[k])}${L.cmp ? ` · この level で距離を ${L.cmp} 回計算` : ''}` }) + T(x + 21, y + 11, id, { c: 'w x9', a: 'middle' }) + T(x + 21, y + 22, fmtD(ds[k]), { c: 'x9', a: 'middle' });
          if (k) s += P([[x - 4, y + 13], [x, y + 13]], { c: 'lna' });
        });
        if (prev != null) s += P([[prev, y - 10], [prev, y - 5], [x0 + 21, y - 5], [x0 + 21, y]], { c: 'lna' });
        prev = x0 + (hops.length - 1) * 46 + 21;
        if (L.level === 0 && P_.best) {
          s += P([[x0 + 42, y + 13], [x0 + 50, y + 13]], { c: 'lna' }) + R(x0 + 50, y, 104, 26, { c: 'sk', tip: 'level 0 では neighbors を広くたどる。たどった node は lance の記録になく、再現していない' }) + T(x0 + 102, y + 11, 'neighbors を', { c: 'm jp x9', a: 'middle' }) + T(x0 + 102, y + 22, 'たどる', { c: 'm jp x9', a: 'middle' });
          s += P([[x0 + 154, y + 13], [x0 + 162, y + 13]], { c: 'lna' }) + R(x0 + 162, y, 42, 26, { c: later, tip: `partition の中で SQ の値の距離がいちばん近い node ${P_.best.node} · row address (${P_.best.addr[0]}, ${int(P_.best.addr[1])})` }) + T(x0 + 183, y + 11, P_.best.node, { c: 'w x9', a: 'middle' }) + T(x0 + 183, y + 22, fmtD(P_.best.d), { c: 'x9', a: 'middle' });
        }
      });
      s += T(bx + 6, py + pathH - 10, `top ${Rn.results.addrs.length} に ${got.length} 行`, { c: 'w jp' }) + T(bx + 250, py + pathH - 10, got.slice(0, 3).map((x) => `(${x.a[0]}, ${x.a[1]})`).join(' '), { c: 'x9', a: 'end' });
    });
  }

  // auxiliary.idx: the searched partitions' runs and the reads
  const by = y1 + h1 + 30, scanN = hn ? 0 : Math.min(np, 4), h2 = 104 + (scanN ? 24 + scanN * 28 : 0);
  if (AUX) {
    s += vBox(by, h2, 'auxiliary.idx', `${int(AUX.size)} B · 探した ${np} partitions の _rowid と code を読む`);
    const sc = Object.fromEntries(probe.map((p) => [p, later === 'ix1' ? 'vr0' : 'vr']));
    const S = vStrip(by + 50, AUX.size, auxSegs(AUX, st, false), off, sc);
    s += S.s;
    // rank → the partition's run; left out under HNSW, where the paths sit in between
    if (!paths.length) show.forEach((p, r) => { const gy = y1 + h1 + 7 + r * 6, xc = S.mid.c?.[p]; if (xc != null) s += P([[C.cx[r], C.bottom + 14], [C.cx[r], gy], [xc, gy], [xc, by + 47]], { c: 'lna' }); });
    for (const r of auxR) s += R(S.xs(r.off), by + 82, Math.max(S.xs(r.off + r.len) - S.xs(r.off), 2), 3, { c: 'vrn', tip: `read · offset ${int(r.off)} · ${int(r.len)} B` });
    s += T(8, by + 97, 'read', { c: 'm x9' });
    if (np <= 6) probe.forEach((p) => { if (S.mid.c?.[p] != null) s += T(S.mid.c[p], by + 97, `p${p} · ${int(sizes[p])}`, { c: 'w x9', a: 'middle' }); });
    if (scanN) {
      const sy = by + 128, bigP = Math.max(...probe.map((p) => sizes[p]), 1);
      s += vBand(sy, '', 'scan', '棒 = 比べた行数 · 右 = 結果に残った行', `${probe.slice(0, 6).map((p) => int(sizes[p])).join(' + ')}${np > 6 ? ' + …' : ''} = ${int(sum(probe.map((p) => sizes[p])))} rows`);
      probe.slice(0, scanN).forEach((p, r) => {
        // the rows that stayed come out of the next step
        const y = sy + 14 + r * 28, w = (sizes[p] / bigP) * 250, got = stage === 2 ? (Rn.results.addrs || []).map((a, i) => ({ a, part: V.res?.[i] })).filter((x) => x.part === p) : [];
        s += T(8, y + 14, `${r + 1}`, { c: 'm' }) + T(24, y + 14, `p${p}`, { c: 'w' }) + T(120, y + 14, fmtD(V.dist[p]), { a: 'end' });
        s += R(130, y + 2, w, 16, { c: later, tip: `partition ${p} の ${int(sizes[p])} 行と比べた` }) + T(130 + w + 6, y + 14, `${int(sizes[p])} rows`);
        if (stage === 2) s += P([[470, y + 10], [486, y + 10]], { c: got.length ? 'lna' : 'ln' });
        if (stage === 2 && !got.length) s += T(492, y + 14, '0 rows', { c: 'm' });
        got.slice(0, 3).forEach((x, j) => { s += R(492 + j * 100, y + 1, 94, 18, { c: later }) + T(492 + j * 100 + 47, y + 14, `(${x.a[0]}, ${x.a[1]})`, { c: 'w x9', a: 'middle' }); });
      });
    }
  }

  // results: row address, distance, where each came from
  const dataR = Q.reads.filter((r) => r.stage === 'query' && Q.files[r.file]?.kind === 'data' && Q.un.has(Q.files[r.file].fragment));
  const unRows = sum(X.frags.filter((f) => !f.indexed).map((f) => f.physical_rows)), unB = sum(dataR.map((r) => r.len));
  const ixAll = Q.reads.filter((r) => r.stage === 'query' && Q.files[r.file]?.kind === 'index' && Q.files[r.file].index === X.ix.name);
  const res = stage === 2 ? (Rn.results.addrs || []).slice(0, 8).map((a, i) => ({ a, d: Rn.results.dist?.[i], part: V.res?.[i] })) : [];
  const F = vFrag(X, { query: true, scan: stage === 2 && unRows ? `LanceScan · ${int(unRows)} rows · ${bytes(unB)} を全部読む` : '', ticks: res.map((x) => ({ f: x.a[0], off: x.a[1], label: x.part == null ? '' : int(x.a[1]), tip: `(${x.a[0]}, ${int(x.a[1])})` })) });
  s += F.s;
  if (res.length) {
    s += T(AX, 34, `result · ${metric}`, { c: 'm x9' });
    res.forEach((x, i) => {
      const y = 40 + i * 38, bx = AX + AW + 4 + i * 3.5;
      s += R(AX, y, AW, 30, { c: x.part == null ? 'vr0' : 'vr', tip: `(${x.a[0]}, ${int(x.a[1])}) · ${x.part == null ? 'index に入っていない fragment を全部読んで見つけた' : `partition ${x.part} から`}` }) + T(AX + 5, y + 12, `(${x.a[0]}, ${x.a[1]})`, { c: 'w x9' }) + T(AX + 5, y + 24, `${fmtD(x.d)} · ${x.part == null ? 'scan' : 'p' + x.part}`, { c: 'x9' });
      if (F.fy[x.a[0]] != null) s += P([[AX + AW, y + 15], [bx, y + 15], [bx, F.fy[x.a[0]]], [FX, F.fy[x.a[0]]]], { c: x.part == null ? 'ln' : 'lna' });
    });
    const ty = 40 + res.length * 38 + 10;
    s += T(AX, ty, 'index の道', { c: 'm jp' }) + T(AX, ty + 14, `${int(sum(probe.map((p) => sizes[p])))} rows`, { c: 'w x9' }) + T(AX, ty + 26, bytes(sum(ixAll.map((r) => r.len))), { c: 'w x9' });
    if (unRows) s += T(AX, ty + 46, 'unindexed の道', { c: 'm jp' }) + T(AX, ty + 60, `${int(unRows)} rows`, { c: 'w x9' }) + T(AX, ty + 72, bytes(unB), { c: 'w x9' });
  }
  return { s, h: Math.max(by + h2 + 4, F.h, res.length ? 40 + res.length * 38 + 90 : 0), lanes: true };
}

// ---------------------------------------------------------------- BTree
function figBTree(X, o) {
  const G = X.fig, pg = G.pages || [], n = pg.length, px0 = IX + 40, pw = IW - 48, pitch = pw / Math.max(n, 1), sel = o.sel || new Set();
  let s = dirBar(X, o), y = 54;
  s += fileBox(X, IX, y, IW, 84, 'page_lookup.lance', o);
  const nums = pg.every((p) => p.min !== '' && !isNaN(Number(p.min)) && !isNaN(Number(p.max)));
  const lo = nums ? Math.min(...pg.map((p) => Number(p.min))) : 0, hi = nums ? Math.max(...pg.map((p) => Number(p.max))) : 1;
  const kx = (v) => px0 + ((v - lo) / Math.max(hi - lo, 1)) * pw, cy = y + 50;
  s += T(IX + 8, y + 44, nums ? 'min – max · 幅 = 値の範囲' : 'min – max · 値が数でないので page ごとに同じ幅', { c: 'm' }) + T(IX + 8, cy + 11, X.ix.col, { c: 'm' });
  s += T(px0, cy + 28, pg[0]?.min ?? '', { c: 'm s' }) + T(px0 + pw, cy + 28, pg[n - 1]?.max ?? '', { c: 'm s', a: 'end' });
  const gy = y + 88, yB = gy + 38;
  pg.forEach((p, i) => {
    const a = nums ? kx(Number(p.min)) : px0 + i * pitch, b = nums ? kx(Number(p.max)) : px0 + (i + 1) * pitch - 2, cx = (a + b) / 2;
    const tx = px0 + i * pitch + (pitch - 2) / 2, my = gy + (i % 10) * 3;
    s += R(a, cy, Math.max(b - a, 1), 14, { c: 'ix', k: 'g' + i, s: sel.has(i) ? '1' : '', tip: `page_idx ${p.page} · min ${p.min} · max ${p.max} · null_count ${p.nulls}` });
    s += P([[cx, cy + 14], [cx, my], [tx, my], [tx, yB + 8]], { k: 'g' + i, s: sel.has(i) ? '2' : '' });
  });
  const fr = X.frags.length, hB = 8 + 40 + 22 + fr * 11 + 12 + 14 + 46;
  s += fileBox(X, IX, yB, IW, hB, 'page_data.lance', { ...o, bottom: true });
  const F = X.files['page_data.lance'], vB = F?.segs.find((g) => g.n === 'values')?.b ?? 1, iB = F?.segs.find((g) => g.n === 'ids')?.b ?? 1;
  const py = yB + 8, ph = 40, split = vB / (vB + iB), batch = G.batch || 4096;
  pg.forEach((p, i) => {
    const x = px0 + i * pitch, w = Math.max(pitch - 2, 1);
    s += R(x, py, w, ph, { c: 'ix', k: 'g' + i, s: sel.has(i) ? '2' : '', tip: `page ${p.page} · ${int(p.rows)} rows · values ${p.min}–${p.max} · 昇順 · ${fragTip(X, p.frags)}` });
    s += P([[x + w * split, py], [x + w * split, py + ph]], { tip: `values | ids · 仕切りの位置 = ファイル全体でのバイトの比 ${int(vB)} : ${int(iB)}` });
    (p.frags || []).forEach((c, f) => { if (c) s += R(x, py + ph + 22 + f * 11, Math.max((w * c) / batch, 1), 9, { c: 'ix2 nb', k: `f${X.frags[f].id} g${i}`, tip: `page ${p.page} · fragment ${X.frags[f].id} · ${int(c)} rows` }); });
  });
  s += T(IX + 8, py + 14, 'page', { c: 'm' }) + T(IX + 8, py + 27, int(batch), { c: 'm s' });
  X.frags.forEach((g, f) => { s += T(IX + 8, py + ph + 30 + f * 11, '#' + g.id, { c: 'm s', k: 'f' + g.id }); });
  const ry = py + ph + 22 + fr * 11 + 12, bx = px0 + 60;
  s += T(IX + 8, ry + 11, '1 row', { c: 'm' });
  s += R(bx, ry, 96, 14, { c: 'ix', tip: `values · ${esc(F?.layout.columns.find((c) => c.field === 'values')?.data_type ?? '')} · 圧縮前` }) + T(bx + 48, ry + 11, 'values', { a: 'middle', c: 's' });
  s += R(bx + 96, ry, 48, 14, { c: 'ix2', tip: 'ids の上位 32 bit = fragment の番号' }) + T(bx + 120, ry + 11, 'frag', { a: 'middle', c: 's' });
  s += R(bx + 144, ry, 48, 14, { c: 'ix2', tip: 'ids の下位 32 bit = 行の位置' }) + T(bx + 168, ry + 11, 'offset', { a: 'middle', c: 's' });
  s += T(bx + 200, ry + 11, 'ids u64 = row address', { c: 'm s' });
  return { s, h: yB + hB };
}

// ---------------------------------------------------------------- Bitmap / LabelList
function figBitmap(X, o) {
  const G = X.fig, rowsData = G.rows || [], isList = X.ix.type === 'LabelList', x0 = IX + 8, rh = 22, sel = o.sel || new Set();
  let s = dirBar(X, o), y = 54;
  const n = rowsData.length, boxH = 56 + n * rh + 70 + (isList ? 34 : 0);
  s += fileBox(X, IX, y, IW, boxH, 'bitmap_page_lookup.lance', o);
  const ry = y + 50, bx = x0 + 104, maxB = Math.max(...rowsData.map((r) => r.bytes), 1), sc = (IX + IW - 80 - bx) / maxB;
  s += T(x0, y + 44, `keys${G.total > n ? ` · ${n} / ${int(G.total)}` : ''}`, { c: 'm' }) + T(bx, y + 44, 'bitmaps · 幅 = バイト数 · 塗りの高さ = fragment の行に占める割合', { c: 'm' });
  rowsData.forEach((r, i) => {
    const yy = ry + i * rh, on = sel.has(i);
    s += R(x0, yy, 96, 16, { c: 'ix', k: 'key' + i, s: on ? '1' : '', tip: `key "${r.key}"` }) + T(x0 + 6, yy + 12, String(r.key).slice(0, 13), { c: 'w' });
    let x = bx + 4 * sc;
    for (const g of r.frags) {
      const fr = X.frags.find((v) => v.id === g.frag), live = fr?.live || 1, card = g.card ?? live;
      const w = Math.max((8 + g.bytes) * sc, 1.5), share = Math.min(card / live, 1);
      const kind = g.card == null ? 'fragment 全体' : g.card > 4096 ? 'bitmap container(65,536 bit = 8,192 B)を含む' : `array container(${int(g.card)} × u16)`;
      s += R(x, yy, w, 16, { c: 'ix', k: `f${g.frag} key${i}`, s: on ? '2' : '', tip: `"${r.key}" · fragment ${g.frag} · ${int(card)} rows(${(share * 100).toFixed(1)}%)· ${int(g.bytes)} B · ${kind}` });
      if (w > 3) s += R(x, yy + 16 * (1 - share), w, 16 * share, { c: 'ix2 nb', k: `f${g.frag}`, pe: true });
      x += w;
    }
    s += T(x + 6, yy + 12, `${int(r.bytes)} B`, { c: 's' });
  });
  // one bitmap value, to scale
  const ex = rowsData[[...sel][0] ?? 0], g0 = ex?.frags.find((g) => g.bytes);
  let ey = ry + n * rh + 14;
  if (g0) {
    const ex0 = IX + 8 + 150, esc_ = (IW - 16 - 150) / Math.max(g0.bytes + 8, 8300), dense = g0.card > 4096;
    s += T(IX + 8, ey + 11, `"${ex.key}" · #${g0.frag}`, { c: 'm' }) + T(IX + 8, ey + 24, `${int(g0.bytes)} B`, { c: 'm s' });
    s += R(ex0, ey, 4, 14, { c: 'sk', tip: 'frag u32 = 4 B · 幅は実寸より広い' }) + R(ex0 + 4, ey, 4, 14, { c: 'sk', tip: 'size u32 = 4 B · 幅は実寸より広い' });
    s += R(ex0 + 8, ey, g0.bytes * esc_, 14, { c: 'ix', tip: `roaring bitmap · ${int(g0.bytes)} B · 実寸` });
    const inner = dense ? 8192 : g0.card * 2;
    s += R(ex0 + 8 + Math.max(g0.bytes - inner, 0) * esc_, ey + 20, Math.min(inner, g0.bytes) * esc_, 14, { c: 'sk', tip: dense ? `bitmap container: 65,536 bit = 8,192 B · ${int(g0.card)} bit が立つ · サイズからの推定` : `array container: ${int(g0.card)} × u16 = ${int(inner)} B · サイズからの推定` });
    s += T(ex0 + 14 + Math.max(g0.bytes - inner, 0) * esc_, ey + 31, dense ? `65,536 bit · ${int(g0.card)} が 1` : `${int(g0.card)} × u16(下位 16 bit)`, { c: 's' });
    ey += 48;
  }
  if (isList) {
    const total = sum(rowsData.flatMap((r) => r.frags.map((g) => g.card ?? 0))), rows = X.info.rows_indexed, ex0 = IX + 8 + 150, rsc = (IW - 16 - 150) / Math.max(total, rows, 1);
    s += T(IX + 8, ey + 11, 'rows / Σ bitmaps', { c: 'm' });
    s += R(ex0, ey, rows * rsc, 6, { c: 'da', tip: `index に入っている行 ${int(rows)}` }) + R(ex0, ey + 8, total * rsc, 6, { c: 'ix2', tip: `全 bitmap の行数の合計 ${int(total)}。1 行が平均 ${(total / Math.max(rows, 1)).toFixed(2)} 個の bitmap に入る` });
  }
  return { s, h: y + boxH };
}

// ---------------------------------------------------------------- Inverted (FTS)
function figFTS(X, o) {
  const G = X.fig, toks = G.tokens || [], n = toks.length, rh = 15, sel = o.sel || new Set();
  let s = dirBar(X, o), y = 54;
  const H = 56 + Math.max(n, 4) * rh + 8, ty = y + 50;
  s += fileBox(X, IX, y, 180, H, 'part_0_tokens.lance', o);
  s += T(IX + 8, y + 44, `FST ${int(G.fst_bytes)} B → token id`, { c: 'm' });
  toks.forEach((t, i) => {
    s += R(IX + 8, ty + i * rh, 164, 13, { c: 'bx', k: 't' + i, s: sel.has(i) ? '1' : '', tip: `token "${t.token}" → id ${t.id}。FST は ${int(G.fst_bytes)} B の 1 つの塊で、箱は論理的な並び` });
    s += T(IX + 14, ty + i * rh + 10, String(t.token ?? '?').slice(0, 20), { c: 'w s' }) + T(IX + 166, ty + i * rh + 10, t.id, { a: 'end', c: 'm s' });
  });
  const vx = IX + 190, vw = 410;
  s += fileBox(X, vx, y, vw, H, 'part_0_invert.lance', o);
  const maxP = Math.max(...toks.map((t) => t.pbytes || 0), 1), sc = 260 / maxP, bx = vx + 8, ixp = bx + 270;
  s += T(bx, y + 44, `_posting${G.ntokens > n ? ` · ${n} / ${int(G.ntokens)} tokens` : ''}`, { c: 'm' }) + T(ixp, y + 44, '_impacts', { c: 'm' }) + T(vx + vw - 8, y + 44, '_length', { c: 'm', a: 'end' });
  toks.forEach((t, i) => {
    const yy = ty + i * rh, w = (t.pbytes || 0) * sc, on = sel.has(i);
    s += R(bx, yy, w, 13, { c: 'ix', k: 't' + i, s: on ? '2' : '', tip: `"${t.token}" · ${int(t.len)} docs · ${t.blocks} blocks · ${int(t.pbytes)} B · max_score ${t.max}` });
    s += R(ixp, yy, (t.ibytes || 0) * sc, 13, { c: 'ix2', k: 't' + i, s: on ? '2' : '', tip: `"${t.token}" · _impacts ${int(t.ibytes)} B · block ごとの最大スコアで、読み飛ばしに使う` });
    s += T(vx + vw - 8, yy + 10, int(t.len), { a: 'end', c: 's' });
  });
  const dx = IX + 610, dw = 190;
  s += fileBox(X, dx, y, dw, H, 'part_0_docs.lance', o);
  s += T(dx + 8, y + 44, 'doc id → _rowid', { c: 'm' });
  const sh = Math.max(n, 4) * rh - 2, docs = G.docs || 1;
  let dy = ty, doc = 0;
  (G.runs || []).forEach(([f, c], j) => {
    const h = (c / docs) * sh;
    s += R(dx + 50, dy, dw - 58, h, { c: j % 2 ? 'ix2' : 'ix', k: 'f' + f, tip: `doc id ${int(doc)}–${int(doc + c - 1)} · fragment ${f} · ${int(c)} docs` });
    if (h > 12) s += T(dx + 56, dy + 11, '#' + f, { c: 's' });
    dy += h; doc += c;
  });
  s += T(dx + 44, ty + 10, '0', { c: 'm s', a: 'end' }) + T(dx + 44, ty + sh, int(docs - 1), { c: 'm s', a: 'end' });
  y += H + 10;
  const prm = X.stats?.indices?.[0]?.params || {}, bs = prm.block_size ?? 128;
  s += R(IX, y, IW, 60, { c: 'file' });
  const t0 = toks[[...sel][0] ?? 0], avg = t0?.blocks ? Math.round(t0.pbytes / t0.blocks) : 0, px = IX + 198;
  s += T(IX + 8, y + 16, `1 block = ${bs} docs`, { c: 'm' }) + T(IX + 8, y + 30, `≈ ${avg} B`, { c: 'm s' });
  s += R(px, y + 8, 256, 14, { c: 'sk', tip: `doc id × ${bs} · 差分を bitpacking · block の中の割り当ては模式 · "${t0?.token}" は 1 block 平均 ${avg} B` }) + T(px + 6, y + 19, `doc id × ${bs}`, { c: 's' });
  s += R(px + 256, y + 8, 256, 14, { c: 'sk', tip: `出現回数 × ${bs} · block の中の割り当ては模式` }) + T(px + 262, y + 19, `freq × ${bs}`, { c: 's' });
  const flags = ['lower_case', 'stem', 'remove_stop_words'].map((k) => `${k} ${prm[k]}`).join(' · ');
  s += T(IX + 8, y + 50, `${G.parts ?? 1} partition${G.parts > 1 ? 's · part_0 を表示' : ''}`, { c: 'w' }) + T(px, y + 50, `tokenizer ${prm.base_tokenizer ?? '?'} · ${flags}`, { c: 'm s' });
  return { s, h: y + 60 };
}

const FIG = { IVF_PQ: figIVF, IVF_HNSW_SQ: figIVF, IVF_SQ: figIVF, IVF_FLAT: figIVF, IVF_HNSW_PQ: figIVF, IVF_HNSW_FLAT: figIVF, BTree: figBTree, Bitmap: figBitmap, LabelList: figBitmap, Inverted: figFTS };
const HELP = {
  IVF: 'ベクトルを partition に分け、partition ごとに行を並べて持つ。index.idx は各 partition の重心(centroids)を global buffer に持ち、auxiliary.idx が、縮めたベクトルの符号と row address を partition の順に持つ。柱の高さは partition の行数で、色の段は fragment ごとの内訳。',
  HNSW: 'partition ごとに HNSW のグラフを持つ。index.idx の 1 行が 1 ノードで、partition ごとに level 0 から順に並ぶ。auxiliary.idx は、各次元を丸めたベクトルの符号と row address を持つ。',
  BTree: '値の順に並べた値と row address の組を page に切り、各 page の最小値と最大値を page_lookup に持つ。木はメモリ上で作る。',
  Bitmap: '値ごとに 1 行。row address の集合を、fragment ごとの roaring bitmap にして 1 つのバイナリに詰める。',
  LabelList: 'リストの要素ごとに 1 行。作りは Bitmap と同じで、1 つの行が複数の bitmap に入る。',
  Inverted: '語を番号に変える FST、語ごとの文書リスト、文書番号から row address への表の 3 つ。文書リストは block に分かれる。',
};
const helpOf = (t) => HELP[t] ?? (t.includes('HNSW') ? HELP.HNSW : t.startsWith('IVF') ? HELP.IVF : '');

// Hover: every box that shares a key (partition, fragment, page, token) lights up.
function hoverKeys(root) {
  root.addEventListener('mouseover', (e) => {
    root.querySelectorAll('.hl').forEach((el) => el.classList.remove('hl'));
    const k = e.target.closest?.('[data-k]');
    if (!k) return;
    const keys = k.dataset.k.split(' ');
    k.ownerSVGElement?.querySelectorAll('[data-k]').forEach((el) => { if (el.dataset.k.split(' ').some((v) => keys.includes(v))) el.classList.add('hl'); });
  });
}

function setStage(n, svg) {
  if (!svg) return;
  svg.classList.toggle('stepping', n > 0);
  svg.querySelectorAll('[data-s]').forEach((el) => {
    const st = el.dataset.s.split(' ').map(Number), first = Math.min(...st);
    el.classList.toggle('now', n > 0 && st.includes(n));
    el.classList.toggle('done', n > 0 && !st.includes(n) && first < n);
  });
}

// ---------------------------------------------------------------- Index Structure
export async function indexStructure({ ds, params, name, dsApi, to, raw }) {
  const v = params.get('v');
  const o = await dsApi(ds, '', { version: v });
  if (!o.indices.length) throw new Error(`v${o.version} には index がありません`);
  const ixName = name || o.indices[0].name;
  const D = await dsApi(ds, `/indices/${encodeURIComponent(ixName)}`, { version: v });
  const X = model(D), ix = X.ix;
  const fn = FIG[ix.type];
  const part = params.get('p') == null ? null : Number(params.get('p'));
  const draw = (o) => {
    const fig = fn ? fn(X, o) : { s: T(IX + 8, TOP + 34, `${ix.type} の図はまだない`), h: 110 };
    if (fig.lanes) return { s: fig.s, h: fig.h + 6 };
    const fr = fragLane(X);
    return { s: fig.s + addrLane([]) + fr.s, h: Math.max(fig.h, fr.h) + 6 };
  };
  const first = draw({ part });
  const sizeOf = (i) => i.bytes;
  const un = X.info.unindexed_fragments;
  const cover = `${X.info.fragments.length} / ${X.frags.length} fragments${un.length ? ` · <span class="warn" data-tip="${esc(`fragment ${un.join(', ')} は index に入っていないので、検索ではカラム全体を読む`)}">unindexed ${un.map((f) => `#${f}`).join(' ')}</span>` : ''}`;
  const totalFiles = sum(o.indices.map((i) => i.files)), totalBytes = sum(o.indices.map(sizeOf));
  const word = { BTree: ' page や', Bitmap: '値や', LabelList: '値や', Inverted: '語や' }[ix.type] ?? ' partition や';
  const html = `
  <div class="row"><h1>Index Structure</h1><span class="lbl">${esc(ds)} · v${o.version} · ${o.indices.length} indices · ${int(totalFiles)} files · ${int(totalBytes)} B</span></div>
  <div class="row" style="gap:12px"><span class="lbl">index</span><span>${o.indices.map((i) => `<a class="pk${i.name === ixName ? ' on' : ''}" href="${to('index', i.name)}">${esc(i.name)}<small>${esc(i.index_type)}</small></a>`).join('')}</span></div>
  <section class="sec">
    <div class="sh"><h2>${esc(ix.name)}</h2><span class="pill acc">${esc(ix.type)}</span><span class="pill">${esc(ix.col)}</span>
      <span class="lbl">_indices/${esc(ix.uuid)}/ · ${ix.files.length} files · ${int(D.info.bytes)} B · built on v${ix.made} · ${cover}</span>
      <button type="button" class="q">?<span class="tt" style="left:auto;right:0">${esc(helpOf(ix.type))}<br><br>左が index file、中央が row address、右が fragment の data file。index file は作成後に書き換えられない。箱にカーソルを載せると、同じ${word}同じ fragment の箱が白くなる。</span></button>
      <span style="flex:1"></span><a class="pill" href="${to('query', '', { q: exampleQuery(ix, X) })}">Query</a>
    </div>
    <div class="sb"><svg id="fig" class="fig" viewBox="0 0 ${W} ${first.h}" role="img" aria-label="${esc(ix.type)} の構造">${first.s}</svg></div>
  </section>
  <div class="keys">${key('ix', 'index file · 実寸')}${key('da', 'data file')}${key('sk', '破線 = 模式 · 実寸ではないか、推定')}${key('frag un', 'unindexed')}<span><svg width="10" height="10"><rect width="4" height="10" class="de"/></svg>deleted rows</span></div>
  ${raw(D)}`;
  // A partition is picked by clicking its bar, centroid or run; the URL keeps it.
  const after = () => {
    const svg = document.getElementById('fig');
    hoverKeys(svg);
    svg.addEventListener('click', (e) => {
      const t = e.target.closest?.('[data-p]');
      if (!t) return;
      const p = Number(t.dataset.p), f = draw({ part: p });
      svg.innerHTML = f.s;
      svg.setAttribute('viewBox', `0 0 ${W} ${f.h}`);
      history.replaceState(null, '', to('index', ixName, { p }));
    });
  };
  return { html, trail: [['Indices', to('idx')], [ixName, to('index', ixName)]], after };
}

// A query that uses the index, for the link to the Query view.
function exampleQuery(ix, X) {
  const c = ix.col;
  if (ix.type.startsWith('IVF')) return `nearest(${c}, row(id = 1), k = 5)`;
  if (ix.type === 'Inverted') return `${c} MATCH '${X.fig.tokens?.[0]?.token ?? 'a'}' LIMIT 5`;
  if (ix.type === 'Bitmap') return `${c} = '${X.fig.rows?.[0]?.key ?? ''}'`;
  if (ix.type === 'LabelList') return `array_has_any(${c}, ['${X.fig.rows?.[0]?.key ?? ''}'])`;
  if (ix.type === 'BTree') return `${c} = ${X.fig.pages?.[0]?.min ?? 1}`;
  return '';
}

// ---------------------------------------------------------------- Query
const QUERY_CACHE = new Map(), INDEX_CACHE = new Map();
// Examples per sample table; others get the demo ones.
const EXAMPLES_BY_DS = {
  'jqara.lance': ["nearest(vec, text('日本で一番高い山は？'), k = 10)", "nearest(vec, text('夏目漱石の代表作は何？'), k = 10)",
    "nearest(vec, text('光合成で植物が作り出す気体は？'), k = 10, nprobes = 4)",
    "hybrid(vec, text, '日本で一番高い山は？', k = 10)", "hybrid(vec, text, '夏目漱石の代表作は何？', k = 10)", "text MATCH '富士山' LIMIT 10", "title = '富士山'"],
};
const QUERY_EXAMPLES = ['id = 60000', "category = 'cat_6' AND price > 10", "text MATCH 'compact' LIMIT 5",
  'nearest(embedding, row(id = 60000), k = 5, nprobes = 3)', 'nearest(vec_small, row(id = 60000), k = 5, nprobes = 2)', "array_has_any(tags, ['rare'])", 'price > 99'];
const historyKey = (ds) => `yarimochi.history.${ds}`;
const loadHistory = (ds) => { try { return JSON.parse(sessionStorage.getItem(historyKey(ds)) || '[]'); } catch { return []; } };
const tidy = (t) => String(t).replace(/Some\(([^()]*)\)/g, '$1').replace(/Int64\((-?\d+)\)/g, '$1').replace(/Float64\(([^()]*)\)/g, '$1').replace(/Utf8\("([^"]*)"\)/g, "'$1'").replace(/@\d+/g, '');
const KCOL = { data: 'var(--data)', index: 'var(--index)', manifest: 'var(--manifest)', deletion: 'var(--deletion)', other: 'var(--other)' };

// The run, in the shape the figure draws: nodes in plan order (pre-order, with depth),
// reads with the step they belong to, and the files in the order they are listed.
function runModel(Rn, overview) {
  const nodes = [...Rn.plan].sort((a, b) => a.id - b.id).map((n) => ({ ...n, d: n.depth, m: Object.fromEntries(n.metrics) }));
  const reads = Rn.reads.map((r) => ({ ...r, off: r.start ?? 0, len: r.start == null ? 0 : r.end - r.start, sid: r.stage === 'open' ? -1 : r.stage === 'prep' ? -2 : r.node ?? -3 }));
  const ix = overview.indices.find((i) => i.name === Rn.index) || null;
  return { R: Rn, nodes, reads, files: Rn.files, ix, un: new Set(ix ? ix.unindexed_fragments : []) };
}
function stepsOf(Q) {
  const N = Q.nodes, kids = N.map(() => []), out = [];
  N.forEach((nd, i) => { for (let j = i - 1; j >= 0; j--) if (N[j].d < nd.d) { kids[j].push(i); break; } });
  out.push({ id: -1, name: 'open' });
  if (Q.reads.some((r) => r.sid === -2) || Q.R.embed) out.push({ id: -2, name: 'prep' });
  const roots = N.map((n, i) => i).filter((i) => N[i].parent == null);
  const walk = (i) => { kids[i].forEach(walk); out.push({ id: i, name: N[i].name }); };
  roots.forEach(walk);
  if (Q.reads.some((r) => r.sid === -3)) out.push({ id: -3, name: 'unassigned' });
  return out;
}
// The plan as a tree, root on top, after DataFusion's EXPLAIN FORMAT tree. A box holds the
// step and name, the main args, the main metrics with the reads IOTracker recorded for the
// node, and the node's own time. Steps outside the plan (open, prep) are dashed boxes on the left.
const TQ = { bw: 250, gx: 22, gy: 30, side: 150, top: 24 };

// What each operator is, in a sentence or two. describe() below says what this one did.
const NOTE = {
  LanceScan: 'fragment の data file から、指定したカラムを全行読む。vector の検索では、index に入っていない fragment をここで全部読む。',
  LanceRead: 'data file からカラムを読む。filter があれば、下の index が返した行の集合で読む範囲を絞る。source=stream(_rowid) のときは、下から渡された行 ID の行だけを読みに行く。',
  ScalarIndexQuery: 'スカラーの index(BTree、Bitmap、LabelList)を引き、条件に合う行の集合を返す。data file はまだ読まない。',
  MaterializeIndex: 'スカラーの index の結果から、条件に合う行の row address を作る。',
  ANNIvfPartition: 'IVF の centroid と query の vector の距離を比べ、近い順に探す partition を選ぶ(nprobes 個)。partitions_ranked は比べた centroid の数。',
  ANNSubIndex: '選ばれた partition の中を、index に入っている符号(PQ や SQ)で探し、近い行を k 個返す。index_comparisons は距離を計算した行の数。',
  KNNVectorDistance: '行の vector と query の vector の距離を計算し、_distance の列を足す。index の結果と全件比較の結果を合わせたあとにも、正確な距離で計算し直す。',
  MatchQuery: '全文検索の index(inverted)を引き、token を含む行にスコアを付けて返す。',
  FlatMatchQuery: 'index に入っていない fragment の行を、その場で token に分けて照合し、スコアを付ける。',
  SortExec: '行を並べ替える。TopK(fetch=k) のときは、全体を並べずに上位 k 行だけを持ち続ける。',
  SortPreservingMergeExec: '並び順を保ったまま、並列に流れてきた複数の partition を 1 本にまとめる。',
  FilterExec: '条件に合う行だけを上に渡す。selectivity は通した行の割合。',
  ProjectionExec: '上に渡すカラムを選び、名前を付け直す。行数は変わらない。',
  RepartitionExec: '行を並列処理のための partition に配り直す。行数は変わらない。',
  CoalescePartitionsExec: '並列に流れてきた partition を、順序を気にせず 1 本にまとめる。',
  CoalesceBatchesExec: '小さな batch をまとめて大きな batch にする。',
  UnionExec: '複数の入力の行を、そのまま続けて 1 つにする。',
  GlobalLimitExec: '先頭から skip 行を飛ばし、fetch 行だけを上に渡す。',
  RRF: 'ベクトル検索と全文検索の結果を、yarimochi が 1 つにまとめる(Reciprocal Rank Fusion。LanceDB の既定の reranker と同じ)。各行に、それぞれの検索での順位 r から 1/(60 + r) を足し、大きい順に並べる。lance の演算子ではないので、時間と読み取りの記録はない。',
};
const OUTSIDE = {
  open: 'dataset を開き、manifest を読む。plan の外。',
  prep: 'query の vector を用意する。row(…) なら条件に合う行を探して vector を読み、text(…) なら文章を埋め込みにする。plan の外。',
  unassigned: 'どの演算子の読み取りか決められなかった読み取り。',
};

// Durations as lance prints them (1ns, 45.67µs, 69.552ms, 1.2s), in ms.
const durMs = (s) => { const m = String(s ?? '').match(/^([\d.]+)\s*(ns|µs|us|ms|s)$/); return m ? parseFloat(m[1]) * { ns: 1e-6, 'µs': 1e-3, us: 1e-3, ms: 1, s: 1e3 }[m[2]] : null; };
const fmtMs = (v) => (v == null ? '–' : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : v >= 1 ? `${v.toFixed(1)} ms` : `${(v * 1000).toFixed(0)} µs`);
// `elapsed` in the args is wall time from start to end of the node, the nodes below included.
const elapsedMs = (nd) => durMs(nd.args.match(/(?:^|, )elapsed=([\d.]+(?:ns|µs|us|ms|s))/)?.[1]);
// A node's own time: its elapsed minus its longest child's. The nodes run as a pipeline,
// so this is an estimate (drawn dashed). Unknown if the node or any child has no elapsed.
function selfTimes(Q) {
  return Q.nodes.map((nd) => {
    const e = elapsedMs(nd);
    const kids = Q.nodes.filter((c) => c.parent === nd.id).map(elapsedMs);
    return e == null || kids.some((v) => v == null) ? null : Math.max(0, e - (kids.length ? Math.max(...kids) : 0));
  });
}
// Wall time of the whole plan: the root's elapsed. A hybrid's RRF root has none;
// its two searches run one after the other, so their sum.
function wholeMs(Q) {
  const root = Q.nodes.find((n) => n.parent == null) ?? Q.nodes[0];
  const e = root && elapsedMs(root);
  if (e != null || !root) return e;
  const kids = Q.nodes.filter((n) => n.parent === root.id).map(elapsedMs);
  return kids.length && kids.every((v) => v != null) ? sum(kids) : null;
}
// Top-level args, split at commas outside brackets, without elapsed.
function splitArgs(a) {
  const out = []; let d = 0, cur = '';
  for (const c of a) {
    if ('([{'.includes(c)) d++;
    if (')]}'.includes(c)) d--;
    if (c === ',' && d === 0) { out.push(cur.trim()); cur = ''; } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter((x) => !x.startsWith('elapsed='));
}
const KEEP_ARGS = ['projection', 'query', 'name', 'k', 'metric', 'minimum_nprobes', 'maximum_nprobes', 'source', 'num_fragments', 'fetch', 'expr', 'partitioning', 'column', 'full_filter'];
const boxArgs = (nd) => splitArgs(nd.args).filter((x) => KEEP_ARGS.includes(x.split('=')[0]) || !x.includes('='))
  .map((x) => tidy(x.replace(/FieldMetadata \{[^}]*\}\s*\}/g, '')).replace(/ NULLS LAST/g, '').replace(/ ASC/g, '↑').replace(/ DESC/g, '↓').replace(/\s+/g, ' ')).slice(0, 2);
const KEEP_M = ['bytes_read', 'iops', 'rows_scanned', 'fragments_scanned', 'index_comparisons', 'partitions_searched', 'partitions_ranked', 'selectivity'];
const boxMetrics = (nd) => KEEP_M.map((k) => [k, nd.m[k]]).filter(([k, v]) => v != null && v !== '0' && !(k === 'selectivity' && String(v).startsWith('100%'))).slice(0, 3);
const cut = (s, w) => (s.length > w ? `${s.slice(0, w - 1)}…` : s);
// Bytes the reads cover, each byte once per file.
function uniqLen(rs) {
  const per = new Map();
  for (const r of rs) if (r.start != null) { if (!per.has(r.file)) per.set(r.file, []); per.get(r.file).push([r.off, r.off + r.len]); }
  let total = 0;
  for (const iv of per.values()) {
    iv.sort((a, b) => a[0] - b[0]);
    let [s, e] = iv[0];
    for (const [a, b] of iv.slice(1)) { if (a > e) { total += e - s; [s, e] = [a, b]; } else e = Math.max(e, b); }
    total += e - s;
  }
  return total;
}

function treeLayout(Q, ST) {
  const N = Q.nodes, kids = N.map(() => []), reads = N.map(() => []);
  N.forEach((nd, i) => { if (nd.parent != null) kids[N.findIndex((m) => m.id === nd.parent)].push(i); });
  Q.reads.forEach((r) => { if (r.sid >= 0) reads[r.sid].push(r); });
  const height = (i) => 26 + Math.max(1, boxArgs(N[i]).length) * 14 + 8 + (boxMetrics(N[i]).length ? 14 : 0) + (reads[i].length ? 14 : 0) + 28;
  const width = (i) => (kids[i].length ? sum(kids[i].map(width)) : 1);
  const pos = [];
  const place = (i, col, y) => {
    pos[i] = { x: TQ.side + (col + (width(i) - 1) / 2) * (TQ.bw + TQ.gx), y, h: height(i) };
    let c = col;
    for (const k of kids[i]) { place(k, c, y + pos[i].h + TQ.gy); c += width(k); }
  };
  let col = 0;
  N.forEach((nd, i) => { if (nd.parent == null) { place(i, col, TQ.top); col += width(i); } });
  const out = ST.filter((t) => t.id < 0);
  const hgt = Math.max(TQ.top + out.length * 30, ...pos.map((p) => p.y + p.h)) + 12;
  return { pos, kids, reads, out, w: TQ.side + Math.max(1, col) * (TQ.bw + TQ.gx), h: hgt };
}
function treeSvg(Q, ST, L, own) {
  const N = Q.nodes, stepOf = (id) => ST.findIndex((t) => t.id === id), whole = wholeMs(Q);
  let s = T(0, 12, 'plan の外', { c: 'm' }) + T(TQ.side, 12, 'plan · root が上 · 番号 = step(データの流れ順) · 線の横は子が渡した行数', { c: 'm' });
  L.out.forEach((t, j) => {
    const y = TQ.top + j * 30, k = stepOf(t.id);
    s += `<g class="qn out" data-n="${k}" data-tip="${esc(OUTSIDE[t.name] ?? '')}">${R(0, y, TQ.side - 22, 22, { c: 'qbox dsh' })}${T(8, y + 15, k + 1, { c: 'm s' })}${T(28, y + 15, t.name, { c: 'w' })}</g>`;
  });
  N.forEach((nd, i) => {
    if (nd.parent == null) return;
    const c = L.pos[i], p = L.pos[N.findIndex((m) => m.id === nd.parent)], cx = c.x + TQ.bw / 2, px = p.x + TQ.bw / 2, py = p.y + p.h, my = (c.y + py) / 2;
    s += `<path class="ln qe" data-e="${i}" d="M${f1(cx)} ${f1(c.y)} V${f1(my)} H${f1(px)} V${f1(py)}"/>`;
    if (nd.m.output_rows != null) s += T(cx + 6, c.y - 5, `${nd.m.output_rows} rows`, { c: 'm s' });
  });
  N.forEach((nd, i) => {
    const { x, y, h } = L.pos[i], k = stepOf(i), rs = L.reads[i];
    const kinds = new Set(rs.map((r) => Q.files[r.file].kind));
    const kind = kinds.has('index') ? 'index' : kinds.has('data') ? 'data' : '';
    let b = R(x, y, TQ.bw, h, { c: nd.name === 'RRF' ? 'qbox dsh' : 'qbox' }) + (kind ? R(x, y, 3, h, { c: `qk-${kind}` }) : '')
      + T(x + 10, y + 17, k + 1, { c: 'm s' }) + T(x + 32, y + 17, nd.name, { c: 'b' })
      + P([[x + 1, y + 25], [x + TQ.bw - 1, y + 25]], { c: 'qsep' });
    let ty = y + 39;
    const a = boxArgs(nd);
    for (const line of (a.length ? a : ['–'])) { b += T(x + 10, ty, cut(line, 36)); ty += 14; }
    const m = boxMetrics(nd);
    ty += 4;
    if (m.length) { b += T(x + 10, ty, cut(m.map(([mk, v]) => `${mk.replace('_scanned', '').replace('index_', '').replace('partitions_', 'parts_')} ${v}`).join(' · '), 36), { c: 'qm' }); ty += 14; }
    if (rs.length) { const nf = new Set(rs.map((r) => r.file)).size; b += T(x + 10, ty, `read ${nf} file${nf > 1 ? 's' : ''} · ${bytes(uniqLen(rs))} · ${rs.length} req`, { c: 'qm' }); }
    // own time against the whole query; dashed track because it is an estimate
    const t = own[i], by = y + h - 17, tw = (TQ.bw - 20) * 0.55;
    b += P([[x + 1, by - 5], [x + TQ.bw - 1, by - 5]], { c: 'qsep' });
    if (t != null && whole) {
      b += R(x + 10, by + 1, tw, 8, { c: 'qtt' }) + R(x + 10, by + 1, Math.max(t > 0 ? 1 : 0, (tw * t) / whole), 8, { c: 'qtf' })
        + T(x + TQ.bw - 10, by + 9, `${fmtMs(t)} · ${Math.round((100 * t) / whole)}%`, { a: 'end', c: t / whole >= 0.2 ? 'w' : '' });
    } else if (elapsedMs(nd) != null) b += T(x + 10, by + 9, `elapsed ${fmtMs(elapsedMs(nd))} · 下の演算子の時間は記録なし`, { c: 'm' });
    else b += T(x + 10, by + 9, nd.name === 'RRF' ? 'yarimochi が計算 · lance の外' : '時間の記録なし', { c: 'm' });
    s += `<g class="qn" data-n="${k}">${b}</g>`;
  });
  return `<svg id="plan" class="fig qtree" width="${f1(L.w)}" viewBox="0 0 ${f1(L.w)} ${f1(L.h)}" role="img" aria-label="plan の木">${s}</svg>`;
}


// What each plan node does. Lance nodes follow the doc comments in lance 15.0.0 (io/exec/*.rs);
// the others are DataFusion operators. Where the source says nothing, the text says so.
function describe(Q, t) {
  if (t.id === -1) return 'dataset を開き、manifest を読む';
  if (t.id === -2) return Q.R.embed ? `text(…) の文章を ${Q.R.embed.model} で埋め込みにする。dataset のファイルは読まない` : 'row(…) の条件に合う行を探し、その行の vector を data file から読む';
  if (t.id === -3) return 'どの node の read か決められなかった read';
  const nd = Q.nodes[t.id], a = tidy(nd.args), g = (re) => (a.match(re) || [])[1], proj = (g(/projection=\[([^\]]*)\]/) || '').replace(/, /g, '、'), fetch = g(/fetch=(\d+)/);
  const kids = Q.nodes.filter((n) => n.parent === nd.id).map((n) => n.name);
  const plain = (c) => (c && !/[()]/.test(c) ? c : null), nf = g(/num_fragments=(\d+)/);
  switch (nd.name) {
    case 'ANNIvfPartition': return `query の vector に近い partition を ${g(/maximum_nprobes=(\d+)/) ?? g(/nprobes=(\d+)/) ?? 'いくつか'} 個選ぶ`;
    case 'ANNSubIndex': return `選ばれた partition を ${g(/name=(\w+)/) ?? 'index'} で検索し、近い ${g(/k=(\d+)/) ?? ''} 件を返す`;
    case 'KNNVectorDistance': return `入力の行の vector と query の vector との ${g(/metric=(\w+)/) ?? ''} 距離を計算する`;
    case 'LanceScan': return `index に入っていない fragment の ${proj || 'カラム'} を丸ごと読む`;
    case 'LanceRead':
      if (/source=stream/.test(a)) return `入力の _rowid が指す行の ${proj} を data file から読む`;
      if (kids.includes('ScalarIndexQuery')) return `ScalarIndexQuery の結果を使い、${nf ?? ''} 個の fragment から条件に合う行の ${proj} を読む`;
      return /full_filter=--/.test(a) ? `${nf ?? ''} 個の fragment の ${proj} を読む` : `${nf ?? ''} 個の fragment の ${proj} を読み、条件に合う行を返す`;
    case 'ScalarIndexQuery': { const c = plain(g(/query=\[(.*)\]@/)); return `${g(/\]@(\w+)/) ?? 'scalar index'} で${c ? ` ${c} の行` : '条件に合う行'}を探し、row address を返す。data file は読まない`; }
    case 'MatchQuery': return `${Q.R.index ?? 'Inverted index'} で ${g(/query=\[([^\]]*)\]/) ?? '語'} を含む行を探し、BM25 の score を付けて返す`;
    case 'FlatMatchQuery': return `入力の行の ${g(/column=(\w+)/) ?? 'カラム'} に全文検索の score を付ける`;
    case 'MatchCorpus': return 'lance のソースに役割の説明がなく、何をするかは確かめていない';
    case 'SortExec': { const k = (g(/expr=\[([^\]]*)\]/) || '').split(',')[0].trim(), col = k.split(' ')[0], dir = / DESC/.test(k) ? '大きい順' : '小さい順'; return fetch ? `${col} の${dir}に並べ、上位 ${fetch} 行を残す` : `${col} の${dir}に並べる`; }
    case 'FilterExec': return `${a.replace(/, projection=.*/, '')} の行だけを通す`;
    case 'ProjectionExec': return `出力するカラムを ${(g(/expr=\[(.*)\]/) || '').split(', ').map((e) => e.split(' as ').pop()).join('、')} にする`;
    case 'UnionExec': return `${kids.join(' の枝と ')} の枝の行を、そのまま 1 つにまとめる`;
    case 'CoalescePartitionsExec': return '並行に動く複数の流れを 1 本にまとめる';
    case 'CoalesceBatchesExec': return '小さな batch をまとめて大きな batch にする';
    case 'RepartitionExec': return `行を ${g(/RoundRobinBatch\((\d+)\)/) || '複数'} 本の流れに配り直す`;
    case 'SortPreservingMergeExec': return '並べ替え済みの複数の流れを、順序を保って 1 本にまとめる';
    case 'GlobalLimitExec': return `先頭の ${fetch ?? ''} 行だけを返す`;
    case 'RRF': return `左の枝(ベクトル検索)と右の枝(全文検索)の上位の行を、順位から 1/(${g(/k=([\d.]+)/) ?? '60'} + 順位) の和で並べ直す`;
    case 'MaterializeIndex': return 'scalar index の結果から、条件に合う行の row address を作る';
    default: return '';
  }
}

// The index step's view of the index: which items its reads fell in.
const STAGE = { ScalarIndexQuery: 2, MaterializeIndex: 2, ANNIvfPartition: 1, ANNSubIndex: 2, MatchQuery: 2 };
function touchedFor(X, reads) {
  const t = X.ix.type, G = X.fig;
  if (t.startsWith('IVF')) {
    if (G.levels) return touched(X, 'auxiliary.idx', ['__sq_code', '__pq_code', '_rowid'], G.sizes, reads.filter((r) => /auxiliary/.test(r.path)));
    return touched(X, 'auxiliary.idx', ['__pq_code', '__sq_code', '_rowid'], G.sizes, reads.filter((r) => /auxiliary/.test(r.path)));
  }
  if (t === 'BTree') return touched(X, 'page_data.lance', ['values', 'ids'], (G.pages || []).map((p) => p.rows), reads.filter((r) => /page_data/.test(r.path)));
  if (t === 'Bitmap' || t === 'LabelList') return touched(X, 'bitmap_page_lookup.lance', ['bitmaps'], (G.rows || []).map((r) => r.bytes), reads.filter((r) => /bitmap_page_lookup/.test(r.path)));
  if (t === 'Inverted') return touched(X, 'part_0_invert.lance', ['_posting.item', '_posting'], (G.tokens || []).map((x) => x.pbytes || 0), reads.filter((r) => /part_0_invert/.test(r.path)));
  return new Set();
}
const itemWord = (t) => (t === 'BTree' ? 'page' : t === 'Bitmap' || t === 'LabelList' ? 'key' : t === 'Inverted' ? 'token' : 'partition');
function itemName(X, i) {
  const t = X.ix.type, G = X.fig;
  if (t === 'BTree') return `${G.pages[i]?.page} (${G.pages[i]?.min}–${G.pages[i]?.max})`;
  if (t === 'Bitmap' || t === 'LabelList') return `"${G.rows[i]?.key}"`;
  if (t === 'Inverted') return `"${G.tokens[i]?.token}"`;
  return String(i);
}

// The rows the query returned: rank, row address, distance, and the first string
// columns. Shown whatever step is selected.
function resultTable(Q, res) {
  const cols = [...new Set((res.preview ?? []).flatMap((r) => r.map(([c]) => c)))];
  const hasD = res.dist?.length > 0, hasS = res.score?.length > 0, H = res.hybrid?.length ? res.hybrid : null;
  const rk = (r, v, fmt) => (r == null ? '<span class="muted">–</span>' : `${r}<span class="muted"> · ${v == null ? '–' : fmt(v)}</span>`);
  const more = res.total > res.addrs.length ? ` · 先頭 ${int(res.addrs.length)} 行を表示` : '';
  const head = `<div class="sh"><h2>Result</h2><span class="lbl">${int(res.total)} rows${more} · 同じクエリを _rowaddr 付きでもう 1 回実行して取った</span></div>`;
  if (!res.total) return `<section class="qresult">${head}<p class="qnone" style="padding:0 14px 14px">結果は 0 行</p></section>`;
  const byFrag = res.per_fragment.map(([f, c]) => `<span class="pill${Q.un.has(f) ? ' warn' : ''}">fragment ${f} × ${int(c)}${Q.un.has(f) ? ' unindexed' : ''}</span>`).join('');
  return `<section class="qresult">${head}
    <div class="tbl"><table class="qrtab"><tr><th class="num">#</th><th>row address</th>${H ? '<th class="num" data-tip="Σ 1/(60 + 順位)">RRF</th><th class="num" data-tip="ベクトル検索での順位 · _distance">vector</th><th class="num" data-tip="全文検索での順位 · _score">full-text</th>' : ''}${hasD ? '<th class="num">_distance</th>' : ''}${hasS ? '<th class="num">_score</th>' : ''}${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>
    ${res.addrs.map(([f, o], j) => {
      const pv = Object.fromEntries(res.preview?.[j] ?? []);
      return `<tr><td class="num">${j + 1}</td><td class="mono"><span class="pill${Q.un.has(f) ? ' warn' : ''}">(${f}, ${int(o)})${Q.un.has(f) ? ' unindexed' : ''}</span></td>${H ? `<td class="num">${H[j].rrf.toFixed(4)}</td><td class="num">${rk(H[j].vector_rank, H[j].distance, (v) => v.toFixed(4))}</td><td class="num">${rk(H[j].fts_rank, H[j].score, (v) => v.toFixed(2))}</td>` : ''}${hasD ? `<td class="num">${res.dist[j] != null ? res.dist[j].toFixed(4) : '–'}</td>` : ''}${hasS ? `<td class="num">${res.score[j] != null ? res.score[j].toFixed(2) : '–'}</td>` : ''}${cols.map((c) => `<td class="qcell">${esc(pv[c] ?? '')}</td>`).join('')}</tr>`;
    }).join('')}</table></div>
    <div class="sh2"><span class="lbl">fragment ごとの行数</span>${byFrag}</div>
  </section>`;
}

export async function queryPage({ ds, params, dsApi, to, raw, tip }) {
  const q = (params.get('q') || '').trim(), v = params.get('v');
  const hist = loadHistory(ds);
  const overview = await dsApi(ds, '', { version: v });
  const head = `<div class="row"><h1>Query</h1><span class="lbl">${esc(ds)} · v${overview.version}</span></div>`;
  const form = `
  <section class="sec">
    <form class="sh" id="qform" role="search">
      <span class="lbl">query</span><input id="qtext" class="qin" value="${esc(q)}" spellcheck="false" autocomplete="off" aria-label="クエリ" placeholder="id = 60000 · text MATCH 'compact' LIMIT 5 · nearest(embedding, row(id = 60000), k = 5)">
      <button type="submit" class="pk">実行</button>
      ${tip('フィルタは SQL の式、全文検索は MATCH、ベクトル検索は nearest(カラム, row(条件), k, nprobes) で書く。row(…) は、条件に合う既存の行の vector を検索に使う。クエリはサーバーで 1 回実行し、そのときの読み取りをすべて記録する。', true)}
    </form>
    <div class="sh2"><details class="ex"><summary>examples</summary><div class="exs">${(EXAMPLES_BY_DS[ds] ?? QUERY_EXAMPLES).map((x) => `<button type="button" class="pill qex" data-q="${esc(x)}" data-tip="入力欄に入れる。実行は「実行」を押したとき">${esc(x)}</button>`).join('')}</div></details></div>
    ${hist.length ? `<div class="sh2"><span class="lbl">history</span>${hist.map((x) => `<a class="pill${x === q ? ' acc' : ''}" href="${to('query', '', { q: x, step: null })}">${esc(x)}</a>`).join('')}</div>` : ''}
  </section>`;
  const bindForm = () => {
    document.getElementById('qform').addEventListener('submit', (e) => {
      e.preventDefault();
      const text = document.getElementById('qtext').value.trim();
      if (text) location.hash = to('query', '', { q: text, step: null });
    });
    document.querySelectorAll('.qex').forEach((b) => b.addEventListener('click', () => { const i = document.getElementById('qtext'); i.value = b.dataset.q; i.focus(); }));
  };
  if (!q) return { html: `${head}${form}<p class="muted">クエリを入力して実行すると、plan の木と、各 step が読んだファイルと範囲、かかった時間を見られる</p>`, trail: [['Query', to('query')]], after: bindForm };

  const ck = `${ds}|${v}|${q}`;
  if (!QUERY_CACHE.has(ck)) QUERY_CACHE.set(ck, dsApi(ds, '/query', { q, version: v }).catch((e) => { QUERY_CACHE.delete(ck); throw e; }));
  const Rn = await QUERY_CACHE.get(ck);
  if (!hist.includes(q)) sessionStorage.setItem(historyKey(ds), JSON.stringify([q, ...hist].slice(0, 12)));
  const Q = runModel(Rn, overview), ST = stepsOf(Q), L = treeLayout(Q, ST), own = selfTimes(Q);
  const whole = wholeMs(Q);
  let X = null;
  if (Rn.index) {
    const ik = `${ds}|${v}|${Rn.index}`;
    if (!INDEX_CACHE.has(ik)) INDEX_CACHE.set(ik, dsApi(ds, `/indices/${encodeURIComponent(Rn.index)}`, { version: v }).catch(() => null));
    const D = await INDEX_CACHE.get(ik);
    if (D) X = model(D);
  }
  const keys = `<div class="keys">${key('qbox', 'plan の演算子')}${key('qbox dsh', 'plan の外の step')}${key('qk-index', 'index を読んだ', 6)}${key('qk-data', 'data file を読んだ', 6)}${key('qtt', '自分の時間(推定)')}</div>`;
  const html = `${head}${form}
  <section class="sec">
    <div class="sh"><h2 id="dtitle"></h2><span style="flex:1"></span>
      <span class="lbl">step</span><span><button type="button" class="pk" data-nav="all">全体</button><button type="button" class="pk" data-nav="prev">前へ</button><span class="pk" id="pos" style="min-width:76px;justify-content:center"></span><button type="button" class="pk" data-nav="next">次へ</button><button type="button" class="pk" data-nav="play">再生</button></span>
    </div>
    <div class="qwrap">
      <div class="qleft"><div class="sb qscroll">${treeSvg(Q, ST, L, own)}</div></div>
      <aside class="qside" id="qside"></aside>
    </div>
    <div id="ixfig"></div>
    ${resultTable(Q, Rn.results)}
  </section>
  ${keys}
  <details class="raw"><summary class="lbl" style="cursor:pointer">plan の原文</summary><pre>${esc(Rn.plan_text)}</pre></details>
  ${raw(Rn)}`;

  let timer = null, ixOpen = false;
  // While playing, the button reads 停止 and a second press stops.
  const playBtn = () => document.querySelector('[data-nav="play"]');
  const stop = () => { clearInterval(timer); timer = null; const b = playBtn(); if (b) { b.textContent = '再生'; b.classList.remove('on'); } };
  const stepOf = (id) => ST.findIndex((t) => t.id === id);
  const readStep = Q.reads.map((r) => stepOf(r.sid));
  let cur = params.get('step') == null ? -1 : Number(params.get('step'));

  // One row per file: what it is, requests, bytes read (each byte once) / file size, and a strip
  // with the ranges. `all`: the whole query, so the ranges are not the accent (DESIGN.md).
  const fileLabel = (F) => (F.kind === 'data' ? `fragment ${F.fragment} · data file${Q.un.has(F.fragment) ? ' · unindexed' : ''}` : F.kind === 'index' ? `${F.index} · ${F.path.split('/').pop()}`
    : F.kind === 'deletion' ? `fragment ${F.fragment} · deletion file` : `${F.path.split('/')[0]}/ · ${cut(F.path.split('/').pop(), 28)}`);
  function readTable(js, all) {
    if (!js.length) return '<p class="qnone">読み取りの記録なし</p>';
    const by = new Map();
    for (const j of js) { const r = Q.reads[j]; if (!by.has(r.file)) by.set(r.file, []); by.get(r.file).push(j); }
    return `<div class="qrt${all ? ' all' : ''}">${[...by].map(([fi, rj]) => {
      const F = Q.files[fi], rs = rj.map((j) => Q.reads[j]), size = F.size || Math.max(1, ...rs.map((r) => r.off + r.len));
      const steps = [...new Set(rj.map((j) => readStep[j] + 1))].sort((a, b) => a - b), whats = [...new Set(rs.map((r) => r.what).filter(Boolean))];
      const u = uniqLen(rs), tot = sum(rs.map((r) => r.len));
      return `<div class="qr" title="${esc(F.path)}">
        <div class="qrh"><span class="sw" style="background:${KCOL[F.kind] ?? KCOL.other}"></span><span class="fn">${esc(fileLabel(F))}</span>${all ? `<span class="lbl">step ${steps.join(', ')}</span>` : ''}</div>
        <div class="qrs"><span class="strip">${rs.filter((r) => r.start != null).map((r, i) => `<i data-r="${rj[i]}" style="left:${(100 * r.off) / size}%;width:max(2px, ${(100 * r.len) / size}%)" data-tip="read #${r.n + 1} · offset ${int(r.off)} · ${int(r.len)} B · ${esc(r.what)}"></i>`).join('')}</span>
        <span class="num">${rs.length} req · ${bytes(u)} / ${bytes(F.size)}</span></div>
        ${tot > 1.05 * u ? `<div class="wh">同じ範囲を重ねて読み、合計 ${bytes(tot)}</div>` : ''}
        ${whats.length ? `<div class="wh">${esc(whats.slice(0, 3).join(' · '))}${whats.length > 3 ? ` · 他 ${whats.length - 3}` : ''}</div>` : ''}
      </div>`;
    }).join('')}</div>`;
  }
  // Time of one node: wall, own, CPU, then the other *_time metrics, longest first.
  function timeTable(i) {
    const nd = Q.nodes[i], o = own[i];
    const rows = [['elapsed(下の演算子を含む)', fmtMs(elapsedMs(nd))], ['自分の時間(推定)', o == null ? (elapsedMs(nd) != null ? '下の演算子の時間の記録がなく、出せない' : '–') : `${fmtMs(o)}${whole ? ` · ${Math.round((100 * o) / whole)}%` : ''}`]];
    if (durMs(nd.m.elapsed_compute) != null) rows.push(['elapsed_compute(CPU)', fmtMs(durMs(nd.m.elapsed_compute))]);
    const parts = Object.entries(nd.m).filter(([k, x]) => k !== 'elapsed_compute' && /(_time|_elapsed)$/.test(k) && (durMs(x) ?? 0) >= 0.001).sort((a, b) => durMs(b[1]) - durMs(a[1]));
    const mx = Math.max(0, ...parts.map(([, x]) => durMs(x)));
    return `<dl class="qdl qt">${rows.map(([k, x]) => `<div><dt>${k}</dt><dd>${x}</dd></div>`).join('')}${parts.map(([k, x]) => `<div><dt>${esc(k)}</dt><dd><span class="qbar"><i style="width:${mx ? (100 * durMs(x)) / mx : 0}%"></i></span>${esc(x)}</dd></div>`).join('')}</dl>`;
  }
  // What an index step did inside the index: lines (read, calc, lance) and the figure.
  function indexInfo(si, upto) {
    const stage = si >= 0 && X && ST[si].id >= 0 ? STAGE[ST[si].name] : 0;
    if (!stage) return null;
    // A hybrid has two indexes; X is the vector one, so only the ANN nodes belong to it.
    if (X.ix.type.startsWith('IVF') !== /^ANN/.test(ST[si].name)) return null;
    const ixNodes = Q.nodes.filter((n) => STAGE[n.name] && (n.args.includes(X.ix.name) || n.name === 'MatchQuery'));
    // A nearest search: the partitions are the nearest centroids, as many as lance searched.
    const V = X.ix.type.startsWith('IVF') && Rn.ivf?.order ? Rn.ivf : null;
    const ps = Number(Q.nodes.map((n) => n.m.partitions_searched).find((x) => x != null));
    const np = V ? Math.min(Number.isFinite(ps) && ps > 0 ? ps : V.order.length, V.order.length) : 0;
    const calc = V ? new Set(V.order.slice(0, np)) : picked(X, ixNodes), sel = calc ?? touchedFor(X, upto);
    const word = itemWord(X.ix.type), list = V ? V.order.slice(0, np) : [...sel].sort((a, b) => a - b);
    const more = (l) => (l.length > 12 ? ` ほか ${l.length - 12}` : '');
    const lines = [
      ['read', `${X.ix.name} のファイルを ${upto.length} 回 · ${bytes(uniqLen(upto))}`],
      V ? ['calc', `query の vector と ${V.order.length} 個の centroid の距離を計算した。近い順に ${list.slice(0, 12).map((p) => `p${p} (${fmtD(V.dist[p])})`).join('、')}${more(list)}`]
        : calc ? ['calc', list.length ? `plan の条件と index の中身から、${word} ${list.slice(0, 12).map((i) => itemName(X, i)).join(', ')}${more(list)}` : `条件に合う ${word} はない`]
        : ['est', list.length ? `読んだ範囲から、${word} ${list.slice(0, 12).map((i) => itemName(X, i)).join(', ')}${more(list)} を読んだと推定` : `${word} を特定できる範囲の読み取りはなかった`],
    ];
    if (Number.isFinite(ps)) lines.push(['lance', V ? `partitions_searched ${ps} · 上の計算と同じ数` : `lance が数えた partitions_searched は ${ps}`]);
    if (V && Q.nodes[ST[si].id].name === 'ANNSubIndex' && V.res) {
      const fromIx = V.res.filter((p) => p != null).length;
      lines.push(['calc', `結果 ${V.res.length} 行のうち ${fromIx} 行が index から、${V.res.length - fromIx} 行が index に入っていない fragment から来た`]);
    }
    if (V && X.fig.levels) lines.push(['calc', 'HNSW の道は、index.idx の __neighbors と auxiliary.idx の __sq_code から計算し直した。lance の実行の記録ではない']);
    return { stage, V, np, sel, lines, p: V ? V.order[0] : list[0] };
  }
  const TAGTIP = { est: '推定 · 列のデータのバイトを行数の比で区切って、読み取りの範囲と重ねた', calc: 'plan に書かれた条件を、index の行(page の min / max、key、token、centroid)に当てて計算した', read: '記録した読み取り', lance: 'analyze_plan の数値' };

  function drawIndexFigure(si, info, upto) {
    const box = document.getElementById('ixfig');
    if (!info || !ixOpen) { box.innerHTML = ''; return; }
    const fg = info.V ? figIVFQuery(X, Rn, Q, info.stage, upto, info.np) : FIG[X.ix.type](X, { inQuery: true, sel: info.sel });
    const head = T(0, 16, `${X.ix.name} · ${X.ix.type} の中 · step ${si + 1} の時点`, { c: 'w' });
    box.innerHTML = `<div class="sb"><svg class="fig" viewBox="0 0 ${W} ${fg.h + 30}" role="img" aria-label="index の中">${head}<g id="sfig" transform="translate(0 28)">${fg.s}</g></svg></div>`;
    if (!fg.lanes) setStage(info.stage, document.getElementById('sfig'));
    hoverKeys(box.querySelector('svg'));
  }

  function setSel(si) {
    si = Math.max(-1, Math.min(ST.length - 1, si)); cur = si;
    history.replaceState(null, '', to('query', '', { q, step: si < 0 ? null : si }));
    const plan = document.getElementById('plan');
    plan.querySelectorAll('.qn').forEach((g) => { const k = Number(g.dataset.n); g.classList.toggle('sel', k === si); g.classList.toggle('was', si >= 0 && k < si); });
    const t = si >= 0 ? ST[si] : null, i = t && t.id >= 0 ? t.id : null;
    plan.querySelectorAll('.qe').forEach((e) => e.classList.toggle('on', i != null && Number(e.dataset.e) === i));
    document.querySelector('.qn.sel')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    document.getElementById('pos').textContent = si < 0 ? `– / ${ST.length}` : `${si + 1} / ${ST.length}`;
    document.querySelector('[data-nav="all"]').classList.toggle('on', si < 0);
    document.getElementById('dtitle').textContent = si < 0 ? 'Plan' : `step ${si + 1} · ${t.name}`;
    const all = Q.reads.map((r, j) => j), mine = si < 0 ? [] : all.filter((j) => readStep[j] === si);
    const res = Rn.results;
    let h = '';
    if (si < 0) {
      const rank = Q.nodes.map((nd, j) => j).filter((j) => own[j] != null).sort((a, b) => own[b] - own[a]).slice(0, 6);
      h += `<h3>${esc(q)}</h3><div class="lbl">→ ${Rn.rows == null ? int(res.total) : int(Rn.rows)} rows · ${Q.nodes.length} 演算子 · 全体 ${fmtMs(whole)} · ${Q.ix ? `${Q.ix.name} · ${Q.ix.index_type}` : 'no index'}</div>
        <div class="lbl qh">時間のかかった演算子(自分の時間・推定)</div>
        <div class="qrank">${rank.map((j) => `<button type="button" class="qrk" data-n="${stepOf(j)}"><span class="lbl">${stepOf(j) + 1}</span><span class="fn">${esc(Q.nodes[j].name)}</span><span class="qbar"><i style="width:${whole ? (100 * own[j]) / whole : 0}%"></i></span><span class="num">${fmtMs(own[j])}</span></button>`).join('')}</div>
        <div class="lbl qh">読んだファイル(クエリ全体) · ${Q.reads.length} req · ${bytes(uniqLen(Q.reads))}</div>`;
      for (const [st, label] of [[-1, 'open · dataset を開く(plan の外)'], [-2, 'prep · query の vector を用意する(plan の外)'], [null, 'plan の中'], [-3, 'unassigned · どの演算子か決められなかった読み取り']]) {
        const js = all.filter((j) => (st == null ? Q.reads[j].sid >= 0 : Q.reads[j].sid === st));
        if (js.length) h += `<div class="qsub">${label} · ${js.length} req · ${bytes(uniqLen(js.map((j) => Q.reads[j])))}</div>${readTable(js, true)}`;
      }
      h += `<p class="qnone">箱を押すか、← → で step を選ぶ。自分の時間は、その演算子の elapsed から、いちばん長い子の elapsed を引いた値。演算子はパイプラインで同時に動くので推定。${Q.nodes.some((nd) => elapsedMs(nd) == null) ? 'lance が時間を記録していない演算子があり、その親の自分の時間は出せない。' : ''}</p>`;
    } else {
      const nd = i != null ? Q.nodes[i] : null;
      const d = describe(Q, t);
      const E = t.id === -2 ? Rn.embed : null;
      h += `<h3><span class="lbl">step ${si + 1}</span> ${esc(t.name)}</h3><p class="qnote">${esc(nd ? NOTE[nd.name] ?? '説明はまだありません。' : E ? describe(Q, t) : OUTSIDE[t.name] ?? '')}</p>${d && nd ? `<p class="qnote2">この step: ${esc(d)}</p>` : ''}`;
      if (E) {
        // The query text embedded with the model the vector column names.
        const rows = [['model', `<a href="https://huggingface.co/${esc(E.model)}" target="_blank" rel="noopener">${esc(E.model)}</a>`], ['revision', esc(E.revision.slice(0, 12))],
          ['tokens', int(E.tokens)], ['dim', int(E.dim)], ['pooling', `${esc(E.pooling)}${E.normalize ? ' · L2 正規化' : ''}`],
          ['load', E.load_ms >= 1 ? `${fmtMs(E.load_ms)}(このサーバーで初めて使ったとき)` : '読み込み済み'], ['embed', fmtMs(E.embed_ms)]];
        if (E.downloaded) rows.push(['download', `${bytes(E.downloaded)}(Hugging Face から取得)`]);
        h += `<div class="lbl qh">埋め込み</div><dl class="qdl">${rows.map(([k, x]) => `<div><dt>${k}</dt><dd>${x}</dd></div>`).join('')}</dl>`;
      }
      if (!E || mine.length) h += `<div class="lbl qh">読んだファイル(IOTracker の記録。演算子への割り当ては推定)</div>${readTable(mine, false)}`;
      const upto = Q.reads.map((r, j) => ({ ...r, path: Q.files[r.file].path })).filter((r, j) => readStep[j] <= si && X && Q.files[r.file].index === X.ix.name);
      const info = indexInfo(si, upto);
      if (info) {
        h += `<div class="lbl qh">index の中 · ${esc(X.ix.name)} · ${esc(X.ix.type)}</div><div class="qlines">${info.lines.map(([tag, text]) => `<div><span class="qtag${tag === 'est' ? ' est' : ''}" data-tip="${esc(TAGTIP[tag])}">${tag}</span><span>${esc(text)}</span></div>`).join('')}</div>
          <div class="qixa"><a href="${to('index', X.ix.name, info.p != null && info.V ? { p: info.p } : {})}">Index Structure で ${esc(X.ix.name)} を開く →</a>
          <button type="button" class="pk${ixOpen ? ' on' : ''}" id="ixtoggle">${ixOpen ? 'index の図を閉じる' : 'index の中を図で開く'}</button></div>`;
      }
      drawIndexFigure(si, info, upto);
      if (nd) {
        h += `<div class="lbl qh">時間</div>${timeTable(i)}
          <div class="lbl qh">引数</div><pre class="qargs">${esc(splitArgs(nd.args).join('\n') || '–')}</pre>
          <div class="lbl qh">metrics</div><dl class="qdl">${nd.metrics.map(([k, x]) => `<div><dt>${esc(k)}</dt><dd>${esc(x)}</dd></div>`).join('') || '<div><dt>–</dt><dd></dd></div>'}</dl>`;
      }
    }
    if (si < 0 || !(si >= 0 && X && ST[si].id >= 0 && STAGE[ST[si].name])) document.getElementById('ixfig').innerHTML = '';
    document.getElementById('qside').innerHTML = h;
  }

  const after = () => {
    bindForm();
    const sec = document.getElementById('plan').closest('section');
    sec.addEventListener('click', (e) => {
      if (e.target.closest('#ixtoggle')) { ixOpen = !ixOpen; setSel(cur); return; }
      const t = e.target.closest('[data-n],[data-nav]');
      if (!t || t.closest('#ixfig')) return;
      const playing = timer != null;
      if (t.dataset.nav !== 'play' || playing) stop();
      if (t.dataset.n != null) setSel(Number(t.dataset.n));
      else if (t.dataset.nav === 'all') setSel(-1);
      else if (t.dataset.nav === 'prev') setSel(cur - 1);
      else if (t.dataset.nav === 'next') setSel(cur + 1);
      else if (t.dataset.nav === 'play' && !playing) {
        // The first step shows at once, so the press is seen; from the last step it starts over.
        const tick = () => { if (cur >= ST.length - 1 || !document.getElementById('plan')) stop(); else setSel(cur + 1); };
        if (cur >= ST.length - 1) setSel(-1);
        t.textContent = '停止'; t.classList.add('on');
        timer = setInterval(tick, 900);
        tick();
      }
    });
    const onKey = (e) => {
      if (!document.getElementById('plan')) { document.removeEventListener('keydown', onKey); return; }
      if (e.target.closest?.('input')) return;
      if (e.key === 'ArrowRight') { stop(); setSel(cur + 1); } else if (e.key === 'ArrowLeft') { stop(); setSel(cur - 1); }
    };
    document.addEventListener('keydown', onKey);
    setSel(cur);
  };
  return { html, trail: [['Query', to('query')]], after };
}
