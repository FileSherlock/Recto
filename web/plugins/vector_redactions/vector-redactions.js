// vector-redactions.js — Detects black redaction bars on born-digital
// (rendered) PDF pages where page rasters are synthesized rather than scanned,
// creates redaction boxes with ink bounds, and connects them to embedded text
// lines so redaction_refiner and redaction_matching work out of the box.
//
// Coexists cleanly with ocr_tool and manual redaction boxes: if another source
// places a redaction box over the same bar, the vectorSource box yields to it.
(function () {
  'use strict';

  const OVERLAP_DUP = 0.45;
  const vrState = {
    docHash: null,
    donePages: new Set(),
    inflightPages: new Set(),
  };

  function resetState() {
    vrState.docHash = null;
    vrState.donePages.clear();
    vrState.inflightPages.clear();
  }

  function syncDocHash() {
    const hash = typeof state !== 'undefined' ? state.docHash : null;
    if (hash !== vrState.docHash) {
      vrState.docHash = hash;
      vrState.donePages.clear();
      vrState.inflightPages.clear();
    }
    return hash;
  }

  // If another detector (e.g. ocr_tool) or the user placed a redaction box over
  // the same bar on a rendered page, drop our vectorSource duplicate so two
  // boxes never stack on one bar.
  function yieldSupersededBoxes() {
    if (typeof utbState === 'undefined' || typeof VectorRedactionsCore === 'undefined') return 0;
    const vectorBoxes = utbState.boxes.filter(b => b.type === 'redaction' && b.vectorSource);
    if (!vectorBoxes.length) return 0;
    const others = utbState.boxes.filter(b => b.type === 'redaction' && !b.vectorSource);
    if (!others.length) return 0;

    let removed = 0;
    for (const vb of vectorBoxes) {
      const covered = others.some(ob => ob.page === vb.page && VectorRedactionsCore.overlapShare(vb, ob) > OVERLAP_DUP);
      if (covered) {
        utbState.removeBox(vb.id);
        globalThis.removeBoxFromSVG?.(vb.id);
        removed++;
      }
    }
    return removed;
  }

  // webgl_mask's region finder. That plugin runs it in a worker of its own,
  // so the page itself has none until it is asked for here: once, by the
  // build's content-hashed URL. (Without this the detector never ran in the
  // page — `MaskCore` was undefined there — and the bars of a rendered page
  // were whatever another reader made of them.)
  let maskCore = null;
  function ensureMaskCore() {
    if (typeof MaskCore !== 'undefined') return Promise.resolve(true);
    const path = 'plugins/webgl_mask/mask-core.js';
    if (typeof document === 'undefined' || typeof assetURL !== 'function' || !globalThis.RECTO_ASSETS?.[path]) return Promise.resolve(false);
    maskCore ||= new Promise(resolve => {
      const el = document.createElement('script');
      el.src = assetURL(path);
      el.onload = () => resolve(typeof MaskCore !== 'undefined');
      el.onerror = () => { maskCore = null; resolve(false); };
      document.head.appendChild(el);
    });
    return maskCore;
  }

  async function detectPage(pageNum) {
    if (typeof Doc === 'undefined' ||
        typeof VectorRedactionsCore === 'undefined' || typeof utbState === 'undefined' ||
        typeof UnifiedTextBox !== 'function') {
      return 0;
    }
    if (!(await ensureMaskCore())) return 0;
    const hash = syncDocHash();
    if (!hash || !(pageNum >= 1)) return 0;
    if (vrState.donePages.has(pageNum) || vrState.inflightPages.has(pageNum)) return 0;
    vrState.inflightPages.add(pageNum);

    try {
      const [px, size] = await Promise.all([
        Doc.pagePixels(pageNum, { gray: true }),
        Doc.pageSize(pageNum),
      ]);
      if (typeof state !== 'undefined' && state.docHash !== hash) return 0;
      vrState.donePages.add(pageNum);
      if (!px || px.source !== 'render' || !px.samples) return 0;

      const sx = (size?.width || px.width) / px.width;
      const sy = (size?.height || px.height) / px.height;

      // Convert any already-hydrated embedded spans on this page into raster space for thin-rule disambiguation
      const pageSpans = utbState.boxes
        .filter(b => b.page === pageNum && b.type === 'embedded')
        .map(b => ({ x: b.x / sx, y: b.y / sy, w: b.w / sx, h: b.h / sy }));

      const map = MaskCore.regions(px.samples, px.width, px.height);
      const rawBars = VectorRedactionsCore.detectBars(px.samples, px.width, px.height, map, { spans: pageSpans });
      if (!rawBars.length) return 0;

      const existing = utbState.boxes.filter(b => b.type === 'redaction' && b.page === pageNum);
      let added = 0;

      for (const rb of rawBars) {
        const boxGeom = { x: rb.x * sx, y: rb.y * sy, w: rb.w * sx, h: rb.h * sy };
        if (existing.some(e => VectorRedactionsCore.overlapShare(e, boxGeom) > OVERLAP_DUP)) continue;

        const created = new UnifiedTextBox({
          type: 'redaction',
          page: pageNum,
          text: '',
          ...boxGeom,
          ink: { x0: boxGeom.x, x1: boxGeom.x + boxGeom.w },
        });
        created.vectorSource = true;
        utbState.addBox(created);
        existing.push(created);
        if (typeof renderBox === 'function') renderBox(created);
        added++;
      }

      if (added > 0) {
        if (typeof utbConnectRedactionsToLines === 'function') await utbConnectRedactionsToLines();
        if (typeof state !== 'undefined' && state.docHash !== hash) return added;
        if (typeof calculateAllWidths === 'function') calculateAllWidths();
      }
      return added;
    } catch (err) {
      if (!err?.closed) console.warn('[vector_redactions]', err);
      return 0;
    } finally {
      vrState.inflightPages.delete(pageNum);
    }
  }

  if (typeof PDFHooks !== 'undefined') {
    // Reset on document:opening (before page 1 of the new document renders);
    // viewer:clear also fires on every page turn, so only clear when no doc is open.
    PDFHooks.on('document:opening', resetState);
    PDFHooks.on('viewer:clear', () => {
      if (typeof state === 'undefined' || !state.numPages) resetState();
    });
    PDFHooks.on('page:rendered', d => {
      const p = d?.pageNum ?? d?.page ?? (typeof state !== 'undefined' ? state.currentPage : 1);
      detectPage(p);
    });
    PDFHooks.on('document:loaded', async () => {
      if (typeof utbState === 'undefined') return;
      if (utbState.boxes.some(b => b.type === 'redaction' && b.vectorSource)) {
        if (typeof utbConnectRedactionsToLines === 'function') await utbConnectRedactionsToLines();
        if (typeof calculateAllWidths === 'function') calculateAllWidths();
      }
    });
    PDFHooks.on('redactions:connected', yieldSupersededBoxes);
  }

  globalThis.VectorRedactions = {
    state: vrState,
    detectPage,
    yieldSupersededBoxes,
    extractBoxesFromMask: (map, w, h) => VectorRedactionsCore.detectBars(null, w, h, map),
  };
})();
