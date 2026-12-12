// Model -> .docx (docx library) and .xlsx (ExcelJS), keeping table structure.
import { loadDocx, loadExcelJS } from "./loader.js";

const A4 = { w: 11906, h: 16838 }; // twips
const MARGIN = 907;                // 1.6 cm

function runsFor(D, text, o = {}) {
  const lines = String(text ?? "").split("\n");
  return lines.map((ln, i) => new D.TextRun({
    text: ln,
    break: i > 0 ? 1 : undefined,
    bold: o.bold || undefined,
    italics: o.italic || undefined,
    size: o.size ? Math.round(o.size * 2) : undefined,
    color: o.color && !/^(FF)?000000$/i.test(o.color) ? o.color.slice(-6) : undefined,
  }));
}

const ALIGN = (D) => ({ left: D.AlignmentType.LEFT, center: D.AlignmentType.CENTER, right: D.AlignmentType.RIGHT, justify: D.AlignmentType.JUSTIFIED });

function docxTable(D, tb, usable) {
  const widths = tb.colWidths && tb.colWidths.length === tb.ncols ? tb.colWidths : Array(tb.ncols).fill(1);
  const tot = widths.reduce((a, b) => a + b, 0) || 1;
  const tw = widths.map((x) => Math.max(340, Math.round((usable * x) / tot)));
  const al = ALIGN(D);
  const rows = [];
  for (let r = 0; r < tb.nrows; r++) {
    const cells = tb.cells.filter((c) => c.r === r).sort((a, b) => a.c - b.c).map((c) => {
      const width = tw.slice(c.c, c.c + c.cs).reduce((a, b) => a + b, 0);
      const fill = c.fill && !/^(FF)?FFFFFF$/i.test(c.fill) ? c.fill.slice(-6) : null;
      return new D.TableCell({
        children: [new D.Paragraph({
          children: runsFor(D, c.text, { bold: c.bold, italic: c.italic, color: c.color, size: c.size || 10 }),
          alignment: al[c.align] || undefined,
          spacing: { before: 0, after: 0 },
        })],
        columnSpan: c.cs > 1 ? c.cs : undefined,
        rowSpan: c.rs > 1 ? c.rs : undefined,
        width: { size: width, type: D.WidthType.DXA },
        shading: fill ? { fill, type: D.ShadingType.CLEAR, color: "auto" } : undefined,
        margins: { top: 30, bottom: 30, left: 80, right: 80 },
      });
    });
    rows.push(new D.TableRow({ children: cells, cantSplit: true, tableHeader: r < tb.headerRows || undefined }));
  }
  return new D.Table({
    rows,
    columnWidths: tw,
    width: { size: tw.reduce((a, b) => a + b, 0), type: D.WidthType.DXA },
    layout: D.TableLayoutType.FIXED,
    alignment: D.AlignmentType.CENTER,
  });
}

export async function writeDocx(pages) {
  const D = await loadDocx();
  const al = ALIGN(D);
  const sections = pages.map((pg) => {
    const land = !!pg.landscape;
    const usable = (land ? A4.h : A4.w) - 2 * MARGIN;
    const children = [];
    for (const b of [...pg.blocks].sort((a, b) => a.y - b.y)) {
      if (b.type === "text") {
        children.push(new D.Paragraph({
          children: runsFor(D, b.text, { bold: b.bold, size: b.size }),
          alignment: al[b.align] || undefined,
          spacing: { after: 80 },
        }));
      } else if (b.type === "table") {
        if (b.title) children.push(new D.Paragraph({ children: [new D.TextRun({ text: b.title, bold: true })] }));
        children.push(docxTable(D, b, usable));
        children.push(new D.Paragraph({ children: [], spacing: { after: 40 } }));
      } else if (b.type === "image") {
        const maxPx = (usable / 1440) * 96;
        let wpx = b.ptW ? (b.ptW * 96) / 72 : b.widthPx, hpx = b.ptH ? (b.ptH * 96) / 72 : b.heightPx;
        if (wpx > maxPx) { hpx *= maxPx / wpx; wpx = maxPx; }
        children.push(new D.Paragraph({
          children: [new D.ImageRun({ type: "png", data: b.data, transformation: { width: Math.round(wpx), height: Math.round(hpx) } })],
          alignment: D.AlignmentType.CENTER,
        }));
      }
    }
    if (!children.length) children.push(new D.Paragraph(""));
    return {
      properties: {
        page: {
          size: land ? { width: A4.w, height: A4.h, orientation: D.PageOrientation.LANDSCAPE } : { width: A4.w, height: A4.h }, // docx swaps for landscape
          margin: { top: 850, bottom: 850, left: MARGIN, right: MARGIN },
        },
      },
      children,
    };
  });
  const doc = new D.Document({
    styles: { default: { document: { run: { font: { ascii: "Calibri", hAnsi: "Calibri", cs: "Nirmala UI", eastAsia: "Calibri" }, size: 22 } } } },
    sections,
  });
  return D.Packer.toBlob(doc);
}

