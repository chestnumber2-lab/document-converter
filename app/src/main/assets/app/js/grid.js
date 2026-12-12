// Ruled-table detection on a page image (port of the server's OpenCV logic).
// Works on rendered PDF pages, scans and phone photos.
//
//  1. dark-pixel mask (adaptive threshold)
//  2. long horizontal / vertical runs = candidate lines
//  3. keep only lines that touch >= 2 perpendicular lines (drops Devanagari
//     head-lines, underlines, letter stems)
//  4. connected regions = tables; a photo's page border is peeled off
//  5. row/column line positions -> grid; missing line segments -> merged cells

// ------------------------------------------------------------- basics ---
export function canvasToGray(canvas) {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const { width: w, height: h } = canvas;
  const d = ctx.getImageData(0, 0, w, h).data;
  const g = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) {
    const a = d[j + 3] / 255;
    const v = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
    g[i] = a < 1 ? v * a + 255 * (1 - a) : v;
  }
  return { gray: g, w, h };
}

export function grayToCanvas(gray, w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  const img = ctx.createImageData(w, h);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
    img.data[j] = img.data[j + 1] = img.data[j + 2] = gray[i];
    img.data[j + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

/** dark mask via mean adaptive threshold (window 15, C = 2) */
function darkMask(gray, w, h) {
  const I = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += gray[y * w + x];
      I[(y + 1) * (w + 1) + x + 1] = I[y * (w + 1) + x + 1] + row;
    }
  }
  const r = 7;
  const m = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const s = I[y1 * (w + 1) + x1] - I[y0 * (w + 1) + x1] - I[y1 * (w + 1) + x0] + I[y0 * (w + 1) + x0];
      const mean = s / ((y1 - y0) * (x1 - x0));
      const v = gray[y * w + x];
      if (v < mean - 2 && v < 215) m[y * w + x] = 1;
    }
  }
  return m;
}

/** keep pixels in horizontal (or vertical) runs >= minLen; gaps <= bridge are closed */
function runMask(bw, w, h, minLen, horizontal, bridge = 3) {
  const out = new Uint8Array(w * h);
  const outer = horizontal ? h : w, inner = horizontal ? w : h;
  const idx = horizontal ? (o, i) => o * w + i : (o, i) => i * w + o;
  for (let o = 0; o < outer; o++) {
    let start = -1, lastOn = -100;
    for (let i = 0; i <= inner; i++) {
      const on = i < inner && bw[idx(o, i)];
      if (on) {
        if (start < 0 || i - lastOn > bridge + 1) {
          if (start >= 0 && lastOn - start + 1 >= minLen) for (let k = start; k <= lastOn; k++) out[idx(o, k)] = 1;
          start = i;
        }
        lastOn = i;
      }
    }
    if (start >= 0 && lastOn - start + 1 >= minLen) for (let k = start; k <= lastOn; k++) out[idx(o, k)] = 1;
  }
  return out;
}

function dilate(m, w, h, rx, ry) {
  let tmp = new Uint8Array(w * h);
  if (rx > 0) {
    for (let y = 0; y < h; y++) {
      let last = -1e9;
      for (let x = 0; x < w; x++) if (m[y * w + x]) last = x;
        else if (x - last <= rx) tmp[y * w + x] = 1;
      last = 1e9;
      for (let x = w - 1; x >= 0; x--) if (m[y * w + x]) { last = x; tmp[y * w + x] = 1; }
        else if (last - x <= rx) tmp[y * w + x] = 1;
    }
  } else tmp.set(m);
  if (ry <= 0) return tmp;
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let last = -1e9;
    for (let y = 0; y < h; y++) if (tmp[y * w + x]) last = y;
      else if (y - last <= ry) out[y * w + x] = 1;
    last = 1e9;
    for (let y = h - 1; y >= 0; y--) if (tmp[y * w + x]) { last = y; out[y * w + x] = 1; }
      else if (last - y <= ry) out[y * w + x] = 1;
  }
  return out;
}

/** keep runs of `mask` that meet the perpendicular mask in >= 2 separate places */
function touching(mask, other, w, h, horizontal) {
  const od = dilate(other, w, h, 4, 4);
  const out = new Uint8Array(w * h);
  const outer = horizontal ? h : w, inner = horizontal ? w : h;
  const idx = horizontal ? (o, i) => o * w + i : (o, i) => i * w + o;
  for (let o = 0; o < outer; o++) {
    let i = 0;
    while (i < inner) {
      if (!mask[idx(o, i)]) { i++; continue; }
      const s = i;
      let clusters = 0, last = -100;
      while (i < inner && mask[idx(o, i)]) {
        if (od[idx(o, i)]) {
          if (i - last > 10) clusters++;
          last = i;
        }
        i++;
      }
      if (clusters >= 2) for (let k = s; k < i; k++) out[idx(o, k)] = 1;
    }
  }
  return out;
}

