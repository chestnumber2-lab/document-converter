// Excel / Word reading, and print-to-PDF rendering of Word and Excel files.
import { loadExcelJS, loadSheetJS, loadJSZip, loadDocxPreview } from "./loader.js";
import { cell, table, textBlock, page } from "./model.js";

// ------------------------------------------------------------ helpers ---
function colToNum(s) { let n = 0; for (const ch of s.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n; }
function parseRange(a1) {
  const m = /^\$?([A-Z]+)\$?(\d+)(?::\$?([A-Z]+)\$?(\d+))?$/i.exec(a1.trim());
  if (!m) return null;
  const c1 = colToNum(m[1]), r1 = +m[2], c2 = m[3] ? colToNum(m[3]) : c1, r2 = m[4] ? +m[4] : r1;
  return { top: Math.min(r1, r2), left: Math.min(c1, c2), bottom: Math.max(r1, r2), right: Math.max(c1, c2) };
}
const pad2 = (n) => String(n).padStart(2, "0");

function indianGroup(ip) {
  if (ip.length <= 3) return ip;
  let head = ip.slice(0, -3);
  const tail = ip.slice(-3), parts = [];
  while (head.length > 2) { parts.unshift(head.slice(-2)); head = head.slice(0, -2); }
  if (head) parts.unshift(head);
  return parts.join(",") + "," + tail;
}

export function fmtValue(v, nf) {
  if (v === null || v === undefined) return "";
  nf = nf || "General";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (v instanceof Date) {
    const d = `${pad2(v.getUTCDate())}-${pad2(v.getUTCMonth() + 1)}-${v.getUTCFullYear()}`;
    if (v.getUTCHours() || v.getUTCMinutes() || /h/i.test(nf)) return `${d} ${pad2(v.getUTCHours())}:${pad2(v.getUTCMinutes())}`;
    return d;
  }
  if (typeof v === "number") {
    const sec = nf.split(";")[0];
    if (sec === "General" || sec === "@") return Number.isInteger(v) ? String(v) : String(+v.toPrecision(10));
    const m = /0\.(0+)/.exec(sec);
    const dec = m ? m[1].length : 0;
    const pct = sec.includes("%");
    let val = pct ? v * 100 : v;
    const neg = val < 0;
    let s = Math.abs(val).toFixed(dec);
    if (sec.includes(",")) {
      let [ip, fp] = s.split(".");
      ip = /#,##,##|##,##,##/.test(sec) ? indianGroup(ip) : Number(ip).toLocaleString("en-US");
      s = ip + (fp ? "." + fp : "");
    }
    let sym = "";
    for (const c of ["₹", "$", "€", "£"]) if (sec.includes(c)) { sym = c; break; }
    if (!sym && /Rs/.test(sec)) sym = "Rs ";
    s = sym + s + (pct ? "%" : "");
    return neg ? (sec.includes("(") ? `(${s})` : "-" + s) : s;
  }
  return String(v);
}

function cellValue(v) {
  if (v && typeof v === "object" && !(v instanceof Date)) {
    if ("result" in v) return v.result ?? "";
    if (v.richText) return v.richText.map((r) => r.text).join("");
    if ("text" in v) return v.text;
    if (v.error) return v.error;
    return "";
  }
  return v;
}

const argb = (c) => (c && typeof c.argb === "string" ? c.argb.slice(-6) : null);

// -------------------------------------------------------------- Excel ---
export async function excelPages(file, { skipHidden = true } = {}) {
  const ext = file.name.toLowerCase().split(".").pop();
  if (ext === "xlsx" || ext === "xlsm") {
    try { return await excelPagesExcelJS(await file.arrayBuffer(), skipHidden); }
    catch (e) { console.warn("ExcelJS failed, falling back", e); }
  }
  return excelPagesSheetJS(file);
}

async function excelPagesExcelJS(buf, skipHidden) {
  const ExcelJS = await loadExcelJS();
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const visible = wb.worksheets.filter((ws) => !ws.state || ws.state === "visible");
  const pages = [];
  for (const ws of visible) {
    let r0 = Infinity, c0 = Infinity, r1 = 0, c1 = 0;
    ws.eachRow({ includeEmpty: false }, (row, r) => row.eachCell({ includeEmpty: false }, (cl, c) => {
      const v = cellValue(cl.value);
      if (v === "" || v === null || v === undefined) return;
      r0 = Math.min(r0, r); c0 = Math.min(c0, c); r1 = Math.max(r1, r); c1 = Math.max(c1, c);
    }));
    if (!r1) continue;
    const merges = (ws.model.merges || []).map(parseRange).filter(Boolean);
    for (const m of merges) { r1 = Math.max(r1, m.bottom); c1 = Math.max(c1, m.right); }
    if ((r1 - r0 + 1) * (c1 - c0 + 1) > 400000) throw new Error(`Sheet '${ws.name}' is too large for a Word table.`);
    const rows = [], cols = [];
    for (let r = r0; r <= r1; r++) if (!(skipHidden && ws.getRow(r).hidden)) rows.push(r);
    for (let c = c0; c <= c1; c++) if (!(skipHidden && ws.getColumn(c).hidden)) cols.push(c);
    const rmap = new Map(rows.map((r, i) => [r, i])), cmap = new Map(cols.map((c, i) => [c, i]));
    const covered = new Set(), master = new Map();
    for (const m of merges) {
      const vr = rows.filter((r) => r >= m.top && r <= m.bottom), vc = cols.filter((c) => c >= m.left && c <= m.right);
      if (!vr.length || !vc.length) continue;
      master.set(m.top + ":" + m.left, [vr, vc]);
      for (let r = m.top; r <= m.bottom; r++) for (let c = m.left; c <= m.right; c++) covered.add(r + ":" + c);
    }
    const cells = [];
    for (const r of rows) for (const c of cols) {
      const key = r + ":" + c;
      if (covered.has(key) && !master.has(key)) continue;
      const xc = ws.getCell(r, c);
      let rr = rmap.get(r), cc = cmap.get(c), rs = 1, cs = 1;
      if (master.has(key)) { const [vr, vc] = master.get(key); rr = rmap.get(vr[0]); cc = cmap.get(vc[0]); rs = vr.length; cs = vc.length; }
      const raw = cellValue(xc.value);
      const f = xc.font || {};
      let fill = null;
      if (xc.fill && xc.fill.type === "pattern" && xc.fill.pattern === "solid") fill = argb(xc.fill.fgColor);
      let al = xc.alignment && xc.alignment.horizontal;
      if (al === "centerContinuous" || al === "distributed") al = "center";
      if (!["left", "center", "right", "justify"].includes(al)) al = typeof raw === "number" ? "right" : null;
      cells.push(cell(rr, cc, rs, cs, fmtValue(raw, xc.numFmt), {
        bold: !!f.bold, italic: !!f.italic, color: argb(f.color), fill, align: al,
      }));
    }
    const widths = cols.map((c) => ws.getColumn(c).width || 8.43);
    const first = cells.filter((x) => x.r === 0 && x.text);
    const tb = table(rows.length, cols.length, cells, {
      colWidths: widths, headerRows: first.length && first.every((x) => x.bold || x.fill) ? 1 : 0,
    });
    const blocks = visible.length > 1 ? [textBlock(ws.name, { y: -1, bold: true, size: 13 }), tb] : [tb];
    pages.push(page(blocks, { landscape: widths.reduce((a, b) => a + b, 0) > 95 || cols.length > 8, title: ws.name }));
  }
  return pages;
}

async function excelPagesSheetJS(file) {
  const XLSX = await loadSheetJS();
  const wb = XLSX.read(await file.arrayBuffer(), { cellDates: true, cellNF: true, cellStyles: true });
  const pages = [];
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws["!ref"]) continue;
    const rg = XLSX.utils.decode_range(ws["!ref"]);
    const merges = ws["!merges"] || [];
    const covered = new Set(), master = new Map();
    for (const m of merges) {
      master.set(m.s.r + ":" + m.s.c, m);
      for (let r = m.s.r; r <= m.e.r; r++) for (let c = m.s.c; c <= m.e.c; c++) covered.add(r + ":" + c);
    }
    const cells = [];
    for (let r = rg.s.r; r <= rg.e.r; r++) for (let c = rg.s.c; c <= rg.e.c; c++) {
      const key = r + ":" + c;
      if (covered.has(key) && !master.has(key)) continue;
      const x = ws[XLSX.utils.encode_cell({ r, c })];
      const m = master.get(key);
      const text = x ? (x.w !== undefined ? x.w : fmtValue(x.v, x.z)) : "";
      cells.push(cell(r - rg.s.r, c - rg.s.c, m ? m.e.r - m.s.r + 1 : 1, m ? m.e.c - m.s.c + 1 : 1, text,
        { align: x && x.t === "n" ? "right" : null }));
    }
    const ncols = rg.e.c - rg.s.c + 1;
    const widths = Array.from({ length: ncols }, (_, i) => { const ci = (ws["!cols"] || [])[i + rg.s.c]; return (ci && (ci.wch || ci.width)) || 8.43; });
    const tb = table(rg.e.r - rg.s.r + 1, ncols, cells, { colWidths: widths });
    const blocks = wb.SheetNames.length > 1 ? [textBlock(name, { y: -1, bold: true, size: 13 }), tb] : [tb];
    pages.push(page(blocks, { landscape: ncols > 8, title: name }));
  }
  return pages;
}

