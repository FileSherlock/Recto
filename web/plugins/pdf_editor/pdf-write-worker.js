// pdf-write-worker.js — dedicated module worker for writing & saving PDFs.
//
// Hosts MuPDF WASM + font binary caching so applying edits, redacting and
// saving a clean re-subsetted PDF never blocks the browser's main thread.

import { editPdf } from './engine/pdf-writer.mjs';

let mupdf = null;
let fontCatalogue = { families: [], static: 'assets/fonts/' };
let baseOrigin = '';
const fontBytesCache = new Map();

async function initWorker(urls) {
  if (mupdf) return;
  baseOrigin = urls.base || '';
  globalThis.$libmupdf_wasm_Module = {
    locateFile: f => (f.endsWith('.wasm') ? urls.wasm : f),
    printErr() {},
  };
  const [m, cat] = await Promise.all([
    import(urls.mupdf),
    fetch(urls.fontsJson, { cache: 'no-cache' }).then(r => (r.ok ? r.json() : { families: [], static: 'assets/fonts/' })),
  ]);
  mupdf = m;
  fontCatalogue = cat;
}

async function loadFontBytes(spec) {
  if (fontBytesCache.has(spec.file)) return fontBytesCache.get(spec.file);
  const rel = `${fontCatalogue.static || 'assets/fonts/'}${spec.file}${spec.hash ? `?v=${spec.hash}` : ''}`;
  const url = new URL(rel, baseOrigin).href;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`font ${spec.file}: ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  fontBytesCache.set(spec.file, bytes);
  return bytes;
}

self.onmessage = async e => {
  const { id, type } = e.data || {};
  try {
    if (type === 'init') {
      await initWorker(e.data.urls);
      self.postMessage({ id, ok: true });
      return;
    }
    if (type === 'write') {
      const out = await editPdf({
        mupdf,
        bytes: e.data.bytes ? new Uint8Array(e.data.bytes) : null,
        imageDoc: e.data.imageDoc
          ? { ...e.data.imageDoc, bytes: new Uint8Array(e.data.imageDoc.bytes) }
          : null,
        fontCatalogue,
        loadFontBytes,
        operations: e.data.operations || {},
      });
      self.postMessage({ id, ok: true, pdfBytes: out.buffer }, [out.buffer]);
      return;
    }
    throw new Error(`unknown worker message: ${type}`);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};