export function lineMasks(gray, w, h, textHeight) {
  const bw = darkMask(gray, w, h);
  const th = Math.max(8, textHeight || 20);
  let hz = runMask(bw, w, h, Math.max(Math.floor(w / 45), 25, th * 2), true);
  let vt = runMask(bw, w, h, Math.max(Math.floor(h / 70), 20, Math.round(th * 2.2)), false);
  hz = dilate(hz, w, h, 0, 1);
  vt = dilate(vt, w, h, 1, 0);
  hz = touching(hz, vt, w, h, true);
  vt = touching(vt, hz, w, h, false);
  return { hz, vt };
}

// ------------------------------------------------------ table regions ---
function crop(m, w, x, y, cw, ch) {
  const out = new Uint8Array(cw * ch);
  for (let r = 0; r < ch; r++) out.set(m.subarray((y + r) * w + x, (y + r) * w + x + cw), r * cw);
  return out;
}

function regions(hz, vt, w, h) {
  const f = 4, sw = Math.ceil(w / f), sh = Math.ceil(h / f);
  const s = new Uint8Array(sw * sh);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (hz[i] || vt[i]) s[((y / f) | 0) * sw + ((x / f) | 0)] = 1;
  }
  const seen = new Uint8Array(sw * sh), out = [], stack = [];
  for (let p = 0; p < s.length; p++) {
    if (!s[p] || seen[p]) continue;
    let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
    stack.push(p); seen[p] = 1;
    while (stack.length) {
      const q = stack.pop(), qx = q % sw, qy = (q / sw) | 0;
      if (qx < x0) x0 = qx; if (qx > x1) x1 = qx; if (qy < y0) y0 = qy; if (qy > y1) y1 = qy;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = qx + dx, ny = qy + dy;
        if (nx < 0 || ny < 0 || nx >= sw || ny >= sh) continue;
        const n = ny * sw + nx;
        if (s[n] && !seen[n]) { seen[n] = 1; stack.push(n); }
      }
    }
    const X = x0 * f, Y = y0 * f;
    out.push({ x: X, y: Y, w: Math.min(w, (x1 + 1) * f) - X, h: Math.min(h, (y1 + 1) * f) - Y });
  }
  return out;
}

function positions(proj, minLen) {
  const out = [];
  let start = -1, prev = -10;
  for (let i = 0; i < proj.length; i++) {
    if (proj[i] >= minLen) {
      if (start < 0) start = i;
      else if (i - prev > 4) { out.push(Math.round((start + prev) / 2)); start = i; }
      prev = i;
    }
  }
  if (start >= 0) out.push(Math.round((start + prev) / 2));
  return out;
}

function dropFrame(m, w, h, horizontal) {
  const out = m.slice();
  if (horizontal) {
    for (let y = 0; y < h; y++) {
      if (y >= 0.05 * h && y <= 0.95 * h) continue;
      let x = 0;
      while (x < w) {
        if (!out[y * w + x]) { x++; continue; }
        const s = x;
        while (x < w && out[y * w + x]) x++;
        if (x - s > 0.5 * w) out.fill(0, y * w + s, y * w + x);
      }
    }
  } else {
    for (let x = 0; x < w; x++) {
      if (x >= 0.05 * w && x <= 0.95 * w) continue;
      let y = 0;
      while (y < h) {
        if (!out[y * w + x]) { y++; continue; }
        const s = y;
        while (y < h && out[y * w + x]) y++;
        if (y - s > 0.5 * h) for (let k = s; k < y; k++) out[k * w + x] = 0;
      }
    }
  }
  return out;
}