// --------------------------------------------------------------- Word ---
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const kids = (el, name) => Array.from(el.childNodes).filter((n) => n.localName === name && n.namespaceURI === W);
const kid = (el, name) => kids(el, name)[0];
const wval = (el) => el && (el.getAttributeNS(W, "val") ?? el.getAttribute("w:val"));

export async function docxTables(file) {
  if (!/\.docx$/i.test(file.name)) throw new Error("Only .docx is supported in the browser version (save .doc files as .docx first).");
  const JSZip = await loadJSZip();
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const xml = await zip.file("word/document.xml").async("string");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const out = [];
  for (const tbl of Array.from(doc.getElementsByTagNameNS(W, "tbl"))) {
    const cells = [], active = {};
    let ncols = 0;
    const trs = kids(tbl, "tr");
    trs.forEach((tr, r) => {
      let c = 0;
      const trPr = kid(tr, "trPr");
      const gb = trPr && kid(trPr, "gridBefore");
      if (gb) c = +wval(gb) || 0;
      for (const tc of kids(tr, "tc")) {
        const tcPr = kid(tc, "tcPr");
        let span = 1, vm = null, fill = null;
        if (tcPr) {
          const gs = kid(tcPr, "gridSpan"); if (gs) span = +wval(gs) || 1;
          vm = kid(tcPr, "vMerge");
          const shd = kid(tcPr, "shd");
          const f = shd && (shd.getAttributeNS(W, "fill") || shd.getAttribute("w:fill"));
          if (f && !/^(auto|ffffff)$/i.test(f)) fill = f;
        }
        if (vm && wval(vm) !== "restart") {
          const owner = active[c];
          if (owner) owner.rs = r - owner.r + 1;
          c += span;
          continue;
        }
        const paras = Array.from(tc.getElementsByTagNameNS(W, "p"));
        const text = paras.map((p) => Array.from(p.getElementsByTagNameNS(W, "t")).map((t) => t.textContent).join("")).join("\n").trim();
        const runs = Array.from(tc.getElementsByTagNameNS(W, "r"));
        const bold = runs.length > 0 && runs.every((rn) => { const pr = kid(rn, "rPr"); return pr && kid(pr, "b"); });
        const cl = cell(r, c, 1, span, text, { bold, fill });
        cells.push(cl);
        for (let k = 0; k < span; k++) { if (vm) active[c + k] = cl; else delete active[c + k]; }
        c += span;
      }
      ncols = Math.max(ncols, c);
    });
    if (!cells.length) continue;
    const grid = kid(tbl, "tblGrid");
    let widths = null;
    if (grid) {
      const gw = kids(grid, "gridCol").map((g) => +(g.getAttributeNS(W, "w") || g.getAttribute("w:w") || 0));
      if (gw.length === ncols && gw.every(Boolean)) widths = gw;
    }
    const first = cells.filter((x) => x.r === 0 && x.text);
    out.push(table(trs.length, ncols, cells, { colWidths: widths, headerRows: first.length && first.every((x) => x.bold) ? 1 : 0 }));
  }
  return out;
}

