// Index Structure and Query: one figure each, drawn from the numbers the server
// reads out of the index files (GET /indices/{name}) and from one recorded run of
// a query (GET /query). The drawing follows the mocks in docs/handover.md: index
// files on the left, row address in the middle, the fragments' data files on the
// right; for a query, the plan tree on the left and every file it touched on the right.
//
// Lines are horizontal or vertical only. Sizes are to scale unless the box is
// dashed, which means "not to scale" or "estimated".

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const int = (n) => (n == null ? '–' : Number(n).toLocaleString('en-US'));
function bytes(n) { const u = ['B', 'KB', 'MB', 'GB']; let v = n, i = 0; while (v >= 1024 && i < 3) { v /= 1024; i++; } return i === 0 ? `${n} B` : `${v.toFixed(1)} ${u[i]}`; }
const slug = (s) => String(s).replace(/[^A-Za-z0-9_]+/g, '-');
const f1 = (v) => Math.round(v * 10) / 10;
const sum = (a) => a.reduce((x, y) => x + y, 0);
const at = (o) => (o.k ? ` data-k="${o.k}"` : '') + (o.s ? ` data-s="${o.s}"` : '') + (o.tip ? ` data-tip="${esc(o.tip)}"` : '') + (o.r != null ? ` data-r="${o.r}"` : '');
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

