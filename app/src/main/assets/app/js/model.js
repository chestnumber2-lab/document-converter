// Shared document model: every source becomes Pages of text blocks and tables,
// and the writers rebuild them (merged cells and column widths included).

export function cell(r, c, rs = 1, cs = 1, text = "", extra = {}) {
  return { r, c, rs, cs, text, ...extra }; // extra: bold, italic, fill, color, align, size
}
export function table(nrows, ncols, cells, extra = {}) {
  return { type: "table", nrows, ncols, cells, colWidths: null, y: 0, headerRows: 0, title: null, ...extra };
}
export function textBlock(text, extra = {}) {
  return { type: "text", text, y: 0, size: null, bold: false, align: null, ...extra };
}
export function imageBlock(data, widthPx, heightPx, extra = {}) {
  return { type: "image", data, widthPx, heightPx, y: 0, ...extra }; // data: Uint8Array PNG/JPEG
}
export function page(blocks = [], extra = {}) {
  return { blocks, landscape: false, title: null, ...extra };
}

/** Lines that were only wrapped by the cell width are re-joined (Word/Excel re-wrap them). */
export function joinWrapped(lines) {
  let out = "";
  for (let ln of lines) {
    ln = ln.trim();
    if (!ln) continue;
    if (!out) out = ln;
    else if (out.endsWith("-") && !out.endsWith(" -")) out = out.slice(0, -1) + ln;
    else out += " " + ln;
  }
  return out;
}

export function baseName(name) {
  return name.replace(/\.[^.]+$/, "");
}
