// DocConvert (browser edition) - UI and tool registry.
import { openPdf, loadJSZip, setOcrProgress } from "./loader.js";
import { analyzePdfPage, ocrPdfPage, isScannedPage } from "./pdfread.js";
import { analyzeCanvas } from "./ocr.js";
import { writeDocx, writeXlsx } from "./writers.js";
import { excelPages, docxTables, wordToPdf, excelToPdf } from "./office.js";
import { imagesToPdf, mergePdfs, extractPages, pdfToImages, searchablePdf, imageToCanvas } from "./pdftools.js";
import { page, baseName } from "./model.js";

const IMG = [".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif"];
const LANG = { name: "lang", label: "OCR language", type: "select", default: "eng",
  choices: [["eng", "English"], ["hin", "Hindi"], ["eng+hin", "English + Hindi"]] };
const PASS = { name: "password", label: "PDF password (if any)", type: "password", default: "" };
const on = (v) => v === true || v === "1";

// ----------------------------------------------------------- tools ---
async function pdfPages(file, opts, progress, { images = true, onlyTables = false } = {}) {
  const pdf = await openPdf(await file.arrayBuffer(), opts.password);
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const p = await pdf.getPage(i);
    const sub = (f, label) => progress((i - 1 + f) / pdf.numPages, `Page ${i} of ${pdf.numPages}: ${label}`);
    const scanned = opts.mode === "ocr" || (opts.mode !== "layout" && (await isScannedPage(p)));
    const pg = scanned ? await ocrPdfPage(p, opts.lang, sub) : await analyzePdfPage(p, { images: images && !onlyTables });
    pg.title = `Page ${i}`;
    sub(1, "done");
    pages.push(pg);
  }
  return pages;
}