// ---------------------------------------------------------------- IVF (PQ, SQ, flat)
function figIVF(X, o) {
  const G = X.fig, sizes = G.sizes || [], n = sizes.length, st = G.storage || {}, dim = st.dimension ?? st.dim ?? 0;
  const pitch = (IW - 16) / Math.max(n, 1), cw = Math.max(pitch - 2, 1), x0 = IX + 8, sel = o.sel || new Set();
  const hnsw = !!G.levels;
  let s = dirBar(X, o), y = 54;
  const idxH = hnsw ? 0 : 70;
  if (!hnsw) {
    s += fileBox(X, IX, y, IW, idxH, 'index.idx', o);
    s += T(x0, y + 44, `centroids ${n} × ${dim} × f32`, { c: 'm' });
    const cy = y + 50;
    for (let i = 0; i < n; i++) s += R(x0 + i * pitch, cy, cw, 12, { c: 'ix', k: 'p' + i, s: sel.has(i) ? '1' : '', tip: `centroid ${i} · ${dim} × f32 = ${int(dim * 4)} B` });
    y += idxH + 10;
  } else {
    s += figHNSWGraph(X, o, y), y += G._h + 10;
  }
  // auxiliary.idx: the codes, by partition
  const code = st.num_sub_vectors ? '__pq_code' : '__sq_code', codeB = st.num_sub_vectors ?? dim;
  const rowB = 8 + codeB, big = Math.max(...sizes, 1), maxH = hnsw ? 40 : 150;
  const auxH = 50 + maxH + (hnsw ? 70 : 160);
  s += fileBox(X, IX, y, IW, auxH, 'auxiliary.idx', o);
  s += T(x0, y + 44, `partitions ${n} · rows × (_rowid u64 + ${code} ${codeB} × u8)`, { c: 'm' });
  const py = y + 50;
  for (let i = 0; i < n; i++) {
    const size = sizes[i], h = Math.max((size / big) * maxH, 1.5), pf = G.pf?.[i];
    let yy = py;
    if (pf) {
      pf.forEach((c, f) => {
        const fh = (c / Math.max(size, 1)) * h;
        if (fh > 0) s += R(x0 + i * pitch, yy, cw, fh, { c: (f % 2 ? 'ix2' : 'ix') + ' nb', k: `p${i} f${X.frags[f].id}`, s: sel.has(i) ? '2' : '', tip: `partition ${i} · ${int(size)} rows · ${int(size * rowB)} B · ${fragTip(X, pf)}` });
        yy += fh;
      });
    } else s += R(x0 + i * pitch, py, cw, h, { c: 'ix nb', k: 'p' + i, s: sel.has(i) ? '2' : '', tip: `partition ${i} · ${int(size)} rows` });
    s += R(x0 + i * pitch, py, cw, h, { c: 'ix', k: 'p' + i, s: sel.has(i) ? '2' : '', pe: true }).replace('class="ix"', 'class="ix" fill-opacity="0"');
  }
  const ey = py + maxH + 30;
  if (st.num_sub_vectors) {
    // one vector against one index row; 1 px = 1 B when it fits
    const m = st.num_sub_vectors, nb = st.nbits ?? 8, vb = dim * 4, sc = Math.min(1, 512 / Math.max(vb, 1)), vx = x0 + 120, sw = (vb / m) * sc;
    s += T(x0, ey + 10, X.ix.col, { c: 'm' }) + T(x0, ey + 23, `${dim} × f32 = ${int(vb)} B`, { c: 'm s' });
    for (let j = 0; j < m; j++) s += R(vx + j * sw, ey, sw, 14, { c: 'da', tip: `sub-vector ${j} · ${dim / m} × f32 = ${int(vb / m)} B` });
    const ex = vx + vb * sc + 40;
    s += R(ex, ey, 8 * sc, 14, { c: 'ix', tip: `_rowid u64 = 8 B` }) + R(ex + 8 * sc, ey, m * sc, 14, { c: 'ix2', tip: `__pq_code ${m} × u8 = ${m} B` });
    s += T(ex + (8 + m) * sc + 8, ey + 11, `${rowB} B${sc < 1 ? ` · ${f1(1 / sc)} B = 1 px` : ' · 1 px = 1 B'}`);
    const ry = ey + 34, show = Math.min(m, 32), cwid = (vb * sc) / show;
    s += T(x0, ry + 11, '1 row', { c: 'm' });
    s += R(vx - 70, ry, 62, 16, { c: 'sk', tip: '_rowid u64 · 拡大図で実寸ではない' }) + T(vx - 39, ry + 12, '_rowid', { a: 'middle', c: 's' });
    for (let j = 0; j < show; j++) {
      const cx = vx + j * cwid + cwid / 2;
      s += P([[cx, ey + 14], [cx, ry]]) + R(vx + j * cwid + 2, ry, cwid - 4, 16, { c: 'sk', tip: `code ${j} · u8 の 0–${2 ** nb - 1} = codebook ${j} の何番目か · 拡大図で実寸ではない` });
      if (cwid > 18) s += T(cx, ry + 12, 'u8', { a: 'middle', c: 's' });
      s += P([[cx, ry + 16], [cx, ry + 30]]) + R(vx + j * cwid + 1, ry + 30, cwid - 2, 46, { c: 'ix2', k: 'b-pq-codebook', tip: `codebook ${j} · ${2 ** nb} × ${dim / m} × f32 = ${int(2 ** nb * (dim / m) * 4)} B` });
      if (cwid > 18) s += T(cx, ry + 57, 2 ** nb, { a: 'middle', c: 's' });
    }
    s += T(x0, ry + 50, 'codebook', { c: 'm' }) + T(x0, ry + 63, `${m} × ${2 ** nb} × ${dim / m} × f32`, { c: 'm s' });
  } else if (st.bounds) {
    // SQ: each dimension rounded to num_bits
    const sy = ey - 10, gx = x0 + 96, nbit = st.num_bits ?? 8, sc = Math.min(2, 128 / Math.max(dim * 4, 1));
    s += T(x0, sy + 11, `${X.ix.col} ${int(dim * 4)} B`, { c: 'm' });
    s += R(gx, sy, dim * 4 * sc, 14, { c: 'da', tip: `${dim} × f32 = ${int(dim * 4)} B` });
    const rx = gx + dim * 4 * sc + 20;
    s += R(rx, sy, 8 * sc, 14, { c: 'ix', tip: '_rowid u64 = 8 B' }) + R(rx + 8 * sc, sy, dim * sc, 14, { c: 'ix2', tip: `__sq_code ${dim} × u8 = ${dim} B` });
    s += T(rx + (8 + dim) * sc + 8, sy + 11, `${rowB} B`);
    const qx = rx + (8 + dim) * sc + 80, a = st.bounds.start, b = st.bounds.end;
    s += P([[qx, sy + 7], [qx + 256, sy + 7]], { tip: `各次元を ${a.toFixed(3)} 〜 ${b.toFixed(3)} の範囲で ${2 ** nbit} 段階 · ${nbit} bit に丸める` });
    s += P([[qx, sy], [qx, sy + 14]]) + P([[qx + 256, sy], [qx + 256, sy + 14]]);
    s += T(qx - 6, sy + 11, a.toFixed(3), { a: 'end', c: 's' }) + T(qx + 262, sy + 11, b.toFixed(3), { c: 's' }) + T(qx + 128, sy + 26, `${2 ** nbit} steps = u${nbit}`, { a: 'middle', c: 'm s' });
  }
  y += auxH;
  return { s, h: y };
}

