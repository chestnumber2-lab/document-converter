// PDF utilities: images -> PDF, merge, extract pages, PDF -> images, searchable PDF.
import { loadPdfLib, loadJSZip, openPdf } from "./loader.js";
import { renderPage } from "./pdfread.js";
import { ocrTextLayerPdf } from "./ocr.js";

export async function loadPdfLibDoc(file) {
  const { PDFDocument } = await loadPdfLib();
  try {
    return await PDFDocument.load(await file.arrayBuffer());
  } catch (e) {
    if (/encrypt/i.test(String(e && e.message))) {
      throw new Error(`${file.name} is password protected. Remove the protection first (open it and print/save a copy).`);
    }
    throw e;
  }
}

function jpegOrientation(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint16(0) !== 0xffd8) return 1;
  let off = 2;
  while (off + 4 < v.byteLength) {
    const marker = v.getUint16(off), len = v.getUint16(off + 2);
    if (marker === 0xffe1 && v.getUint32(off + 4) === 0x45786966) {
      const t = off + 10, le = v.getUint16(t) === 0x4949;
      const ifd = t + v.getUint32(t + 4, le), n = v.getUint16(ifd, le);
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12;
        if (v.getUint16(e, le) === 0x0112) return v.getUint16(e + 8, le);
      }
      return 1;
    }
    if ((marker & 0xff00) !== 0xff00) break;
    off += 2 + len;
  }
  return 1;
}

export async function imageToCanvas(file) {
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch (e) {
    throw new Error(`Can't read ${file.name} in this browser. Use JPG, PNG, WEBP, BMP or GIF.`);
  }
  const c = document.createElement("canvas");
  c.width = bmp.width; c.height = bmp.height;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0);
  bmp.close && bmp.close();
  return c;
}

const toBytes = async (canvas, type = "image/png", q = 0.92) =>
  new Uint8Array(await (await new Promise((r) => canvas.toBlob(r, type, q))).arrayBuffer());

export async function imagesToPdf(files, { pageSize = "a4", ocr = false, lang = "eng" } = {}, progress = () => {}) {
  const { PDFDocument } = await loadPdfLib();
  const out = await PDFDocument.create();
  let i = 0;
  for (const f of files) {
    progress(i / files.length, `Image ${i + 1} of ${files.length}`);
    i++;
    const raw = new Uint8Array(await f.arrayBuffer());
    const isJpeg = raw[0] === 0xff && raw[1] === 0xd8;
    let img, canvas = null;
    if (isJpeg && jpegOrientation(raw) === 1) img = await out.embedJpg(raw); // embedded as-is, no quality loss
    else {
      canvas = await imageToCanvas(f);
      img = isJpeg ? await out.embedJpg(await toBytes(canvas, "image/jpeg", 0.92)) : await out.embedPng(await toBytes(canvas));
    }
    const iw = img.width, ih = img.height;
    let pw, ph, x, y, w, h;
    if (pageSize === "a4") {
      [pw, ph] = iw > ih ? [841.89, 595.28] : [595.28, 841.89];
      const m = 22.7, s = Math.min((pw - 2 * m) / iw, (ph - 2 * m) / ih);
      w = iw * s; h = ih * s; x = (pw - w) / 2; y = (ph - h) / 2;
    } else {
      pw = (iw * 72) / 96; ph = (ih * 72) / 96; x = 0; y = 0; w = pw; h = ph;
    }
    const pg = out.addPage([pw, ph]);
    pg.drawImage(img, { x, y, width: w, height: h });
    if (ocr) {
      progress((i - 0.5) / files.length, `OCR on image ${i} of ${files.length}`);
      canvas = canvas || (await imageToCanvas(f));
      const layer = await ocrTextLayerPdf(canvas, lang);
      const [emb] = await out.embedPdf(layer, [0]);
      pg.drawPage(emb, { x, y, width: w, height: h });
    }
  }
  return new Blob([await out.save()], { type: "application/pdf" });
}

export async function mergePdfs(files) {
  const { PDFDocument } = await loadPdfLib();
  const out = await PDFDocument.create();
  for (const f of files) {
    const src = await loadPdfLibDoc(f);
    (await out.copyPages(src, src.getPageIndices())).forEach((p) => out.addPage(p));
  }
  return new Blob([await out.save()], { type: "application/pdf" });
}

