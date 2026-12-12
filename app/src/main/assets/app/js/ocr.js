// OCR (tesseract.js) with table reconstruction.
import { getOcrWorker } from "./loader.js";
import { canvasToGray, grayToCanvas, findTables, spanAt, upscaleCanvas, deskewCanvas, cleanForOcr } from "./grid.js";
import { cell, table, textBlock, page, joinWrapped } from "./model.js";

function parseTsv(tsv, offX = 0, offY = 0) {
  const words = [];
  for (const line of (tsv || "").split("\n")) {
    const p = line.split("\t");
    if (p.length < 12 || p[0] !== "5") continue;
    const text = p.slice(11).join("\t").trim();
    const conf = parseFloat(p[10]);
    if (!text || conf < 0) continue;
    if (conf < 35 && text.length <= 2 && !/[\p{L}\p{N}]/u.test(text)) continue; // specks
    words.push({
      text, conf,
      block: +p[2], par: +p[3], line: +p[4],
      x: +p[6] + offX, y: +p[7] + offY, w: +p[8], h: +p[9],
    });
  }
  return words;
}

async function recognize(worker, canvas, psm, rectangle) {
  await worker.setParameters({ tessedit_pageseg_mode: String(psm), preserve_interword_spaces: "0" });
  const opts = rectangle ? { rectangle } : {};
  const { data } = await worker.recognize(canvas, opts, { text: true, tsv: true });
  return data;
}

function linesFromWords(ws) {
  ws = [...ws].sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2) || a.x - b.x);
  const lines = [];
  for (const w of ws) {
    const cy = w.y + w.h / 2, L = lines[lines.length - 1];
    if (L && Math.abs(cy - L.cy) < Math.max(w.h, L.h) * 0.6) { L.words.push(w); L.h = Math.max(L.h, w.h); }
    else lines.push({ cy, h: w.h, words: [w] });
  }
  return lines.map((l) => l.words.sort((a, b) => a.x - b.x).map((w) => w.text).join(" "));
}

const median = (arr) => { const s = [...arr].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : 0; };

function textBlockFrom(lineWords, med, W) {
  const lines = lineWords.map((l) => [...l].sort((a, b) => a.x - b.x).map((w) => w.text).join(" "));
  const ws = lineWords.flat();
  let text = lines.join(" ").trim();
  if (!text) return null;
  if (lines.length > 1 && Math.max(...lines.map((l) => l.length)) < 45) text = lines.join("\n");
  const h = median(ws.map((w) => w.h));
  const x0 = Math.min(...ws.map((w) => w.x)), x1 = Math.max(...ws.map((w) => w.x + w.w));
  const size = Math.min(24, Math.max(9, Math.round((11 * h) / med)));
  let align = null;
  if (x1 - x0 < W * 0.7 && Math.abs(x0 - (W - x1)) < W * 0.06) align = "center";
  else if (x0 > W * 0.55) align = "right";
  return textBlock(text, { y: Math.min(...ws.map((w) => w.y)), size, bold: h > med * 1.3, align });
}