const TOOLS = [
  { id: "pdf2word", name: "PDF → Word", group: "Popular", icon: "📝", accept: [".pdf"],
    desc: "Editable .docx: text, images and ruled tables rebuilt as real Word tables (merged cells kept). Scanned PDFs are OCR'd.",
    options: [{ name: "mode", label: "Method", type: "select", default: "auto",
      choices: [["auto", "Auto (OCR only scanned pages)"], ["layout", "Digital PDF (no OCR)"], ["ocr", "Force OCR (scans / photos)"]] }, LANG, PASS],
    async run(file, o, pr) { return [{ name: baseName(file.name) + ".docx", blob: await writeDocx(await pdfPages(file, o, pr)) }]; } },

  { id: "word2pdf", name: "Word → PDF", group: "Popular", icon: "📄", accept: [".docx"], print: true,
    desc: "Lays the .docx out in the browser and opens the print dialog – choose “Save as PDF”. Tables stay intact; rows never split.",
    async run(file) { await wordToPdf(file); return []; } },

  { id: "img2word", name: "Image → Word", group: "Popular", icon: "🖼️", accept: IMG,
    desc: "OCR a scan or phone photo into an editable document. Ruled tables become Word tables with merged cells.",
    options: [LANG, { name: "combine", label: "Put all images in one document (one page each)", type: "checkbox", default: true }],
    combineOption: "combine",
    async run(files, o, pr) {
      const list = Array.isArray(files) ? files : [files];
      const pages = [];
      for (let i = 0; i < list.length; i++) {
        pages.push(await analyzeCanvas(await imageToCanvas(list[i]), o.lang,
          (f, l) => pr((i + f) / list.length, `Image ${i + 1} of ${list.length}: ${l}`)));
      }
      const name = list.length === 1 ? baseName(list[0].name) : baseName(list[0].name) + "_combined";
      return [{ name: name + ".docx", blob: await writeDocx(pages) }];
    } },

  { id: "img2pdf", name: "Image → PDF", group: "Popular", icon: "🧾", accept: IMG, merge: true,
    desc: "Combine images into one PDF in the order listed. JPEGs are embedded without re-compression.",
    options: [{ name: "page", label: "Page size", type: "select", default: "a4", choices: [["a4", "A4 (fit image)"], ["orig", "Same as image"]] },
      { name: "ocr", label: "Add OCR text layer (searchable / copyable)", type: "checkbox", default: false }, LANG],
    async run(files, o, pr) {
      const name = files.length === 1 ? baseName(files[0].name) : baseName(files[0].name) + "_combined";
      return [{ name: name + ".pdf", blob: await imagesToPdf(files, { pageSize: o.page, ocr: on(o.ocr), lang: o.lang }, pr) }];
    } },

  { id: "excel2word", name: "Excel → Word", group: "Popular", icon: "📊", accept: [".xlsx", ".xlsm", ".xls", ".ods", ".csv"],
    desc: "Each sheet becomes a Word table: merged cells, bold, colours, number formats, column widths, repeating header row.",
    options: [{ name: "hidden", label: "Skip hidden rows/columns", type: "checkbox", default: true }],
    async run(file, o) {
      const pages = await excelPages(file, { skipHidden: on(o.hidden) });
      if (!pages.length) throw new Error("The workbook has no data.");
      return [{ name: baseName(file.name) + ".docx", blob: await writeDocx(pages) }];
    } },

  { id: "excel2pdf", name: "Excel → PDF", group: "Popular", icon: "📈", accept: [".xlsx", ".xlsm", ".xls", ".ods", ".csv"], print: true,
    desc: "Every sheet fitted to the page width (wide sheets in landscape), header row repeated. Opens the print dialog – choose “Save as PDF”.",
    async run(file) { await excelToPdf(file); return []; } },

  { id: "extractpages", name: "Extract Pages from PDF", group: "Popular", icon: "✂️", accept: [".pdf"],
    desc: "Pull out just the pages you need (e.g. 1,3,5-8 or 20-end), or remove unwanted pages.",
    options: [{ name: "pages", label: "Pages (e.g. 1,3,5-8 or 10-end)", type: "text", default: "", placeholder: "1,3,5-8" },
      { name: "action", label: "Action", type: "select", default: "keep", choices: [["keep", "Extract these pages"], ["remove", "Remove these pages (keep the rest)"]] },
      { name: "output", label: "Output", type: "select", default: "single", choices: [["single", "One PDF with the selected pages"], ["separate", "Each page as a separate PDF (zip)"]] }],
    async run(file, o) { return extractPages(file, o, baseName(file.name)); } },

  { id: "pdf2excel", name: "PDF → Excel", group: "Tables", icon: "📋", accept: [".pdf"],
    desc: "Ruled tables from PDF pages into Excel cells; numbers become real numbers. Works on scans too.",
    options: [{ name: "mode", label: "Method", type: "select", default: "auto", choices: [["auto", "Auto"], ["ocr", "Force OCR"]] }, LANG,
      { name: "onesheet", label: "All tables on one sheet", type: "checkbox", default: false }, PASS],
    async run(file, o, pr) {
      let pages = (await pdfPages(file, o, pr, { onlyTables: true })).filter((p) => p.blocks.some((b) => b.type === "table"));
      if (!pages.length) throw new Error("No ruled tables were found in this PDF.");
      if (on(o.onesheet)) {
        const all = [];
        pages.forEach((p) => p.blocks.filter((b) => b.type === "table").forEach((t) => { t.title = p.title; t.y = all.length; all.push(t); }));
        pages = [page(all, { title: "Tables" })];
      }
      return [{ name: baseName(file.name) + ".xlsx", blob: await writeXlsx(pages, { includeText: false }) }];
    } },

  { id: "img2excel", name: "Image → Excel", group: "Tables", icon: "🔢", accept: IMG,
    desc: "OCR tables from a photo or scan straight into Excel cells.",
    options: [LANG, { name: "text", label: "Include text outside tables", type: "checkbox", default: true }],
    async run(file, o, pr) {
      const pg = await analyzeCanvas(await imageToCanvas(file), o.lang, pr);
      pg.title = "Table";
      return [{ name: baseName(file.name) + ".xlsx", blob: await writeXlsx([pg], { includeText: on(o.text) }) }];
    } },

  { id: "word2excel", name: "Word → Excel", group: "Tables", icon: "📑", accept: [".docx"],
    desc: "Every table from a Word file into Excel, merged cells kept.",
    options: [{ name: "persheet", label: "Each table on its own sheet", type: "checkbox", default: false }],
    async run(file, o) {
      const tables = await docxTables(file);
      if (!tables.length) throw new Error("No tables found in this Word document.");
      const pages = on(o.persheet)
        ? tables.map((t, i) => page([t], { title: `Table ${i + 1}` }))
        : [page(tables.map((t, i) => Object.assign(t, { y: i, title: `Table ${i + 1}` })), { title: "Tables" })];
      return [{ name: baseName(file.name) + ".xlsx", blob: await writeXlsx(pages, { includeText: false }) }];
    } },

  { id: "ocrpdf", name: "Scanned PDF → Searchable PDF", group: "PDF", icon: "🔍", accept: [".pdf"],
    desc: "Adds an invisible OCR text layer so you can search and copy text. The pages look exactly the same.",
    options: [LANG, { name: "skiptext", label: "Skip pages that already have text", type: "checkbox", default: true }, PASS],
    async run(file, o, pr) {
      return [{ name: baseName(file.name) + "_searchable.pdf", blob: await searchablePdf(file, { lang: o.lang, skipText: on(o.skiptext), password: o.password }, pr) }];
    } },

  { id: "mergepdf", name: "Merge PDFs", group: "PDF", icon: "🔗", accept: [".pdf"], merge: true,
    desc: "Join several PDFs into one, in the order listed.",
    async run(files) { return [{ name: baseName(files[0].name) + "_combined.pdf", blob: await mergePdfs(files) }]; } },

  { id: "pdf2img", name: "PDF → Images", group: "PDF", icon: "🖼", accept: [".pdf"],
    desc: "Each page as a PNG image (zip for multi-page PDFs).",
    options: [{ name: "dpi", label: "Resolution", type: "select", default: "200", choices: [["100", "100 dpi (small)"], ["200", "200 dpi"], ["300", "300 dpi (print)"]] }, PASS],
    async run(file, o, pr) { return pdfToImages(file, { dpi: +o.dpi, password: o.password }, baseName(file.name), pr); } },
];