// IVF_HNSW: index.idx holds one graph per partition, one row per node, level 0 first.
function figHNSWGraph(X, o, y) {
  const G = X.fig, n = G.sizes.length, pitch = (IW - 16) / Math.max(n, 1), cw = Math.max(pitch - 8, 2), x0 = IX + 8, sel = o.sel || new Set(), st = G.storage || {}, dim = st.dim ?? 0;
  const levels = G.levels, top = Math.max(...levels.map((lo) => lo.findLastIndex((v, k) => k > 0 && v > lo[k - 1])), 0);
  const LH = 110, big = Math.max(...levels.map((lo) => lo[1] - lo[0]), 1), p0 = G.p0 || [];
  const gh = 26 + p0.length * 28, boxH = 50 + 30 + LH + 44 + gh + 40;
  let s = fileBox(X, IX, y, IW, boxH, 'index.idx', o);
  s += T(x0, y + 44, `centroids ${n} × ${dim} × f32`, { c: 'm' });
  const cy = y + 50;
  for (let i = 0; i < n; i++) s += R(x0 + i * pitch, cy, cw, 12, { c: 'ix', k: 'p' + i, s: sel.has(i) ? '1' : '', tip: `centroid ${i} · ${dim} × f32 = ${int(dim * 4)} B` });
  s += T(x0, cy + 30, `HNSW graph × ${n} · 高さ = ノード数`, { c: 'm' });
  const ly = cy + 36;
  for (let i = 0; i < n; i++) {
    const off = levels[i]; let yy = ly;
    for (let k = top; k >= 0; k--) {
      const cnt = (off[k + 1] ?? off[k]) - off[k], real = (cnt / big) * LH, h = Math.max(real, 3);
      if (!cnt) continue;
      s += R(x0 + i * pitch, yy, cw, h, { c: 'ix' + (real < 3 ? ' dsh' : ''), k: 'p' + i, s: sel.has(i) ? '2' : '',
        tip: `partition ${i} · level ${k} · ${int(cnt)} nodes · rows ${int(off[k])}–${int(off[k + 1] - 1)}${real < 3 ? ' · 高さは実寸より高い' : ''}` });
      yy += h + 2;
    }
  }
  // partition 0, enlarged: each level from the top, nodes by id where there are few
  const gy = ly + LH + 44, gx = x0 + 96, l0w = IW - 32 - 96;
  s += R(x0, gy, IW - 16, gh, { c: 'sk', tip: 'partition 0 の拡大図。箱の幅は実寸ではない。ノード数とノード番号は実データ' });
  s += T(x0 + 8, gy + 14, `partition 0 · entry point ${G.entry?.[0] ?? '–'}`, { c: 'w' });
  const lv = [...p0].reverse();
  let prevX = null;
  lv.forEach((L, j) => {
    const ry = gy + 26 + j * 28;
    s += T(x0 + 8, ry + 12, `L${L.level}`, { c: 'm' }) + T(gx - 10, ry + 12, int(L.count), { a: 'end' });
    let cx;
    if (L.ids) {
      const np = Math.min(62, l0w / L.ids.length), bw = np - 8;
      L.ids.forEach((id, k) => { s += R(gx + k * np, ry, bw, 16, { c: 'ix', tip: `node ${id} · level ${L.level}${id === G.entry?.[0] ? ' · entry point' : ''}` }) + (bw > 26 ? T(gx + k * np + bw / 2, ry + 12, id, { a: 'middle', c: 's' }) : ''); });
      const e = Math.max(L.ids.indexOf(G.entry?.[0]), 0);
      cx = gx + e * np + bw / 2;
      if (L.ids.length > 1) s += T(gx + L.ids.length * np + 4, ry + 12, `nbr ${L.nbr}`, { c: 'm s' });
    } else {
      const w = L.count * 2 <= l0w ? L.count * 2 : l0w, exact = L.count * 2 <= l0w;
      s += R(gx, ry, w, 16, { c: 'ix' + (exact ? '' : ' dsh'), tip: `level ${L.level} · ${int(L.count)} nodes${exact ? ' · 1 node = 2 px' : ' · 幅は実寸ではない'}` });
      s += T(gx + (exact ? w + 8 : 8), ry + 12, `nbr ${L.nbr}${L.level === 0 && G.params?.m ? ` / ${G.params.m * 2}` : ''}`, { c: exact ? 'm s' : 's' });
      cx = gx + 27;
    }
    if (prevX != null) s += P([[prevX, ry - 12], [prevX, ry]]);
    prevX = cx; s += '';
    if (j < lv.length - 1) s += P([[cx, ry + 16], [cx, ry + 28 - 12]]);
  });
  // one row of the graph file at level 0
  const ry = gy + gh + 14, m2 = (G.params?.m ?? 20) * 2, avg = p0.find((L) => L.level === 0)?.nbr ?? 0;
  s += T(x0, ry + 11, '1 row (L0)', { c: 'm' });
  s += R(gx, ry, 6, 14, { c: 'ix2', tip: '__vector_id u32 = 4 B(1.5 px = 1 B)' });
  [['__neighbors', 'u32'], ['_distance', 'f32']].forEach(([nm, ty], j) => {
    const bx = gx + 12 + j * 246, fill = (avg / m2) * 240;
    s += R(bx, ry, fill, 14, { c: 'ix', tip: `${nm} · 平均 ${avg} × ${ty} = ${Math.round(avg * 4)} B · partition 0 の level 0` });
    s += R(bx + fill, ry, 240 - fill, 14, { c: 'sk', tip: `最大 ${m2} × ${ty} = ${m2 * 4} B` });
    s += T(bx + 4, ry + 11, `${nm} ≤ ${m2} × ${ty}`, { c: 's' });
  });
  G._h = boxH;
  return s;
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
  const fig = fn ? fn(X, {}) : { s: T(IX + 8, TOP + 34, `${ix.type} の図はまだない`), h: 110 };
  const fr = fragLane(X);
  const H = Math.max(fig.h, fr.h) + 6;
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
    <div class="sb"><svg id="fig" class="fig" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(ix.type)} の構造">${fig.s}${addrLane([])}${fr.s}</svg></div>
  </section>
  <div class="keys">${key('ix', 'index file · 実寸')}${key('da', 'data file')}${key('sk', '破線 = 模式 · 実寸ではないか、推定')}${key('frag un', 'unindexed')}<span><svg width="10" height="10"><rect width="4" height="10" class="de"/></svg>deleted rows</span></div>
  ${raw(D)}`;
  return { html, trail: [['Indices', to('idx')], [ixName, to('index', ixName)]], after: () => hoverKeys(document.getElementById('fig')) };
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
const QUERY_EXAMPLES = ['id = 60000', "category = 'cat_6' AND price > 10", "text MATCH 'compact' LIMIT 5",
  'nearest(embedding, row(id = 60000), k = 5, nprobes = 3)', 'nearest(vec_small, row(id = 60000), k = 5, nprobes = 2)', "array_has_any(tags, ['rare'])", 'price > 99'];
const historyKey = (ds) => `yarimochi.history.${ds}`;
const loadHistory = (ds) => { try { return JSON.parse(sessionStorage.getItem(historyKey(ds)) || '[]'); } catch { return []; } };
const tidy = (t) => String(t).replace(/Some\(([^()]*)\)/g, '$1').replace(/Int64\((-?\d+)\)/g, '$1').replace(/Float64\(([^()]*)\)/g, '$1').replace(/Utf8\("([^"]*)"\)/g, "'$1'").replace(/@\d+/g, '');
const KCOL = { data: 'var(--data)', index: 'var(--index)', manifest: 'var(--manifest)', deletion: 'var(--deletion)', other: 'var(--other)' };
const MX = { bw: 300, trunk: 476, f0: 500, f1: 1140, rh: 22, fh: 30, y0: 22 };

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
  if (Q.reads.some((r) => r.sid === -2)) out.push({ id: -2, name: 'prep' });
  const roots = N.map((n, i) => i).filter((i) => N[i].parent == null);
  const walk = (i) => { kids[i].forEach(walk); out.push({ id: i, name: N[i].name }); };
  roots.forEach(walk);
  if (Q.reads.some((r) => r.sid === -3)) out.push({ id: -3, name: 'unassigned' });
  return out;
}
function filesOf(Q) {
  const F = Q.files, read = new Set(Q.reads.map((r) => r.file)), rows = [];
  F.forEach((f, i) => { if (f.kind === 'manifest' && read.has(i)) rows.push({ i, label: `_versions/ · ${f.path.split('/').pop()}` }); });
  F.map((f, i) => ({ f, i })).filter(({ f, i }) => f.kind === 'deletion' && read.has(i)).sort((a, b) => a.f.fragment - b.f.fragment)
    .forEach(({ f, i }) => rows.push({ i, label: `_deletions/ · deletion file · fragment ${f.fragment}` }));
  const names = [...new Set([Q.R.index, ...F.filter((f, i) => f.kind === 'index' && read.has(i)).map((f) => f.index)].filter(Boolean))];
  for (const nm of names) F.forEach((f, i) => { if (f.kind === 'index' && f.index === nm && (nm === Q.R.index || read.has(i))) rows.push({ i, label: `_indices/ · ${nm} · ${f.path.split('/').pop()}` }); });
  // data files: those read, and for a fragment with none read, its largest file
  const byFrag = new Map();
  F.forEach((f, i) => { if (f.kind === 'data') { if (!byFrag.has(f.fragment)) byFrag.set(f.fragment, []); byFrag.get(f.fragment).push(i); } });
  [...byFrag.keys()].sort((a, b) => a - b).forEach((fr) => {
    const all = byFrag.get(fr), mine = all.filter((i) => read.has(i));
    const show = mine.length ? mine : [all.reduce((a, b) => ((F[b].size ?? 0) > (F[a].size ?? 0) ? b : a))];
    const un = Q.un.has(fr);
    show.forEach((i) => rows.push({ i, label: `data/ · fragment ${fr} · data file${all.length > 1 ? ` ${all.indexOf(i) + 1}/${all.length}` : ''}${un ? ' · unindexed' : ''}`, un }));
  });
  return rows;
}
function layoutQ(Q, ST) {
  const N = Q.nodes, dm = Math.max(0, ...N.map((n) => n.d)), node = {};
  ST.forEach((t, k) => { node[t.id] = { x: t.id < 0 ? 0 : (dm - N[t.id].d) * 10, y: MX.y0 + k * MX.rh + (t.id < 0 ? 0 : 8) }; });
  const files = filesOf(Q), fy = {};
  files.forEach((f, j) => { fy[f.i] = MX.y0 + j * MX.fh; });
  return { node, files, fy, h: Math.max(MX.y0 + ST.length * MX.rh + 16, MX.y0 + files.length * MX.fh) + 6 };
}
function mainSvg(Q, ST, L) {
  const N = Q.nodes, stepOf = (id) => ST.findIndex((t) => t.id === id);
  let s = T(0, 12, 'plan · 左上 leaf → 右下 root · 番号 = step', { c: 'm' }) + T(MX.trunk - 10, 12, 'rows out', { c: 'm', a: 'end' }) + T(MX.f0, 12, 'storage', { c: 'm' }) + T(W, 12, 'steps', { c: 'm', a: 'end' });
  N.forEach((nd, i) => { if (nd.parent == null) return; const j = N.findIndex((m) => m.id === nd.parent); s += P([[L.node[i].x + MX.bw, L.node[i].y + 9], [L.node[j].x + MX.bw - 5, L.node[i].y + 9], [L.node[j].x + MX.bw - 5, L.node[j].y]]); });
  const box = (id, name, rows, dashed, tip) => {
    const { x, y } = L.node[id], k = stepOf(id), has = Q.reads.some((r) => r.sid === id);
    return `<g class="nd${has ? ' io' : ''}" data-n="${k}" data-tip="${esc(tip)}">` + R(x, y, MX.bw, 18, { c: 'nb2' + (dashed ? ' dsh' : '') }) + T(x + 6, y + 13, k + 1, { c: 'm s' }) + T(x + 26, y + 13, name, { c: 'w' }) + T(x + MX.bw - 6, y + 13, rows, { a: 'end' }) + '</g>';
  };
  N.forEach((nd, i) => { s += box(i, nd.name, nd.m.output_rows ?? '', false, `step ${stepOf(i) + 1} · ${nd.name}${nd.args ? ' · ' + tidy(nd.args) : ''}`); });
  s += box(-1, 'open', '', true, 'dataset を開き、manifest を読む · plan の外');
  if (L.node[-2]) s += box(-2, 'prep', '', true, 'row(…) の行から vector を取り出す別の検索 · plan の外');
  if (L.node[-3]) s += box(-3, 'unassigned', '', true, 'どの node の read か決められなかった read');
  s += P([[MX.trunk, MX.y0 - 4], [MX.trunk, L.h - 4]], { c: 'ln ax' });
  for (const f of L.files) {
    const F = Q.files[f.i], size = F.size || 1, y = L.fy[f.i], by = y + 15, bw = MX.f1 - MX.f0, xa = (v) => MX.f0 + (v / size) * bw;
    s += T(MX.f0, y + 9, f.label, { c: f.un ? 'w s' : 's', tip: F.path }) + T(MX.f1, y + 9, `${int(F.size)} B`, { c: 'm s', a: 'end' });
    let gi = 0, last = null;
    for (const g of F.segs) {
      if (g.g !== last) { gi++; last = g.g; }
      const cls = g.k === 'meta' ? 'mt' : F.kind === 'data' ? (gi % 2 ? 'da nb' : 'da2 nb') : g.k === 'gbuf' ? 'ix2 nb' : 'ix nb';
      s += R(xa(g.p), by, Math.max(xa(g.p + g.b) - xa(g.p), 0.5), 10, { c: cls, tip: `${g.g} · ${g.r} · offset ${int(g.p)} · ${int(g.b)} B` });
    }
    if (!F.segs.length) s += R(MX.f0, by, bw, 10, { c: 'mt' });
    s += R(MX.f0, by, bw, 10, { c: 'bx' + (f.un ? ' unw' : ''), pe: true });
    const steps = new Set();
    Q.reads.forEach((r, j) => { if (r.file !== f.i || r.start == null) return; const k = stepOf(r.sid); steps.add(k + 1); s += R(xa(r.off), by - 2, Math.max(xa(r.off + r.len) - xa(r.off), 2), 14, { c: 'rd', r: j, tip: `read #${r.n + 1} · step ${k + 1} ${ST[k]?.name} · offset ${int(r.off)} · ${int(r.len)} B · ${r.what}` }); });
    s += T(W, by + 9, [...steps].sort((a, b) => a - b).join(' '), { c: 'm s', a: 'end' });
  }
  return `<svg id="plan" class="fig overall" viewBox="0 0 ${W} ${L.h}" role="img" aria-label="plan と storage">${s}<g id="links"></g><g id="struct"></g></svg>`;
}

