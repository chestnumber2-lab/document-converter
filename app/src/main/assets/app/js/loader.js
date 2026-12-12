// Lazy loading of the heavy libraries: each tool only downloads what it needs.
const BASE = new URL("../vendor/", import.meta.url).href;
const loaded = {};

function script(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error("Could not load " + src));
    document.head.appendChild(s);
  });
}

function once(key, fn) {
  if (!loaded[key]) loaded[key] = fn().catch((e) => { delete loaded[key]; throw e; });
  return loaded[key];
}

export const loadJSZip = () => once("jszip", async () => { await script(BASE + "jszip.min.js"); return window.JSZip; });
export const loadPdfLib = () => once("pdflib", async () => { await script(BASE + "pdf-lib.min.js"); return window.PDFLib; });
export const loadExcelJS = () => once("exceljs", async () => { await script(BASE + "exceljs.min.js"); return window.ExcelJS; });
export const loadSheetJS = () => once("sheetjs", async () => { await script(BASE + "xlsx.full.min.js"); return window.XLSX; });

// docx (writer) and docx-preview (renderer) both want the global name "docx".
export const loadDocx = () => once("docx", async () => {
  const keep = window.docx;
  await script(BASE + "docx.iife.js");
  const lib = window.docx;
  window.docxWriter = lib;
  if (keep) window.docx = keep;
  return lib;
});
export const loadDocxPreview = () => once("docxpreview", async () => {
  await loadJSZip();
  const keep = window.docx;
  await script(BASE + "docx-preview.min.js");
  const lib = window.docx;
  window.docxPreview = lib;
  window.docx = keep;
  return lib;
});

export const loadPdfjs = () => once("pdfjs", async () => {
  const lib = await import(BASE + "pdfjs/pdf.min.mjs");
  lib.GlobalWorkerOptions.workerSrc = BASE + "pdfjs/pdf.worker.min.mjs";
  return lib;
});

export async function openPdf(data, password) {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({
    data,
    password: password || undefined,
    cMapUrl: BASE + "pdfjs/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: BASE + "pdfjs/standard_fonts/",
    wasmUrl: BASE + "pdfjs/wasm/",
    iccUrl: BASE + "pdfjs/iccs/",
  });
  try {
    return await task.promise;
  } catch (e) {
    if (e && e.name === "PasswordException") {
      throw new Error(password ? "Wrong PDF password." : "This PDF is password protected - enter the password.");
    }
    throw e;
  }
}

// ---- Tesseract OCR: one worker per language, reused between files ----
const workers = {};
let progressHook = null;
export function setOcrProgress(fn) { progressHook = fn; }

export const loadTesseract = () => once("tesseract", async () => {
  await script(BASE + "tesseract/tesseract.min.js");
  return window.Tesseract;
});

export function getOcrWorker(lang) {
  if (!workers[lang]) {
    workers[lang] = (async () => {
      const T = await loadTesseract();
      return T.createWorker(lang.split("+"), 1, {
        workerPath: BASE + "tesseract/worker.min.js",
        corePath: BASE + "tesseract/core",
        langPath: BASE + "tessdata",
        gzip: true,
        logger: (m) => { if (progressHook) progressHook(m); },
      });
    })().catch((e) => { delete workers[lang]; throw e; });
  }
  return workers[lang];
}