export function parsePages(spec, n) {
  spec = String(spec || "").toLowerCase().replace(/\s+/g, "").replace(/last/g, "end");
  if (!spec) throw new Error("Enter the pages to extract, e.g. 1,3,5-8");
  const out = [];
  for (const part of spec.split(",")) {
    if (!part) continue;
    let rng;
    const m = /^(\d+|end)?-(\d+|end)?$/.exec(part);
    if (m) {
      const a = m[1] === undefined ? 1 : m[1] === "end" ? n : +m[1];
      const b = m[2] === undefined || m[2] === "end" ? n : +m[2];
      rng = [];
      if (a <= b) for (let p = a; p <= b; p++) rng.push(p); else for (let p = a; p >= b; p--) rng.push(p);
    } else if (/^(\d+|end)$/.test(part)) rng = [part === "end" ? n : +part];
    else throw new Error(`Could not read page range '${part}'. Use e.g. 1,3,5-8 or 10-end`);
    for (const p of rng) {
      if (p < 1 || p > n) throw new Error(`Page ${p} does not exist - this PDF has ${n} pages.`);
      out.push(p - 1);
    }
  }
  if (!out.length) throw new Error("No pages selected.");
  return out;
}

/** returns [{name, blob}] */
export async function extractPages(file, { pages, action = "keep", output = "single" }, stem) {
  const { PDFDocument } = await loadPdfLib();
  const src = await loadPdfLibDoc(file);
  const n = src.getPageCount();
  let idx = parsePages(pages, n);
  if (action === "remove") {
    const drop = new Set(idx);
    idx = src.getPageIndices().filter((i) => !drop.has(i));
    if (!idx.length) throw new Error("That would remove every page.");
  }
  const label = String(pages).replace(/\s+/g, "").replace(/,/g, "_").slice(0, 40);
  if (output === "separate" && action !== "remove") {
    const res = [];
    for (const i of idx) {
      const d = await PDFDocument.create();
      const [p] = await d.copyPages(src, [i]);
      d.addPage(p);
      res.push({ name: `${stem}_page${String(i + 1).padStart(3, "0")}.pdf`, blob: new Blob([await d.save()], { type: "application/pdf" }) });
    }
    return res;
  }
  const d = await PDFDocument.create();
  (await d.copyPages(src, idx)).forEach((p) => d.addPage(p));
  const suffix = action === "remove" ? `without_${label}` : `pages_${label}`;
  return [{ name: `${stem}_${suffix}.pdf`, blob: new Blob([await d.save()], { type: "application/pdf" }) }];
}

export async function pdfToImages(file, { dpi = 200, password } = {}, stem, progress = () => {}) {
  const pdf = await openPdf(await file.arrayBuffer(), password);
  const res = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    progress((i - 1) / pdf.numPages, `Page ${i} of ${pdf.numPages}`);
    const { canvas } = await renderPage(await pdf.getPage(i), dpi / 72);
    res.push({ name: `${stem}_page${String(i).padStart(3, "0")}.png`, blob: await new Promise((r) => canvas.toBlob(r, "image/png")) });
  }
  if (res.length === 1) res[0].name = `${stem}.png`;
  return res;
}

export async function searchablePdf(file, { lang = "eng", skipText = true, password } = {}, progress = () => {}) {
  const { PDFDocument } = await loadPdfLib();
  const bytes = await file.arrayBuffer();
  const pdf = await openPdf(bytes.slice(0), password);
  const src = await loadPdfLibDoc(file);
  const out = await PDFDocument.create();
  const copied = await out.copyPages(src, src.getPageIndices());
  for (let i = 0; i < copied.length; i++) {
    progress(i / copied.length, `OCR page ${i + 1} of ${copied.length}`);
    const pg = out.addPage(copied[i]);
    const pjs = await pdf.getPage(i + 1);
    if (skipText) {
      const tc = await pjs.getTextContent();
      if (tc.items.reduce((n, it) => n + (it.str || "").trim().length, 0) >= 25) continue;
    }
    const vp1 = pjs.getViewport({ scale: 1, rotation: 0 });
    const scale = Math.min(300 / 72, 3600 / Math.max(vp1.width, vp1.height));
    const viewport = pjs.getViewport({ scale, rotation: 0 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    await pjs.render({ canvasContext: ctx, viewport, canvas }).promise;
    const layer = await ocrTextLayerPdf(canvas, lang);
    const [emb] = await out.embedPdf(layer, [0]);
    const box = pg.getCropBox();
    pg.drawPage(emb, { x: box.x, y: box.y, width: box.width, height: box.height });
  }
  return new Blob([await out.save()], { type: "application/pdf" });
}