// ---------------------------------------------------------------- XLSX ---
const NUM_RE = /^\(?-?[₹$€£]?\s?\d{1,3}(,\d{2,3})*(\.\d+)?\)?%?$|^-?\d+(\.\d+)?%?$/;

export function maybeNumber(text) {
  const t = String(text ?? "").trim();
  if (!t || t.length > 15 || !NUM_RE.test(t) || /^0\d/.test(t)) return [t, null];
  const neg = t.startsWith("(") && t.endsWith(")");
  let core = t.replace(/[()₹$€£,\s]/g, "");
  const pct = core.endsWith("%");
  core = core.replace(/%$/, "");
  let v = parseFloat(core);
  if (isNaN(v)) return [t, null];
  if (neg) v = -v;
  if (pct) v /= 100;
  const dec = core.includes(".") ? core.split(".")[1].length : 0;
  let fmt = (t.includes(",") ? "#,##0" : "0") + (dec ? "." + "0".repeat(dec) : "");
  if (pct) fmt = "0" + (dec ? "." + "0".repeat(dec) : "") + "%";
  if (neg && t.includes("(")) fmt = `${fmt};(${fmt})`;
  return [v, fmt === "0" ? null : fmt];
}

export async function writeXlsx(pages, { includeText = true, numbers = true } = {}) {
  const ExcelJS = await loadExcelJS();
  const wb = new ExcelJS.Workbook();
  const used = new Set();
  const thin = { style: "thin", color: { argb: "FF808080" } };
  pages.forEach((pg, pi) => {
    let name = (pg.title || `Page ${pi + 1}`).replace(/[\[\]*?/\\:]/g, "_").slice(0, 31) || `Sheet${pi + 1}`;
    const base = name;
    let k = 2;
    while (used.has(name.toLowerCase())) name = `${base.slice(0, 27)}_${k++}`;
    used.add(name.toLowerCase());
    const ws = wb.addWorksheet(name);
    let row0 = 1;
    const colLen = {};
    let blocks = [...pg.blocks].sort((a, b) => a.y - b.y).filter((b) => b.type !== "image");
    if (!includeText) blocks = blocks.filter((b) => b.type === "table");
    for (const b of blocks) {
      if (b.type === "text") {
        for (const line of b.text.split("\n")) {
          const c = ws.getCell(row0++, 1);
          c.value = line;
          if (b.bold) c.font = { bold: true };
        }
        continue;
      }
      if (b.title) { const c = ws.getCell(row0++, 1); c.value = b.title; c.font = { bold: true }; }
      for (let r = 0; r < b.nrows; r++) for (let cc = 0; cc < b.ncols; cc++) {
        ws.getCell(row0 + r, 1 + cc).border = { top: thin, left: thin, bottom: thin, right: thin };
      }
      for (const c of b.cells) {
        const xc = ws.getCell(row0 + c.r, 1 + c.c);
        const [val, fmt] = numbers ? maybeNumber(c.text) : [c.text, null];
        xc.value = val === "" ? null : val;
        if (fmt) xc.numFmt = fmt;
        xc.alignment = { wrapText: true, vertical: "top", horizontal: ["left", "center", "right"].includes(c.align) ? c.align : undefined };
        if (c.bold || c.italic || c.color) xc.font = { bold: !!c.bold, italic: !!c.italic, color: c.color ? { argb: "FF" + c.color.slice(-6) } : undefined };
        if (c.fill) xc.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + c.fill.slice(-6) } };
        if (c.cs === 1 && c.text) {
          const longest = Math.max(...String(c.text).split("\n").map((s) => s.length));
          colLen[1 + c.c] = Math.max(colLen[1 + c.c] || 0, longest);
        }
      }
      for (const c of b.cells) {
        if (c.rs > 1 || c.cs > 1) {
          try {
            ws.mergeCells(row0 + c.r, 1 + c.c, row0 + Math.min(c.r + c.rs, b.nrows) - 1, 1 + Math.min(c.c + c.cs, b.ncols) - 1);
          } catch (e) { /* overlapping merge - skip */ }
        }
      }
      row0 += b.nrows + 1;
    }
    for (const [c, ln] of Object.entries(colLen)) ws.getColumn(+c).width = Math.min(Math.max(ln + 2, 8), 60);
  });
  if (!wb.worksheets.length) wb.addWorksheet("Sheet1");
  const buf = await wb.xlsx.writeBuffer();
  return new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}