// -------------------------------------------------------------- UI ---
let cur = null, files = [], busy = false;
const $ = (id) => document.getElementById(id);
const ext = (n) => ((n.match(/\.[^.]+$/) || [""])[0]).toLowerCase();
const human = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(b / 1024)) + " KB");

function buildNav() {
  const nav = $("toolnav");
  const titles = { Popular: "Popular", Tables: "Tables & Excel", PDF: "More PDF tools" };
  for (const g of ["Popular", "Tables", "PDF"]) {
    const d = document.createElement("div");
    d.className = "group";
    d.innerHTML = `<h2>${titles[g]}</h2>`;
    TOOLS.filter((t) => t.group === g).forEach((t) => {
      const b = document.createElement("button");
      b.className = "tool"; b.dataset.id = t.id;
      b.innerHTML = `<span class="ic">${t.icon}</span><span><b>${t.name}</b><small>${t.accept.join(" ")}</small></span>`;
      b.onclick = () => select(t.id, true);
      d.appendChild(b);
    });
    nav.appendChild(d);
  }
}

function select(id, scroll) {
  if (busy) return;
  cur = TOOLS.find((t) => t.id === id);
  document.querySelectorAll(".tool").forEach((b) => b.classList.toggle("active", b.dataset.id === id));
  $("tname").textContent = cur.name;
  $("tdesc").textContent = cur.desc;
  $("accept").textContent = (cur.merge ? "Select several files – order them below. " : cur.print ? "One file at a time. " : "One or many files (many → zip). ") + "Accepts " + cur.accept.join(", ");
  $("picker").accept = cur.accept.join(",");
  $("picker").multiple = !cur.print;
  files = files.filter((f) => cur.accept.includes(ext(f.name)));
  if (cur.print) files = files.slice(0, 1);
  const o = $("opts");
  o.innerHTML = "";
  for (const op of cur.options || []) {
    const key = "dc_" + cur.id + "_" + op.name;
    let saved = null;
    try { saved = localStorage.getItem(key); } catch (e) { /* storage blocked */ }
    const store = (v) => { try { localStorage.setItem(key, v); } catch (e) { /* ignore */ } };
    if (op.type === "checkbox") {
      const l = document.createElement("label"), c = document.createElement("input");
      c.type = "checkbox"; c.name = op.name;
      c.checked = saved !== null ? saved === "1" : !!op.default;
      c.onchange = () => store(c.checked ? "1" : "0");
      l.append(c, document.createTextNode(op.label));
      o.appendChild(l);
    } else {
      const r = document.createElement("div"), s = document.createElement("span");
      r.className = "row"; s.textContent = op.label; r.appendChild(s);
      let el;
      if (op.type === "select") {
        el = document.createElement("select");
        op.choices.forEach(([v, lab]) => { const x = document.createElement("option"); x.value = v; x.textContent = lab; el.appendChild(x); });
        el.value = saved || op.default;
      } else {
        el = document.createElement("input");
        el.type = op.type === "password" ? "password" : "text";
        el.autocomplete = "off";
        el.value = op.type === "password" ? "" : saved || op.default || "";
        if (op.placeholder) el.placeholder = op.placeholder;
        el.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); $("go").click(); } };
      }
      el.name = op.name;
      if (op.type !== "password") el.onchange = () => store(el.value);
      r.appendChild(el);
      o.appendChild(r);
    }
  }
  status("");
  $("result").style.display = "none";
  renderFiles();
  history.replaceState(null, "", "#" + id);
  if (scroll && window.innerWidth < 860) $("panel").scrollIntoView({ behavior: "smooth" });
}

