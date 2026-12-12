// Digital PDF page -> model page (paragraphs, ruled tables, images), using pdf.js.
import { loadPdfjs } from "./loader.js";
import { canvasToGray, findTables, spanAt } from "./grid.js";
import { analyzeCanvas } from "./ocr.js";
import { cell, table, textBlock, imageBlock, page, joinWrapped } from "./model.js";

const SCALE = 2; // render at 144 dpi for line detection / image crops

export async function renderPage(pdfPage, scale) {
  const viewport = pdfPage.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await pdfPage.render({ canvasContext: ctx, viewport, canvas }).promise;
  return { canvas, viewport };
}

export async function isScannedPage(pdfPage) {
  const tc = await pdfPage.getTextContent();
  const chars = tc.items.reduce((n, it) => n + (it.str || "").trim().length, 0);
  return chars < 25;
}

function mul(m, n) {
  return [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
}

async function imageBoxes(pdfPage, viewport) {
  const pdfjs = await loadPdfjs();
  const OPS = pdfjs.OPS;
  const ops = await pdfPage.getOperatorList();
  let ctm = viewport.transform.slice();
  const stack = [];
  const boxes = [];
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i], args = ops.argsArray[i];
    if (fn === OPS.save) stack.push(ctm.slice());
    else if (fn === OPS.restore) ctm = stack.pop() || ctm;
    else if (fn === OPS.transform) ctm = mul(ctm, args);
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm.slice());
      if (args && Array.isArray(args[0]) && args[0].length === 6) ctm = mul(ctm, args[0]);
    } else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || ctm;
    else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject) {
      const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]]);
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      boxes.push({ x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) });
    }
  }
  return boxes;
}

async function cropPng(canvas, b) {
  const x0 = Math.max(0, Math.floor(b.x0)), y0 = Math.max(0, Math.floor(b.y0));
  const x1 = Math.min(canvas.width, Math.ceil(b.x1)), y1 = Math.min(canvas.height, Math.ceil(b.y1));
  const c = document.createElement("canvas");
  c.width = x1 - x0; c.height = y1 - y0;
  c.getContext("2d").drawImage(canvas, x0, y0, c.width, c.height, 0, 0, c.width, c.height);
  const blob = await new Promise((r) => c.toBlob(r, "image/png"));
  return { data: new Uint8Array(await blob.arrayBuffer()), w: c.width, h: c.height };
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };

function joinFragments(frags) {
  frags.sort((a, b) => a.x0 - b.x0);
  let s = "", lastX = null, fs = 10;
  for (const f of frags) {
    if (lastX !== null && f.x0 - lastX > 0.2 * f.fs && !s.endsWith(" ") && !f.str.startsWith(" ")) s += " ";
    s += f.str;
    lastX = f.x1;
    fs = f.fs;
  }
  return s.replace(/\s+/g, " ").trim();
}

function groupLines(frags) {
  const sorted = [...frags].sort((a, b) => a.base - b.base || a.x0 - b.x0);
  const lines = [];
  for (const f of sorted) {
    const L = lines[lines.length - 1];
    if (L && Math.abs(f.base - L.base) < 0.5 * Math.max(f.fs, L.fs)) { L.frags.push(f); L.fs = Math.max(L.fs, f.fs); }
    else lines.push({ base: f.base, fs: f.fs, frags: [f] });
  }
  for (const L of lines) {
    L.text = joinFragments(L.frags);
    L.x0 = Math.min(...L.frags.map((f) => f.x0));
    L.x1 = Math.max(...L.frags.map((f) => f.x1));
    L.bold = L.frags.filter((f) => f.str.trim()).every((f) => f.bold);
    L.top = L.base - L.fs * 0.8;
  }
  return lines.filter((L) => L.text);
}