function paragraphs(words, W) {
  if (!words.length) return [];
  const med = median(words.map((w) => w.h)) || 1;
  const groups = new Map();
  for (const w of words) {
    const k = w.block + ":" + w.par;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(w);
  }
  const out = [];
  for (const ws of groups.values()) {
    const byLine = new Map();
    for (const w of ws) { if (!byLine.has(w.line)) byLine.set(w.line, []); byLine.get(w.line).push(w); }
    const lines = [...byLine.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
    // split where text size jumps (heading followed by body)
    let run = [], curH = 0;
    const runs = [];
    for (const lw of lines) {
      const lh = median(lw.map((w) => w.h));
      if (run.length && (lh > curH * 1.18 || lh < curH / 1.18)) { runs.push(run); run = []; }
      if (!run.length) curH = lh;
      run.push(lw);
    }
    if (run.length) runs.push(run);
    for (const r of runs) { const b = textBlockFrom(r, med, W); if (b) out.push(b); }
  }
  return out;
}

/**
 * Analyse one page image -> model page (text blocks + rebuilt tables).
 * progress(fraction, label) is optional.
 */
export async function analyzeCanvas(srcCanvas, lang = "eng", progress = () => {}) {
  progress(0.02, "Preparing image");
  let c = upscaleCanvas(srcCanvas);
  c = deskewCanvas(c);
  const { gray, w, h } = canvasToGray(c);
  const clean = cleanForOcr(gray, w, h);
  const cleanCanvas = grayToCanvas(clean, w, h);
  const worker = await getOcrWorker(lang);

  progress(0.1, "Reading text");
  const pageData = await recognize(worker, cleanCanvas, 3);
  const pageWords = parseTsv(pageData.tsv);
  const th = median(pageWords.map((x) => x.h)) || 20;

  progress(0.5, "Finding tables");
  const { tables, hz, vt } = findTables(gray, w, h, th);
  const blocks = [];
  let ti = 0;
  for (const t of tables) {
    ti++;
    progress(0.5 + (0.45 * ti) / tables.length, `Reading table ${ti} of ${tables.length}`);
    // table crop with ruling lines whitened out
    const cw = t.w, ch = t.h, crop = new Uint8Array(cw * ch);
    for (let yy = 0; yy < ch; yy++) for (let xx = 0; xx < cw; xx++) {
      const gi = (t.y + yy) * w + t.x + xx;
      let line = false;
      for (let d = -2; d <= 2 && !line; d++) {
        const a = gi + d, b = gi + d * w;
        if ((hz[a] || vt[a]) || (b >= 0 && b < hz.length && (hz[b] || vt[b]))) line = true;
      }
      crop[yy * cw + xx] = line ? 255 : clean[gi];
    }
    const cropCanvas = grayToCanvas(crop, cw, ch);
    // small print: enlarge the table so decimal points and commas survive OCR
    const up = Math.min(2.5, Math.max(1, 50 / th));
    let ocrCanvas = cropCanvas;
    if (up > 1.15) {
      ocrCanvas = document.createElement("canvas");
      ocrCanvas.width = Math.round(cw * up); ocrCanvas.height = Math.round(ch * up);
      const octx = ocrCanvas.getContext("2d");
      octx.imageSmoothingQuality = "high";
      octx.drawImage(cropCanvas, 0, 0, ocrCanvas.width, ocrCanvas.height);
    }
    const tw = parseTsv((await recognize(worker, ocrCanvas, 11)).tsv).map((q) => {
      const k = ocrCanvas.width / cw;
      return { ...q, x: q.x / k + t.x, y: q.y / k + t.y, w: q.w / k, h: q.h / k };
    });
    const perSpan = new Map(t.spans.map((s) => [s, []]));
    for (const wd of tw) {
      const s = spanAt(t, wd.x + wd.w / 2, wd.y + wd.h / 2);
      if (s) perSpan.get(s).push(wd);
    }
    const cells = [];
    let retries = 0;
    for (const s of t.spans) {
      const ws = perSpan.get(s);
      let text = ws.length ? joinWrapped(linesFromWords(ws)) : "";
      if (!text && retries < 150) {
        // lone digits (S.No "1") are often missed in the table pass: read the cell alone
        const x0 = t.cols[s.c] + 3, x1 = t.cols[s.c + s.cs] - 3, y0 = t.rows[s.r] + 3, y1 = t.rows[s.r + s.rs] - 3;
        if (x1 - x0 > 6 && y1 - y0 > 6) {
          let ink = 0;
          for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) if (crop[yy * cw + xx] < 128) ink++;
          if (ink / ((x1 - x0) * (y1 - y0)) > 0.003) {
            retries++;
            const d = await recognize(worker, cropCanvas, y1 - y0 < 90 ? 7 : 6,
              { left: Math.max(0, x0 - 2), top: Math.max(0, y0 - 2), width: x1 - x0 + 4, height: y1 - y0 + 4 });
            text = joinWrapped((d.text || "").split("\n"));
          }
        }
      }
      let align = null;
      if (ws.length) {
        const cx0 = t.cols[s.c] + t.x, cx1 = t.cols[s.c + s.cs] + t.x, width = cx1 - cx0;
        const lx = Math.min(...ws.map((q) => q.x)) - cx0, rx = cx1 - Math.max(...ws.map((q) => q.x + q.w));
        if (Math.abs(lx - rx) < width * 0.12 && lx > width * 0.15) align = "center";
        else if (rx < lx * 0.5 && lx > width * 0.3) align = "right";
      }
      cells.push(cell(s.r, s.c, s.rs, s.cs, text, { align }));
    }
    const widths = [];
    for (let i = 0; i < t.C; i++) widths.push(t.cols[i + 1] - t.cols[i]);
    blocks.push(table(t.R, t.C, cells, { colWidths: widths, y: t.y }));
  }
  // paragraphs = page words that are not inside a table
  const outside = pageWords.filter((wd) => {
    const cx = wd.x + wd.w / 2, cy = wd.y + wd.h / 2;
    return !tables.some((t) => cx >= t.x - 3 && cx <= t.x + t.w + 3 && cy >= t.y - 3 && cy <= t.y + t.h + 3);
  });
  blocks.push(...paragraphs(outside, w));
  progress(1, "Done");
  return page(blocks, { landscape: w > h * 1.1 });
}

/** text-only PDF (invisible OCR layer) for one page image */
export async function ocrTextLayerPdf(canvas, lang) {
  const worker = await getOcrWorker(lang);
  await worker.setParameters({ tessedit_pageseg_mode: "3" });
  const { data } = await worker.recognize(canvas, { pdfTitle: "OCR", pdfTextOnly: true }, { pdf: true, text: false });
  return new Uint8Array(data.pdf);
}

export { parseTsv };