function tablesIn(hz, vt, w, h, ox, oy, W, H, depth) {
  const res = [];
  for (const r of regions(hz, vt, w, h)) {
    if (r.w < W * 0.12 || r.h < 25) continue;
    const sh = crop(hz, w, r.x, r.y, r.w, r.h);
    const sv = crop(vt, w, r.x, r.y, r.w, r.h);
    if (depth === 0 && r.w * r.h > 0.6 * W * H) {
      // probably the edge of a photographed page: peel it off and look inside
      const inner = tablesIn(dropFrame(sh, r.w, r.h, true), dropFrame(sv, r.w, r.h, false),
        r.w, r.h, ox + r.x, oy + r.y, W, H, 1);
      if (inner.length && !inner.some((t) => t.w * t.h > 0.5 * r.w * r.h)) { res.push(...inner); continue; }
    }
    const projR = new Int32Array(r.h), projC = new Int32Array(r.w);
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
      if (sh[y * r.w + x]) projR[y]++;
      if (sv[y * r.w + x]) projC[x]++;
    }
    let rows = positions(projR, Math.max(r.w * 0.06, 30));
    let cols = positions(projC, Math.max(r.h * 0.06, 15));
    if (rows.length < 2 || cols.length < 2) continue;
    if (cols[0] > 15) cols = [0, ...cols];
    if (cols[cols.length - 1] < r.w - 15) cols = [...cols, r.w - 1];
    if (rows[0] > 15) rows = [0, ...rows];
    if (rows[rows.length - 1] < r.h - 15) rows = [...rows, r.h - 1];
    res.push({ x: ox + r.x, y: oy + r.y, w: r.w, h: r.h, rows, cols, sh, sv });
  }
  return res;
}

export function findTables(gray, w, h, textHeight) {
  const { hz, vt } = lineMasks(gray, w, h, textHeight);
  const tables = tablesIn(hz, vt, w, h, 0, 0, w, h, 0);
  for (const t of tables) t.spans = buildSpans(t);
  return { tables, hz, vt };
}

// ------------------------------------------------------- merged cells ---
function coverage(m, mw, mh, x0, x1, y0, y1, alongY) {
  x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(mw, x1); y1 = Math.min(mh, y1);
  if (x1 <= x0 || y1 <= y0) return 0;
  let hit = 0, n = 0;
  if (alongY) {
    for (let y = y0; y < y1; y++) { n++; for (let x = x0; x < x1; x++) if (m[y * mw + x]) { hit++; break; } }
  } else {
    for (let x = x0; x < x1; x++) { n++; for (let y = y0; y < y1; y++) if (m[y * mw + x]) { hit++; break; } }
  }
  return n ? hit / n : 0;
}

function buildSpans(t) {
  const { rows, cols, sh, sv, w, h } = t;
  const R = rows.length - 1, C = cols.length - 1;
  const parent = Array.from({ length: R * C }, (_, i) => i);
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const union = (a, b) => { parent[find(a)] = find(b); };
  for (let r = 0; r < R; r++) {
    const y0 = rows[r], y1 = rows[r + 1], pad = Math.max(2, ((y1 - y0) / 6) | 0);
    for (let c = 0; c < C - 1; c++) {
      const x = cols[c + 1];
      if (coverage(sv, w, h, x - 4, x + 5, y0 + pad, y1 - pad, true) < 0.5) union(r * C + c, r * C + c + 1);
    }
  }
  for (let c = 0; c < C; c++) {
    const x0 = cols[c], x1 = cols[c + 1], pad = Math.max(2, ((x1 - x0) / 6) | 0);
    for (let r = 0; r < R - 1; r++) {
      const y = rows[r + 1];
      if (coverage(sh, w, h, x0 + pad, x1 - pad, y - 4, y + 5, false) < 0.5) union(r * C + c, (r + 1) * C + c);
    }
  }
  const groups = new Map();
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
    const k = find(r * C + c);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push([r, c]);
  }
  const spans = [], taken = new Set();
  for (const m of groups.values()) {
    const rs = m.map((p) => p[0]), cs = m.map((p) => p[1]);
    const r0 = Math.min(...rs), r1 = Math.max(...rs), c0 = Math.min(...cs), c1 = Math.max(...cs);
    if (m.length === (r1 - r0 + 1) * (c1 - c0 + 1)) {
      spans.push({ r: r0, c: c0, rs: r1 - r0 + 1, cs: c1 - c0 + 1 });
      m.forEach(([a, b]) => taken.add(a * C + b));
    }
  }
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) if (!taken.has(r * C + c)) spans.push({ r, c, rs: 1, cs: 1 });
  t.R = R;
  t.C = C;
  return spans;
}

/** which span (cell) a point inside table t falls in, or null */
export function spanAt(t, px, py) {
  const lx = px - t.x, ly = py - t.y;
  let ri = -1, ci = -1;
  for (let i = 0; i < t.rows.length - 1; i++) if (ly >= t.rows[i] && ly < t.rows[i + 1]) { ri = i; break; }
  for (let i = 0; i < t.cols.length - 1; i++) if (lx >= t.cols[i] && lx < t.cols[i + 1]) { ci = i; break; }
  if (ri < 0 || ci < 0) return null;
  if (!t._owner) {
    t._owner = new Map();
    for (const s of t.spans) for (let r = s.r; r < s.r + s.rs; r++) for (let c = s.c; c < s.c + s.cs; c++) t._owner.set(r * t.C + c, s);
  }
  return t._owner.get(ri * t.C + ci) || null;
}