// --------------------------------------------------- print to PDF ---
/** Render HTML into a hidden iframe and open the browser's print dialog. */
function printFrame(build) {
  return new Promise((resolve, reject) => {
    const fr = document.createElement("iframe");
    fr.style.cssText = "position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0;";
    document.body.appendChild(fr);
    const d = fr.contentDocument;
    d.open();
    d.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>DocConvert</title></head><body></body></html>');
    d.close();
    Promise.resolve(build(d, fr.contentWindow)).then(async (title) => {
      if (title) d.title = title;
      try { await d.fonts.ready; } catch (e) { /* ignore */ }
      await Promise.all(Array.from(d.images).map((im) => im.complete ? 0 : new Promise((r) => { im.onload = im.onerror = r; })));
      const done = () => { setTimeout(() => fr.remove(), 1000); resolve(); };
      if (window.__dcPrintHook) { window.__dcPrintHook(d); done(); return; } // automated tests
      if (window.AndroidBridge) { // Android app: native print screen -> "Save as PDF"
        window.AndroidBridge.printHtml("<!DOCTYPE html>" + d.documentElement.outerHTML, d.title || "DocConvert");
        done();
        return;
      }
      fr.contentWindow.addEventListener("afterprint", done, { once: true });
      fr.contentWindow.focus();
      fr.contentWindow.print();
      setTimeout(done, 120000);
    }).catch((e) => { fr.remove(); reject(e); });
  });
}