// What each plan node does. Lance nodes follow the doc comments in lance 15.0.0 (io/exec/*.rs);
// the others are DataFusion operators. Where the source says nothing, the text says so.
function describe(Q, t) {
  if (t.id === -1) return 'dataset を開き、manifest を読む';
  if (t.id === -2) return 'row(…) の条件に合う行を探し、その行の vector を data file から読む';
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
    <div class="sh2"><details class="ex"><summary>examples</summary><div class="exs">${QUERY_EXAMPLES.map((x) => `<button type="button" class="pill qex" data-q="${esc(x)}" data-tip="入力欄に入れる。実行は「実行」を押したとき">${esc(x)}</button>`).join('')}</div></details></div>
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
  if (!q) return { html: `${head}${form}<p class="muted">クエリを入力して実行すると、plan と、読んだファイルと範囲を 1 枚の図で見られる</p>`, trail: [['Query', to('query')]], after: bindForm };

  const ck = `${ds}|${v}|${q}`;
  if (!QUERY_CACHE.has(ck)) QUERY_CACHE.set(ck, dsApi(ds, '/query', { q, version: v }).catch((e) => { QUERY_CACHE.delete(ck); throw e; }));
  const Rn = await QUERY_CACHE.get(ck);
  if (!hist.includes(q)) sessionStorage.setItem(historyKey(ds), JSON.stringify([q, ...hist].slice(0, 12)));
  const Q = runModel(Rn, overview), ST = stepsOf(Q), L = layoutQ(Q, ST);
  let X = null;
  if (Rn.index) {
    const ik = `${ds}|${v}|${Rn.index}`;
    if (!INDEX_CACHE.has(ik)) INDEX_CACHE.set(ik, dsApi(ds, `/indices/${encodeURIComponent(Rn.index)}`, { version: v }).catch(() => null));
    const D = await INDEX_CACHE.get(ik);
    if (D) X = model(D);
  }
  const total = sum(Q.reads.map((r) => r.len));
  const keys = `<div class="keys">${key('nb2', 'plan node')}${key('ix', 'index file')}${key('da', 'data file')}${key('mt', 'manifest · deletion file · metadata')}${key('rd', 'この step の read')}${key('rd past', '前の step までの read')}${key('frag un', 'unindexed')}<span><svg width="22" height="10"><path d="M0 5H22" class="ln lnk"/></svg>node → file · 推定の割り当て</span></div>`;
  const html = `${head}${form}
  <section class="sec">
    <div class="sh"><h2 id="dtitle"></h2><span style="flex:1"></span>
      <span class="lbl">step</span><span><button type="button" class="pk" data-nav="all">全体</button><button type="button" class="pk" data-nav="prev">前へ</button><span class="pk" id="pos" style="min-width:76px;justify-content:center"></span><button type="button" class="pk" data-nav="next">次へ</button><button type="button" class="pk" data-nav="play">再生</button></span>
    </div>
    <div class="sh2 dline"><span id="ddesc"></span><span class="lbl" id="dargs"></span></div>
    <div class="sh2 dline"><span class="chips" id="dchips"></span></div>
    <div class="sb">${mainSvg(Q, ST, L)}</div>
    <div id="detail"></div>
  </section>
  ${keys}
  <details class="raw"><summary class="lbl" style="cursor:pointer">plan の原文</summary><pre>${esc(Rn.plan_text)}</pre></details>
  ${raw(Rn)}`;

  let timer = null;
  const stop = () => { clearInterval(timer); timer = null; };
  const stepOf = (id) => ST.findIndex((t) => t.id === id);
  const readStep = Q.reads.map((r) => stepOf(r.sid));
  let cur = params.get('step') == null ? -1 : Number(params.get('step'));

  function setSel(si) {
    si = Math.max(-1, Math.min(ST.length - 1, si)); cur = si;
    history.replaceState(null, '', to('query', '', { q, step: si < 0 ? null : si }));
    const plan = document.getElementById('plan');
    plan.classList.toggle('overall', si < 0);
    const mine = si < 0 ? [] : Q.reads.map((r, j) => j).filter((j) => readStep[j] === si);
    const curSet = new Set(mine);
    plan.querySelectorAll('[data-r]').forEach((el) => {
      const j = Number(el.dataset.r), vis = si < 0 || readStep[j] <= si;
      el.style.display = vis ? '' : 'none';
      el.classList.toggle('cur', curSet.has(j)); el.classList.toggle('past', !curSet.has(j));
    });
    plan.querySelectorAll('.nd').forEach((g) => { const k = Number(g.dataset.n); g.classList.toggle('sel', k === si); g.classList.toggle('was', si >= 0 && k < si); });
    // node → files: one trunk, one stub per file. Dashed: the assignment is an estimate.
    let links = '';
    const nd = si >= 0 ? L.node[ST[si].id] : null;
    const ys = [...new Set(mine.map((j) => L.fy[Q.reads[j].file]).filter((y) => y != null).map((y) => y + 20))];
    if (nd && ys.length) {
      const ay = nd.y + 9;
      links += P([[nd.x + MX.bw, ay], [MX.trunk, ay]], { c: 'ln lnk' }) + P([[MX.trunk, Math.min(ay, ...ys)], [MX.trunk, Math.max(ay, ...ys)]], { c: 'ln lnk' });
      for (const y of ys) links += P([[MX.trunk, y], [MX.f0 - 3, y]], { c: 'ln lnk' });
    }
    // An index step opens the structure of that index under the figure, with what its reads fell in.
    const stage = si >= 0 && X && ST[si].id >= 0 ? STAGE[ST[si].name] : 0, sg = document.getElementById('struct');
    let H = L.h, ev = '';
    if (stage) {
      const upto = Q.reads.map((r, j) => ({ ...r, path: Q.files[r.file].path })).filter((r, j) => readStep[j] <= si && Q.files[r.file].index === X.ix.name);
      const ixNodes = Q.nodes.filter((n) => STAGE[n.name] && (n.args.includes(X.ix.name) || n.name === 'MatchQuery'));
      const calc = picked(X, ixNodes), sel = calc ?? touchedFor(X, upto), fn = FIG[X.ix.type];
      const fg = fn(X, { inQuery: true, sel });
      const Y = L.h + 4, word = itemWord(X.ix.type), list = [...sel].sort((a, b) => a - b);
      let e = P([[0, Y], [W, Y]], { c: 'ln ax' }) + T(0, Y + 18, `${X.ix.name} · ${X.ix.type} の中で読んだ所`, { c: 'w' });
      const lines = [
        ['read', `${X.ix.name} の file を ${upto.length} 回 · ${int(sum(upto.map((r) => r.len)))} B`],
        calc ? ['calc', list.length ? `plan の条件と index の中身から、${word} ${list.slice(0, 12).map((i) => itemName(X, i)).join(', ')}${list.length > 12 ? ` ほか ${list.length - 12}` : ''}` : `条件に合う ${word} はない`]
          : ['est', list.length ? `読んだ範囲から、${word} ${list.slice(0, 12).map((i) => itemName(X, i)).join(', ')}${list.length > 12 ? ` ほか ${list.length - 12}` : ''} を読んだと推定` : `${word} を特定できる範囲の read はなかった`],
      ];
      const ps = Q.nodes.map((n) => n.m.partitions_searched).find((x) => x != null);
      if (ps != null && !calc) lines.push(['lance', `lance が数えた partitions_searched は ${ps}`]);
      let ey = Y + 30;
      for (const [tag, text] of lines) {
        e += R(0, ey, 44, 15, { c: tag === 'est' ? 'sk' : 'ix', tip: { est: '推定 · 列のデータのバイトを行数の比で区切って、read の範囲と重ねた', calc: 'plan に書かれた条件を、index の行(page の min / max、key、token)に当てて計算した', read: '記録した read', lance: 'analyze_plan の数値' }[tag] }) + T(22, ey + 11, tag, { a: 'middle', c: 's' });
        const wrap = []; let cs = '', w = 0;
        for (const ch of text) { const cw = ch.charCodeAt(0) > 255 ? 10.6 : 6.3; if (w + cw > 300) { wrap.push(cs); cs = ''; w = 0; } cs += ch; w += cw; }
        wrap.push(cs);
        wrap.forEach((ln, k) => { e += T(52, ey + 11 + k * 14, ln, { c: 's' }); });
        ey += Math.max(wrap.length * 14, 15) + 8;
      }
      const lastY = ys.length ? Math.max(...ys, nd.y + 9) : nd.y + 9;
      links += P([[MX.trunk, lastY], [MX.trunk, Y + 24]], { c: 'ln lnk' });
      sg.innerHTML = e + `<g id="sfig" transform="translate(380 ${Y - 30})">${fg.s}</g>`;
      setStage(stage, document.getElementById('sfig'));
      H = Math.max(Y + fg.h - 30, ey) + 8;
    } else sg.innerHTML = '';
    plan.setAttribute('viewBox', `0 0 ${W} ${H}`);
    document.getElementById('links').innerHTML = links;
    document.getElementById('pos').textContent = si < 0 ? `– / ${ST.length}` : `${si + 1} / ${ST.length}`;
    document.querySelector('[data-nav="all"]').classList.toggle('on', si < 0);
    const node = si >= 0 && ST[si].id >= 0 ? Q.nodes[ST[si].id] : null, m = node ? node.m : {};
    const tot = (js) => int(sum(js.map((j) => Q.reads[j].len)));
    const chip = (a, b, est) => `<span class="mchip${est ? ' est' : ''}"><i>${a}</i>${esc(b)}</span>`;
    const res = Rn.results;
    document.getElementById('dtitle').textContent = si < 0 ? 'Plan → Storage' : `step ${si + 1} · ${ST[si].name}`;
    document.getElementById('ddesc').textContent = si < 0
      ? `→ ${Rn.rows == null ? int(res.total) : int(Rn.rows)} rows · ${Q.nodes.length} nodes · ${Q.reads.length} reads · ${int(total)} B · ${Q.ix ? `${Q.ix.name} · ${Q.ix.index_type}` : 'no index'}`
      : describe(Q, ST[si]);
    document.getElementById('dargs').textContent = node ? tidy(node.args) : '';
    document.getElementById('dchips').innerHTML = si < 0
      ? `<span class="lbl">「次へ」で step を順に進める。木の箱や、file の上の印をクリックしても選べる。</span>`
      : (node ? chip('rows out', m.output_rows ?? '–') + chip('compute', m.elapsed_compute ?? '–') : '') + chip('mapped reads', `${mine.length} · ${tot(mine)} B`, true)
        + (node ? Object.entries(m).filter(([a]) => !['output_rows', 'elapsed_compute'].includes(a)).map(([a, b]) => chip(a, tidy(b))).join('') : '');
    let h = '';
    if (mine.length) {
      h += `<div class="tbl rdlist"><table><tr><th class="num">#</th><th>file</th><th class="num">range</th><th class="num">size</th><th>what</th></tr>${mine.map((j) => {
        const r = Q.reads[j], F = Q.files[r.file];
        const label = F.kind === 'data' ? `data/ · fragment ${F.fragment}` : F.kind === 'index' ? `_indices/ · ${F.index} · ${F.path.split('/').pop()}` : F.path;
        return `<tr><td class="num">${r.n + 1}</td><td class="mono" title="${esc(F.path)}"><span class="sw" style="background:${KCOL[F.kind] ?? KCOL.other}"></span>${esc(label)}</td><td class="num">${r.start == null ? '–' : `${int(r.off)} – ${int(r.off + r.len)}`}</td><td class="num">${r.start == null ? '–' : `${int(r.len)} B`}</td><td class="mono what" data-tip="${esc(r.what)}">${esc(r.what)}</td></tr>`;
      }).join('')}</table></div>`;
    } else if (si >= 0) h += `<div class="sb" style="border-top:1px solid var(--rule)"><span class="lbl">この node は file を読まない</span></div>`;
    if (si < 0 && res.total) {
      const rows = res.total <= res.addrs.length
        ? res.addrs.map(([f, o]) => `(${f}, ${int(o)})${Q.un.has(f) ? ' unindexed' : ''}`)
        : res.per_fragment.map(([f, c]) => `fragment ${f} × ${int(c)}${Q.un.has(f) ? ' unindexed' : ''}`);
      h += `<div class="sh2" style="border-top:1px solid var(--rule)"><span class="lbl">result · row address</span>${rows.map((x) => `<span class="pill${/unindexed/.test(x) ? ' warn' : ''}">${esc(x)}</span>`).join('')}</div>`;
    }
    document.getElementById('detail').innerHTML = h;
  }

  const after = () => {
    bindForm();
    const sec = document.getElementById('plan').closest('section');
    sec.addEventListener('click', (e) => {
      const t = e.target.closest('[data-r],[data-n],[data-nav]');
      if (!t) return;
      if (t.dataset.nav !== 'play') stop();
      if (t.dataset.r != null) setSel(readStep[Number(t.dataset.r)]);
      else if (t.dataset.n != null) setSel(Number(t.dataset.n));
      else if (t.dataset.nav === 'all') setSel(-1);
      else if (t.dataset.nav === 'prev') setSel(cur - 1);
      else if (t.dataset.nav === 'next') setSel(cur + 1);
      else if (t.dataset.nav === 'play') {
        stop();
        if (cur >= ST.length - 1) setSel(-1);
        timer = setInterval(() => { if (cur >= ST.length - 1 || !document.getElementById('plan')) stop(); else setSel(cur + 1); }, 900);
      }
    });
    const onKey = (e) => {
      if (!document.getElementById('plan')) { document.removeEventListener('keydown', onKey); return; }
      if (e.target.closest?.('input')) return;
      if (e.key === 'ArrowRight') { stop(); setSel(cur + 1); } else if (e.key === 'ArrowLeft') { stop(); setSel(cur - 1); }
    };
    document.addEventListener('keydown', onKey);
    hoverKeys(document.getElementById('plan'));
    setSel(cur);
  };
  return { html, trail: [['Query', to('query')]], after };
}