// ------------------------------------------------- page preprocessing ---
export function upscaleCanvas(canvas, target = 2600) {
  const m = Math.max(canvas.width, canvas.height);
  if (m >= 2200) return canvas;
  const s = Math.min(2, target / m);
  const c = document.createElement("canvas");
  c.width = Math.round(canvas.width * s);
  c.height = Math.round(canvas.height * s);
  const ctx = c.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(canvas, 0, 0, c.width, c.height);
  return c;
}

/** small-angle deskew (-5..5 deg) using projection-profile variance */
export function deskewCanvas(canvas) {
  const sw = Math.max(200, Math.round(canvas.width / 4)), shh = Math.round(canvas.height * sw / canvas.width);
  const small = document.createElement("canvas");
  small.width = sw; small.height = shh;
  const sctx = small.getContext("2d", { willReadFrequently: true });
  let best = 0, bestScore = -1;
  for (let a = -5; a <= 5.001; a += 0.25) {
    sctx.save();
    sctx.fillStyle = "#fff";
    sctx.fillRect(0, 0, sw, shh);
    sctx.translate(sw / 2, shh / 2);
    sctx.rotate((a * Math.PI) / 180);
    sctx.drawImage(canvas, -sw / 2, -shh / 2, sw, shh);
    sctx.restore();
    const d = sctx.getImageData(0, 0, sw, shh).data;
    const rows = new Float64Array(shh);
    for (let y = 0; y < shh; y++) { let s = 0; for (let x = 0; x < sw; x++) if (d[(y * sw + x) * 4] < 128) s++; rows[y] = s; }
    let mean = 0; for (const v of rows) mean += v; mean /= shh;
    let v2 = 0; for (const v of rows) v2 += (v - mean) ** 2;
    if (v2 > bestScore) { bestScore = v2; best = a; }
  }
  if (Math.abs(best) < 0.3) return canvas;
  const c = document.createElement("canvas");
  c.width = canvas.width; c.height = canvas.height;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((best * Math.PI) / 180);
  ctx.drawImage(canvas, -c.width / 2, -c.height / 2);
  return c;
}

/** flatten uneven lighting (phone photos) and binarize with Otsu, for OCR */
export function cleanForOcr(gray, w, h) {
  const f = 8, sw = Math.ceil(w / f), sh = Math.ceil(h / f);
  const small = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    let mx = 0;
    for (let yy = y * f; yy < Math.min(h, y * f + f); yy++) for (let xx = x * f; xx < Math.min(w, x * f + f); xx++) {
      const v = gray[yy * w + xx]; if (v > mx) mx = v;
    }
    small[y * sw + x] = mx;
  }
  // max filter over ~1/30 of the page (background estimate)
  const k = Math.max(3, Math.round(Math.min(w, h) / 30 / f));
  const tmp = new Uint8Array(sw * sh), bg = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    let mx = 0; for (let d = -k; d <= k; d++) { const xx = x + d; if (xx >= 0 && xx < sw && small[y * sw + xx] > mx) mx = small[y * sw + xx]; }
    tmp[y * sw + x] = mx;
  }
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    let mx = 0; for (let d = -k; d <= k; d++) { const yy = y + d; if (yy >= 0 && yy < sh && tmp[yy * sw + x] > mx) mx = tmp[yy * sw + x]; }
    bg[y * sw + x] = mx;
  }
  const norm = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const b = Math.max(1, bg[((y / f) | 0) * sw + ((x / f) | 0)]);
    norm[y * w + x] = Math.min(255, Math.round((gray[y * w + x] * 255) / b));
  }
  // light 3x3 gaussian blur (1-2-1) before thresholding: keeps decimal points and thin strokes
  const flat = new Uint8Array(w * h), hist = new Float64Array(256);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const ym = y > 0 ? y - 1 : y, yp = y < h - 1 ? y + 1 : y, xm = x > 0 ? x - 1 : x, xp = x < w - 1 ? x + 1 : x;
    const v = (norm[ym * w + xm] + 2 * norm[ym * w + x] + norm[ym * w + xp] +
      2 * norm[y * w + xm] + 4 * norm[y * w + x] + 2 * norm[y * w + xp] +
      norm[yp * w + xm] + 2 * norm[yp * w + x] + norm[yp * w + xp]) >> 4;
    flat[y * w + x] = v; hist[v]++;
  }
  // Otsu
  const total = w * h;
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF, between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; thr = t; }
  }
  for (let i = 0; i < flat.length; i++) flat[i] = flat[i] > thr ? 255 : 0;
  return flat;
}