export async function wordToPdf(file) {
  if (!/\.docx$/i.test(file.name)) throw new Error("Only .docx is supported in the browser version (open the .doc in Word and Save As .docx).");
  const pv = await loadDocxPreview();
  const buf = await file.arrayBuffer();
  await printFrame(async (d) => {
    const host = d.createElement("div");
    d.body.appendChild(host);
    await pv.renderAsync(buf, host, d.head, {
      inWrapper: true, breakPages: true, ignoreLastRenderedPageBreak: true,
      renderHeaders: true, renderFooters: true, useBase64URL: true, experimental: true,
    });
    const sec = d.querySelector("section.docx");
    let pageCss = "size: A4; margin: 2cm;";
    if (sec) {
      const cs = d.defaultView.getComputedStyle(sec);
      const px = (v) => parseFloat(v) || 0;
      const wPt = px(cs.width) * 0.75, hPt = px(cs.minHeight !== "0px" ? cs.minHeight : cs.height) * 0.75; // computed values are px
      const m = ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"].map((k) => (px(cs[k]) * 0.75).toFixed(1) + "pt");
      if (wPt > 100 && hPt > 100) pageCss = `size: ${wPt.toFixed(1)}pt ${hPt.toFixed(1)}pt; margin: ${m.join(" ")};`;
    }
    const st = d.createElement("style");
    st.textContent = `@page { ${pageCss} }
      html, body { margin: 0; background: #fff; }
      .docx-wrapper { background: none !important; padding: 0 !important; display: block !important; }
      .docx-wrapper > section.docx { box-shadow: none !important; margin: 0 !important; padding: 0 !important;
        width: auto !important; min-height: 0 !important; height: auto !important; break-after: page; }
      .docx-wrapper > section.docx:last-child { break-after: auto; }
      tr { break-inside: avoid; } thead { display: table-header-group; }`;
    d.head.appendChild(st);
    return file.name.replace(/\.[^.]+$/, "");
  });
}

function esc(s) { return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

export function pagesToHtml(pages) {
  let html = "";
  for (const pg of pages) {
    html += `<section class="${pg.landscape ? "wide" : "tall"}">`;
    for (const b of [...pg.blocks].sort((a, b) => a.y - b.y)) {
      if (b.type === "text") html += `<h2>${esc(b.text)}</h2>`;
      if (b.type !== "table") continue;
      const widths = b.colWidths || Array(b.ncols).fill(1), tot = widths.reduce((a, c) => a + c, 0) || 1;
      const fs = b.ncols > 14 ? 7 : b.ncols > 10 ? 8 : b.ncols > 6 ? 9 : 10;
      html += `<table style="font-size:${fs}pt"><colgroup>${widths.map((x) => `<col style="width:${((100 * x) / tot).toFixed(2)}%">`).join("")}</colgroup>`;
      const grid = Array.from({ length: b.nrows }, () => []);
      b.cells.forEach((c) => grid[c.r].push(c));
      grid.forEach((row, r) => {
        if (r === 0) html += b.headerRows ? "<thead>" : "<tbody>";
        if (r === b.headerRows && b.headerRows) html += "</thead><tbody>";
        html += "<tr>" + row.sort((a, c) => a.c - c.c).map((c) => {
          const st = [];
          if (c.bold) st.push("font-weight:bold");
          if (c.italic) st.push("font-style:italic");
          if (c.color) st.push(`color:#${c.color.slice(-6)}`);
          if (c.fill) st.push(`background:#${c.fill.slice(-6)}`);
          if (c.align) st.push(`text-align:${c.align}`);
          return `<td${c.rs > 1 ? ` rowspan="${c.rs}"` : ""}${c.cs > 1 ? ` colspan="${c.cs}"` : ""}${st.length ? ` style="${st.join(";")}"` : ""}>${esc(c.text).replace(/\n/g, "<br>")}</td>`;
        }).join("") + "</tr>";
      });
      html += "</tbody></table>";
    }
    html += "</section>";
  }
  return html;
}

export async function excelToPdf(file) {
  const pages = await excelPages(file);
  if (!pages.length) throw new Error("The workbook has no data.");
  await printFrame((d) => {
    const st = d.createElement("style");
    st.textContent = `@page { size: A4 portrait; margin: 12mm; } @page wide { size: A4 landscape; margin: 10mm; }
      body { font-family: Calibri, Carlito, Arial, "Nirmala UI", sans-serif; margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      section { break-after: page; } section:last-child { break-after: auto; } section.wide { page: wide; }
      h2 { font-size: 13pt; margin: 0 0 6pt; }
      table { border-collapse: collapse; width: 100%; table-layout: fixed; }
      td { border: 0.6pt solid #777; padding: 2pt 4pt; vertical-align: top; word-wrap: break-word; }
      tr { break-inside: avoid; } thead { display: table-header-group; }`;
    d.head.appendChild(st);
    d.body.innerHTML = pagesToHtml(pages);
    return file.name.replace(/\.[^.]+$/, "");
  });
}
