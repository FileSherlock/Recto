// audit-worker.js — dedicated module worker for the Redaction Audit plugin.
//
// Owns its own MuPDF + HarfBuzz WebAssembly instances so an audit never stalls
// page rendering or text editing on the main thread, and terminating the worker
// when a document closes returns the wasm heap to the browser.

import { auditDocument } from './engine/audit.mjs';
import { triageDocument } from './engine/triage.mjs';
import { measurePage } from './measure.mjs';
import { mergeWordlists } from './engine/wordlist-parse.mjs';

let mupdf = null;
let hb = null;
let wordlists = { words: [], names: [], entries: 0 };
let activeWarnings = null;

async function sha256Hex(bytes) {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function initWorker(urls) {
  if (mupdf) return;
  globalThis.$libmupdf_wasm_Module = {
    locateFile: file => (file.endsWith('.wasm') ? urls.wasm : file),
    printErr(msg) { if (activeWarnings) activeWarnings.push(String(msg)); },
  };
  const loads = [
    import(urls.mupdf),
    import(urls.hb),
    urls.maskCore ? import(urls.maskCore).catch(() => null) : Promise.resolve(null),
  ];
  const [m, h] = await Promise.all(loads);
  mupdf = m;
  hb = h;

  if (Array.isArray(urls.wordlists) && urls.wordlists.length) {
    const fetched = [];
    for (const item of urls.wordlists) {
      try {
        const res = await fetch(item.url);
        if (res.ok) fetched.push({ name: item.name, bytes: new Uint8Array(await res.arrayBuffer()) });
      } catch { /* optional wordlist unavailable */ }
    }
    if (fetched.length) wordlists = mergeWordlists(fetched);
  }
}

async function runAuditJob({ bytes, fileName, lang = 'en', pages = null, noContext = false }) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const warnings = [];
  activeWarnings = warnings;
  try {
    const { result, bars, summary, fixes } = auditDocument({
      mupdf,
      hb,
      MaskCore: globalThis.MaskCore || null,
      bytes: data,
      pages,
      lang,
      words: wordlists.words.length ? wordlists.words : null,
      wordlistNames: wordlists.names,
      noContext: !!noContext,
    });
    const sha256 = await sha256Hex(data);
    return {
      tool: 'recto-audit',
      version: '0.1.0',
      command: 'audit',
      ok: true,
      file: {
        name: fileName || 'document.pdf',
        bytes: data.byteLength,
        ...(sha256 ? { sha256 } : {}),
      },
      warnings,
      summary,
      producer: result.producer,
      redactor: result.redactor,
      pdf: result.pdf,
      pages: {
        count: result.pages.count,
        kinds: result.pages.kinds,
        checked: result.pages.list.length,
        list: result.pages.list,
      },
      documentFindings: result.findings,
      bars,
      fixes,
      fonts: result.fonts.map(f => ({
        name: f.name,
        embedded: f.embedded,
        subset: f.subset,
        alphabet: f.alphabet,
        residue: f.residue,
      })),
      wordlists: wordlists.words.length
        ? { files: wordlists.names, entries: wordlists.entries, tested: wordlists.words.length }
        : null,
    };
  } finally {
    activeWarnings = null;
  }
}

async function runTriageJob({ bytes, fileName, lang = 'en', pages = null }) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const warnings = [];
  activeWarnings = warnings;
  try {
    const triage = triageDocument({
      mupdf,
      hb,
      MaskCore: globalThis.MaskCore || null,
      bytes: data,
      pages,
      lang,
      warnings,
    });
    const sha256 = await sha256Hex(data);
    return {
      tool: 'recto-audit',
      version: '0.1.0',
      command: 'triage',
      ok: true,
      file: {
        name: fileName || 'document.pdf',
        bytes: data.byteLength,
        ...(sha256 ? { sha256 } : {}),
      },
      ...triage,
    };
  } finally {
    activeWarnings = null;
  }
}

self.onmessage = async e => {
  const { id, type } = e.data || {};
  try {
    if (type === 'init') {
      await initWorker(e.data.urls);
      self.postMessage({ id, ok: true });
      return;
    }
    if (type === 'audit') {
      const report = await runAuditJob(e.data);
      self.postMessage({ id, ok: true, report });
      return;
    }
    if (type === 'triage') {
      const report = await runTriageJob(e.data);
      self.postMessage({ id, ok: true, report });
      return;
    }
    if (type === 'measure') {
      const report = measurePage({ mupdf, hb, MaskCore: globalThis.MaskCore || null, bytes: new Uint8Array(e.data.bytes), page: e.data.page });
      self.postMessage({ id, ok: true, report });
      return;
    }
    throw new Error(`unknown request: ${type}`);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};
