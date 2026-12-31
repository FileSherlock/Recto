// ocr-worker.js — how a page is read, and the Worker that does it OFF the main
// thread (Recto-owned adapter, like ocr-tool.js; the engine files it loads are
// still verbatim tol0 copies).
//
// Two things in one file. OCRReading, below, reads one page; the page loads
// this file as a plain script and reads with it where there is no Worker. The
// message loop at the end runs only in a Worker. So both read by the same
// code, and the stamp a stored read carries (ocrReadStamp) covers it.
//
// THE READER. The font lookup (engine/readlookup.js) finds the page's fonts by
// an index and reads with those only. The index comes in one file with the
// glyphs, glyphs/library.glz (engine/library.js), loaded once per thread. If
// that file does not load, does not open, or the browser cannot unpack it, the
// full ladder (BlindOCR.readPageAuto) reads from glyphs.bin as it did before
// the lookup — many times slower, but it reads. It says so in the console:
// otherwise a broken library would show as slowness only.
//
// THE SECOND LOOK AT THE BARS (atBars). The reader takes one letter at a time.
// A letter a bar cuts stays open, or is read from very little, and a bar over
// the first letters of a line can hide the whole line from it. engine/cuts.js
// asks again at the bars the app keeps (box-rules.js). Into the lines go open
// signs the bar had kept from being read (a comma that touches it), lines the
// reader had missed, and a mark on letters whose open pixels do not settle them.
// Letters of the hidden text go beside the line (`cut`) with their marks, never
// into its text. There they would pass for visible letters next to the bar, and
// the matcher's pixel test would take their ink for explained: twice as many
// wrong names were left (recto-eval, 2026-12-31). The line learns of them only
// how far out the hidden text shows past the black (`tips`). Most bars that leave
// letters partly open can be measured by that alone. Where nothing better is
// known the first read stands: its doubts stay doubts, no unread place is added
// and no certificate lost. Each of these once cost right widths (recto-eval,
// tools/label-bars.mjs).
//
// Why a Worker: the engine is synchronous JavaScript that yields to the event
// loop only now and then, and a page in a face the sets do not carry takes
// tens of seconds in the ladder, during which zooming and page changes froze.
// The adapter builds the page buffer from the viewer's raster (that needs a
// canvas, so it stays on the main thread), posts it here, and gets back the
// SLIM result (ocr-result.js — the same shape the precomputed cache stores and
// ocrAddBoxes consumes), so nothing crossing the thread boundary references a
// glyph set.
//
// A read is cancellable: the engine yields when it has a progress callback,
// which is when a 'cancel' message is seen; the callback then throws and the
// read stops (a 'cancelled' reply, no result).
//
// In:  { type: 'init', scripts: [url…] }         load engine + ocr-result.js
//      { type: 'read', id, w, h, gray: Float32Array, rgbQuant?, converted?, bandLo?,
//        bandHi?, whitened?, lost?: Uint8Array, graphics?, rgb?, pens?, penAt?, pictures? (BlindOCR.whitenColored's page),
//        libraryUrl: url | null, setUrls: [url…], passHint, carry: 'none' | 'new' | 'keep' }
//      { type: 'cancel' }
// Out: { type: 'ready' }
//      { type: 'progress', id, pass, done, total }
//      { type: 'result', id, res, pass, reader, noLibrary }  res = ocrSlimResult(...), reader: 'lookup' | 'ladder'
//      { type: 'cancelled', id }
//      { type: 'error', id, message }
'use strict';