function addFiles(list) {
  const bad = [];
  [...list].forEach((f) => (cur.accept.includes(ext(f.name)) ? files.push(f) : bad.push(f.name)));
  if (cur.print) files = files.slice(-1);
  status(bad.length ? "Skipped (wrong type for this tool): " + bad.join(", ") : "", bad.length ? "err" : "");
  $("result").style.display = "none";
  renderFiles();
}

function btn(t, fn, title) { const b = document.createElement("button"); b.type = "button"; b.textContent = t; b.title = title || ""; b.onclick = fn; return b; }

function renderFiles() {
  const ul = $("files");
  ul.innerHTML = "";
  files.forEach((f, i) => {
    const li = document.createElement("li");
    const n = document.createElement("span"); n.className = "n"; n.title = f.name; n.textContent = `${i + 1}. ${f.name}`;
    const sz = document.createElement("span"); sz.className = "sz"; sz.textContent = human(f.size);
    li.append(n, sz);
    if ((cur.merge || cur.combineOption) && files.length > 1) {
      li.append(btn("↑", () => { if (i > 0) { [files[i - 1], files[i]] = [files[i], files[i - 1]]; renderFiles(); } }, "Move up"),
        btn("↓", () => { if (i < files.length - 1) { [files[i + 1], files[i]] = [files[i], files[i + 1]]; renderFiles(); } }, "Move down"));
    }
    li.append(btn("✕", () => { files.splice(i, 1); renderFiles(); }, "Remove"));
    ul.appendChild(li);
  });
  $("go").disabled = !files.length || busy;
  $("go").textContent = cur.print ? "Convert (opens print dialog)" : files.length > 1 ? (cur.merge ? `Combine ${files.length} files` : `Convert ${files.length} files`) : "Convert";
}

function status(msg, cls) { const s = $("status"); s.textContent = msg; s.className = "status " + (cls || ""); }
function bar(frac) {
  const b = $("bar");
  if (frac === null) { b.style.display = "none"; return; }
  b.style.display = "block";
  b.classList.toggle("indet", frac === undefined);
  b.firstElementChild.style.width = frac === undefined ? "" : Math.round(frac * 100) + "%";
}

// ---- Android app: files are saved through the native bridge (WebView can't download blobs) ----
const Android = window.AndroidBridge || null;

async function androidSave(blob, name) {
  const id = Android.saveBegin(name, blob.type || "");
  if (id < 0) throw new Error("Could not save the file to Downloads.");
  const CH = 3 * 256 * 1024; // multiple of 3 -> each chunk is valid base64 on its own
  for (let o = 0; o < blob.size; o += CH) {
    const buf = new Uint8Array(await blob.slice(o, o + CH).arrayBuffer());
    let s = "";
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    if (!Android.saveChunk(id, btoa(s))) throw new Error("Saving failed (storage full?).");
  }
  const where = Android.saveEnd(id);
  if (!where) throw new Error("Saving failed.");
  return where;
}

function showSaved(where) {
  const r = $("result");
  r.style.display = "block";
  r.innerHTML = "";
  r.append("✔ Saved to ", Object.assign(document.createElement("b"), { textContent: where }), " ");
  const open = document.createElement("button");
  open.type = "button"; open.className = "openbtn"; open.textContent = "Open";
  open.onclick = () => Android.openLast();
  r.append(open);
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  if (Android) {
    androidSave(blob, name).then(showSaved).catch((e) => status(e.message, "err"));
    return url;
  }
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  return url;
}

if (Android) {
  // tapping a result/history link saves it again instead of trying to download
  document.addEventListener("click", async (e) => {
    const a = e.target.closest && e.target.closest("a[download]");
    if (!a || !a.href.startsWith("blob:")) return;
    e.preventDefault();
    try { showSaved(await androidSave(await (await fetch(a.href)).blob(), a.download)); }
    catch (err) { status(err.message, "err"); }
  }, true);
}