/** Convert one digital PDF page. */
export async function analyzePdfPage(pdfPage, opts = {}) {
  const { canvas, viewport } = await renderPage(pdfPage, SCALE);
  const tc = await pdfPage.getTextContent();
  const W = canvas.width, H = canvas.height;

  const frags = [];
  for (const it of tc.items) {
    if (!it.str) continue;
    const t = it.transform;
    if (Math.abs(t[1]) > 0.01 || Math.abs(t[2]) > 0.01) continue; // rotated text: skip
    const [x, y] = viewport.convertToViewportPoint(t[4], t[5]);
    const fs = Math.hypot(t[2], t[3]) * SCALE || it.height * SCALE || 10;
    let fontName = "";
    try { fontName = pdfPage.commonObjs.get(it.fontName)?.name || ""; } catch (e) { /* font not loaded */ }
    const famStyle = (tc.styles[it.fontName] || {}).fontFamily || "";
    frags.push({
      str: it.str, x0: x, x1: x + it.width * SCALE, base: y, fs,
      bold: /bold|black|heavy|semibold|demi/i.test(fontName + " " + famStyle),
    });
  }
  const th = median(frags.map((f) => f.fs)) || 20;
  const { gray, w, h } = canvasToGray(canvas);
  const { tables } = findTables(gray, w, h, th);

  const blocks = [];
  const inTable = new Set();
  for (const t of tables) {
    const per = new Map(t.spans.map((s) => [s, []]));
    for (const f of frags) {
      const s = spanAt(t, (f.x0 + f.x1) / 2, f.base - f.fs * 0.3);
      if (s) { per.get(s).push(f); inTable.add(f); }
    }
    const cells = t.spans.map((s) => {
      const fr = per.get(s);
      const lines = groupLines(fr);
      const text = joinWrapped(lines.map((l) => l.text));
      let align = null;
      if (lines.length) {
        const cx0 = t.x + t.cols[s.c], cx1 = t.x + t.cols[s.c + s.cs], width = cx1 - cx0;
        const lx = Math.min(...lines.map((l) => l.x0)) - cx0, rx = cx1 - Math.max(...lines.map((l) => l.x1));
        if (Math.abs(lx - rx) < width * 0.12 && lx > width * 0.12) align = "center";
        else if (rx < lx * 0.5 && lx > width * 0.3) align = "right";
      }
      const bold = lines.length > 0 && lines.every((l) => l.bold);
      return cell(s.r, s.c, s.rs, s.cs, text, { align, bold });
    });
    const widths = [];
    for (let i = 0; i < t.C; i++) widths.push(t.cols[i + 1] - t.cols[i]);
    const firstRow = cells.filter((c) => c.r === 0 && c.text);
    blocks.push(table(t.R, t.C, cells, {
      colWidths: widths, y: t.y,
      headerRows: firstRow.length && firstRow.every((c) => c.bold) ? 1 : 0,
    }));
  }

  // paragraphs from text outside tables
  const lines = groupLines(frags.filter((f) => !inTable.has(f)));
  let para = null;
  const flush = () => {
    if (!para) return;
    const text = para.lines.length > 1 && Math.max(...para.lines.map((l) => l.text.length)) < 45 && para.lines.length <= 6
      ? para.lines.map((l) => l.text).join("\n")
      : joinWrapped(para.lines.map((l) => l.text));
    const x0 = Math.min(...para.lines.map((l) => l.x0)), x1 = Math.max(...para.lines.map((l) => l.x1));
    let align = null;
    if (x1 - x0 < W * 0.7 && Math.abs(x0 - (W - x1)) < W * 0.05) align = "center";
    else if (x0 > W * 0.55) align = "right";
    blocks.push(textBlock(text, {
      y: para.lines[0].top, size: Math.round((para.fs / SCALE) * 2) / 2, bold: para.bold, align,
    }));
    para = null;
  };
  for (const L of lines) {
    const same = para && Math.abs(L.fs - para.fs) < para.fs * 0.12 && L.bold === para.bold &&
      L.base - para.last.base < para.fs * 1.75 && Math.abs(L.x0 - para.last.x0) < para.fs * 3;
    if (!same) { flush(); para = { lines: [], fs: L.fs, bold: L.bold }; }
    para.lines.push(L);
    para.last = L;
  }
  flush();

  // images
  if (opts.images !== false) {
    for (const b of await imageBoxes(pdfPage, viewport)) {
      const bw = b.x1 - b.x0, bh = b.y1 - b.y0;
      if (bw < 24 || bh < 24 || (bw > W * 0.95 && bh > H * 0.95)) continue;
      if (tables.some((t) => b.x0 >= t.x - 2 && b.x1 <= t.x + t.w + 2 && b.y0 >= t.y - 2 && b.y1 <= t.y + t.h + 2)) continue;
      const img = await cropPng(canvas, b);
      blocks.push(imageBlock(img.data, img.w, img.h, { y: b.y0, ptW: bw / SCALE, ptH: bh / SCALE }));
    }
  }
  return page(blocks, { landscape: W > H, pt: { w: W / SCALE, h: H / SCALE } });
}

/** Scanned page: render at ~300 dpi and OCR. */
export async function ocrPdfPage(pdfPage, lang, progress) {
  const vp = pdfPage.getViewport({ scale: 1 });
  const scale = Math.min(300 / 72, 3600 / Math.max(vp.width, vp.height));
  const { canvas } = await renderPage(pdfPage, scale);
  return analyzeCanvas(canvas, lang, progress);
}