globalThis.OCRReading = (() => {
  let library;                  // promise of this thread's library, or of null: it was tried and does not load
  let failed = false;

  async function fetchLibrary(url) {
    if (!url) throw new Error('the site has no glyphs/library.glz');
    if (typeof DecompressionStream === 'undefined') throw new Error('this browser has no DecompressionStream');
    const open = async cache => {
      const r = await fetch(url, { cache });
      if (!r.ok) throw new Error(`${url} (${r.status})`);
      const body = new Uint8Array(await r.arrayBuffer());
      // (a server that calls the file `Content-Encoding: gzip` has had it unpacked already)
      const packed = body[0] === 0x1f && body[1] === 0x8b;
      return OCRLibrary.open(!packed ? body : new Uint8Array(await new Response(new Response(body).body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()));
    };
    // a url with the content's hash never means other bytes: the browser may keep it. If what it
    // kept does not open (a proxy's page, a cut file), it would keep that as well: once more, past it
    const kept = /[?&]v=/.test(url);
    return open(kept ? 'default' : 'no-store').catch(e => { if (!kept) throw e; return open('reload'); });
  }
  const openLibrary = url => library ??= fetchLibrary(url).catch(e => {
    console.warn('OCR: no font lookup, reading with the full ladder —', e?.message || e);
    failed = !!url && typeof DecompressionStream !== 'undefined';      // (else there is nothing to try again)
    return null;
  });
  // A library that failed is tried again for the next read of a document: one fault
  // of the line would have cost every later document in this tab its lookup.
  const retry = () => { if (failed) { failed = false; library = undefined; } };

  // every glyph set: the library's, or those of glyphs.bin (which loadSets keeps)
  async function allSets({ libraryUrl, setUrls }) {
    const lib = await openLibrary(libraryUrl);
    if (lib) return lib.all();
    const sets = await BlindOCR.loadSets(setUrls);
    if (!sets.length) throw new Error('glyph sets failed to load');
    return sets;
  }

  // Not after the ladder: its lines do not say how each of them was read. If anything
  // goes wrong here, the first read stands. A line it did not change is handed on as it
  // was: shaping measures a page's word space from all its lines, so one more letter at
  // a bar moved the space of every other line by a hair.
  function atBars(page, res) {
    try {
      const only = OCRBoxRules.filter(page, res.lines, res.objects).kept.filter(o => o.type === 'box');
      const lines = only.length ? OCRCuts.readCuts(page, res.lines, res.objects, { only, apart: true }).lines : res.lines;
      if (lines.every((L, i) => L === res.lines[i])) return res;
      const { spaceAdv, spaceAdvBySet, ...anew } = BlindOCR.shape(lines.map(L => ({ ...L })), res.objects, L => L.font);        // text, entries and spaces anew
      if (res.spaceAdv == null) return { ...res, ...anew, spaceAdv, spaceAdvBySet };      // the first read had too few words to measure one: every line gains
      return { ...res, ...anew, lines: anew.lines.map((L, i) => (lines[i] === res.lines[i] ? res.lines[i] : L)) };
    } catch (e) {
      console.warn('OCR: no second look at the bars of this page —', e);
      return res;
    }
  }

  /**
   * readPage(page, from, opts) → { res (slim), pass, reader: 'lookup' | 'ladder', noLibrary: true where that is why }
   * page: what BlindOCR.whitenColored made. from: { libraryUrl, setUrls }.
   * opts: { progress(pass, done, total): what it throws ends the read (a Stop) and comes out of here,
   *   carry: an object the caller keeps over one document, or null, passHint: the last pass of the ladder }.
   */
  async function readPage(page, from, { progress, carry = null, passHint = null } = {}) {
    // each reader has its own object there: they keep different things
    const own = reader => carry && (carry[reader] ??= {});
    let stop = null;
    const say = progress && ((...at) => { try { progress(...at); } catch (e) { stop = e; throw e; } });
    const done = ({ res, pass }, reader, noLibrary) => ({ res: ocrSlimResult(res), pass: ocrSlimPass(pass), reader, ...(noLibrary ? { noLibrary } : {}) });

    const lib = await openLibrary(from.libraryUrl);
    if (lib) try {
      const { res, pass } = await OCRReadLookup.readPageAuto(page, lib, { progress: say, carry: own('lookup') });
      return done({ res: atBars(page, res), pass }, 'lookup');
    } catch (e) {
      if (stop) throw stop;
      // one page the lookup trips over must not end the read of a document
      console.warn('OCR: the font lookup failed on a page, reading it with the full ladder —', e);
    }
    const sets = await allSets(from);
    return done(await BlindOCR.readPageAuto(page, sets, { progress: say, carry: own('ladder'), passHint }), 'ladder', !lib);
  }

  return { readPage, allSets, retry };
})();

// ── in a Worker ───────────────────────────────────────────────
if (typeof importScripts === 'function') {
  let carry = null;       // what a whole-document read keeps between its pages
  let cancelled = false;
  class Cancelled extends Error {}
  const goOn = () => { if (cancelled) throw new Cancelled(); };

  self.onmessage = async (e) => {
    const m = e.data;
    if (m.type === 'init') {
      try {
        importScripts(...m.scripts);
        self.postMessage({ type: 'ready' });
      } catch (err) {
        self.postMessage({ type: 'error', id: null, message: 'engine scripts: ' + (err?.message || err) });
      }
      return;
    }
    if (m.type === 'cancel') { cancelled = true; return; }
    if (m.type !== 'read') return;
    cancelled = false;
    try {
      if (m.carry === 'none') carry = null;
      else if (m.carry === 'new' || !carry) carry = {};
      if (m.carry !== 'keep') OCRReading.retry();
      // the page as whitenColored made it: the engine reads the colour law's
      // band, the whitened map and the lost ink from it, as on the main thread —
      // and the page's own colours (rgb, with the pens found in them), through
      // which it redraws a line on a palette page, and where the icons stand
      const page = { w: m.w, h: m.h, gray: m.gray };
      for (const k of ['rgbQuant', 'converted', 'bandLo', 'bandHi', 'whitened', 'graphics', 'lost', 'rgb', 'shown', 'pens', 'penAt', 'pictures']) if (m[k]) page[k] = m[k];
      const { res, pass, reader, noLibrary } = await OCRReading.readPage(page, { libraryUrl: m.libraryUrl, setUrls: m.setUrls }, {
        passHint: m.passHint,
        carry,
        progress: (p, d, t) => {
          goOn();
          self.postMessage({ type: 'progress', id: m.id, pass: ocrSlimPass(p), done: d, total: t });
        },
      });
      goOn();
      self.postMessage({ type: 'result', id: m.id, res, pass, reader, noLibrary });
    } catch (err) {
      if (cancelled || err instanceof Cancelled) self.postMessage({ type: 'cancelled', id: m.id });
      else self.postMessage({ type: 'error', id: m.id, message: String(err?.message || err) });
    }
  };
}