async function convert() {
  if (!files.length || busy) return;
  busy = true;
  $("go").disabled = true;
  $("result").style.display = "none";
  const opts = {};
  $("opts").querySelectorAll("input,select").forEach((el) => { opts[el.name] = el.type === "checkbox" ? (el.checked ? "1" : "0") : el.value; });
  const t0 = performance.now();
  let label = "Starting…";
  const tick = setInterval(() => status(`${label}  ·  ${Math.round((performance.now() - t0) / 1000)} s`), 500);
  const progress = (f, l) => { if (l) label = l; bar(Math.max(0, Math.min(1, f))); };
  setOcrProgress((m) => {
    if (/load|initializ/i.test(m.status || "")) { label = "Loading OCR engine & language data (first time only)…"; bar(undefined); }
  });
  bar(undefined);
  try {
    let results = [];
    const combine = cur.combineOption && opts[cur.combineOption] === "1";
    if (cur.merge || combine) results = await cur.run(files, opts, progress);
    else {
      for (let i = 0; i < files.length; i++) {
        const sub = (f, l) => progress((i + f) / files.length, (files.length > 1 ? `File ${i + 1}/${files.length} – ` : "") + (l || ""));
        results.push(...(await cur.run(files[i], opts, sub)));
      }
    }
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    if (cur.print) {
      status(`Print dialog opened – choose “Save as PDF” as the printer.`, "ok");
    } else {
      // unique names
      const seen = new Set();
      results.forEach((r) => { let n = r.name, k = 2; while (seen.has(n.toLowerCase())) n = r.name.replace(/(\.[^.]+)$/, `_${k++}$1`); seen.add(n.toLowerCase()); r.name = n; });
      let out = results[0];
      if (results.length > 1) {
        const JSZip = await loadJSZip();
        const z = new JSZip();
        results.forEach((r) => z.file(r.name, r.blob));
        out = { name: `${cur.id}_${results.length}_files.zip`, blob: await z.generateAsync({ type: "blob", compression: "DEFLATE" }) };
      }
      const url = download(out.blob, out.name);
      status(`Done in ${secs} s`, "ok");
      const r = $("result");
      if (!Android) {
      r.style.display = "block";
      r.innerHTML = "";
      const a = document.createElement("a"); a.href = url; a.download = out.name; a.textContent = out.name;
      const note = document.createElement("span"); note.className = "muted"; note.textContent = ` (${human(out.blob.size)}) – download started; click to save again.`;
      r.append("✔ ", a, note);
      }
      const h = document.createElement("a"); h.href = url; h.download = out.name; h.textContent = `${cur.name}: ${out.name}`;
      $("hlist").prepend(h); $("history").hidden = false;
    }
  } catch (e) {
    console.error(e);
    status(e && e.message ? e.message : String(e), "err");
  } finally {
    clearInterval(tick);
    bar(null);
    busy = false;
    setOcrProgress(null);
    renderFiles();
  }
}

const drop = $("drop");
drop.onclick = () => $("picker").click();
drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") $("picker").click(); };
$("picker").onchange = (e) => { addFiles(e.target.files); e.target.value = ""; };
["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => addFiles(e.dataTransfer.files));
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => e.preventDefault());
$("go").onclick = convert;
window.addEventListener("beforeunload", (e) => { if (busy) { e.preventDefault(); e.returnValue = ""; } });

buildNav();
const start = TOOLS.find((t) => t.id === location.hash.slice(1)) ? location.hash.slice(1) : "pdf2word";
select(start, false);
window.addEventListener("hashchange", () => { const id = location.hash.slice(1); if (TOOLS.some((t) => t.id === id) && (!cur || cur.id !== id)) select(id, false); });
window.DocConvert = {
  TOOLS,
  /** called by the Android app when files are shared to DocConvert */
  async receiveShared(items) {
    if (busy) { status("Finish the current conversion first, then share again.", "err"); return; }
    const got = [];
    for (const it of items) {
      try { const b = await (await fetch(it.url)).blob(); got.push(new File([b], it.name, { type: it.type || b.type })); }
      catch (e) { console.warn("shared file failed", e); }
    }
    if (!got.length) return;
    const e0 = ext(got[0].name);
    const byExt = { ".pdf": "pdf2word", ".docx": "word2pdf", ".xlsx": "excel2word", ".xlsm": "excel2word", ".xls": "excel2word", ".csv": "excel2word", ".ods": "excel2word" };
    const id = IMG.includes(e0) ? (got.length > 1 ? "img2pdf" : "img2word") : byExt[e0] || (cur && cur.id) || "pdf2word";
    files = [];
    select(id, false);
    addFiles(got);
    status(`${got.length} shared file(s) added – pick another tool on the left if needed, then tap Convert.`, "ok");
    $("panel").scrollIntoView({ behavior: "smooth" });
  },
};
