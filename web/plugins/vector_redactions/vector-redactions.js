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
  const SAME_BAR = 0.6;          // a bar of the PDF and one of the picture are the same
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

  // ── The PDF's own word on a bar ──
  // The picture gives a bar's edges to a pixel, and a font that is not
  // installed is stood in for by another. The file knows both: where a
  // reader of it is on the page (window.RedactionAudit.measure), the bar takes
  // the edges of the text it hides, and names are measured in the letters the
  // PDF itself carries (window.pdfMeasureWidths below).
  const measured = new WeakMap();            // bar → what the PDF says of it
  const KIND_WORD = { glyph: 'the letter beside it', space: 'the space beside it', margin: 'where the other lines of the page start' };
  function edgeOf(side, m, isLeft) {
    const s = m[isLeft ? 'left' : 'right'];
    const says = m.cut != null
      ? `The program that made this bar cut it to the letters it removed${m.cut ? ` and set it ${m.cut} pt to the left` : ''}: the bar's own edge in the PDF is the text's.${s?.space ? ' One space beside the text is under the bar, too.' : ''}`
      : `The PDF says where the hidden text ends: at ${KIND_WORD[s?.kind] || 'the letters beside it'}${s?.space ? ', less one space' : ''}.`;
    return { kind: 'given', says, token: side?.token, space: side?.space || 0, partial: false };
  }
  async function measurePage(pageNum) {
    const reader = globalThis.RedactionAudit?.measure;
    const mine = () => utbState.boxes.filter(b => b.type === 'redaction' && b.vectorSource && b.page === pageNum);
    if (typeof reader !== 'function' || !mine().length) return 0;
    const hash = state.docHash;
    const [r, size] = await Promise.all([reader(pageNum), Doc.pageSize(pageNum)]);
    if (state.docHash !== hash || !r?.bars?.length || !(r.width > 0)) return 0;
    const sx = size.width / r.width, sy = size.height / r.height, [ox, oy] = r.origin;
    let n = 0;
    for (const m of r.bars) {
      const at = { x: (m.rect[0] - ox) * sx, y: (m.rect[1] - oy) * sy, w: (m.rect[2] - m.rect[0]) * sx, h: (m.rect[3] - m.rect[1]) * sy };
      const box = mine().find(b => VectorRedactionsCore.overlapShare({ ...at, x: b.ink?.x0 ?? b.x, w: b.ink ? b.ink.x1 - b.ink.x0 : b.w, y: b.y, h: b.h }, at) > SAME_BAR);
      if (!box) continue;
      const was = box.refineInfo;
      if (box.refined !== true && was && (was.x !== box.x || was.w !== box.w)) continue;   // moved by hand
      box.x = (m.x0 - ox) * sx;
      box.w = (m.x1 - m.x0) * sx;
      box.refined = true;
      box.bold = m.faces[0].bold;
      box.italic = m.faces[0].italic;
      box.refineInfo = {
        source: 'pdf', exact: true, x: box.x, w: box.w, remnants: [], blocked: was?.blocked || { left: false, right: false }, margin: { left: false, right: false },
        left: edgeOf(was?.left, m, true), right: edgeOf(was?.right, m, false), tolerance: m.tolerancePt * sx,
      };
      measured.set(box, { ...m, sx });
      if (typeof renderBox === 'function') renderBox(box);
      n++;
    }
    if (n && typeof calculateAllWidths === 'function') calculateAllWidths();
    return n;
  }

  /** One candidate string's width in pt for a measured bar and one of its faces,
   *  including pair and boundary kerning when active; null if a character is lacking. */
  function measureTextPt(m, text, face = m?.faces?.[0]) {
    if (!m || !face) return null;
    const space = face.chars[' '], kern = face.kern, hole = m.x1 - m.x0;
    let w = 0, prev = '', first = '', last = '';
    for (const c of text) {
      const ch = /\s/.test(c) ? ' ' : c;
      const a = face.chars[c] ?? (ch === ' ' ? space : 0);
      if (!a) return null;
      if (!first) first = ch;
      if (prev && kern) w += kern[prev + ch] || 0;
      w += a;
      prev = ch;
      last = ch;
    }
    if (m.right?.adj && last && kern) w += kern[last + m.right.adj] || 0;
    if (m.left?.either) {
      const mCh = m.left.markAdj;
      const wNoSpace = w + (mCh && first && kern ? (kern[mCh + first] || 0) : 0);
      const wSpace = w + space + (kern ? ((mCh ? (kern[mCh + ' '] || 0) : 0) + (first ? (kern[' ' + first] || 0) : 0)) : 0);
      return Math.abs(wSpace - hole) < Math.abs(wNoSpace - hole) ? wSpace : wNoSpace;
    }
    if (m.left?.adj && first && kern) w += kern[m.left.adj + first] || 0;
    return w;
  }

  /** Texts in the letters the PDF carries, px → { widths: (number|null)[], face,
   *  lacking } — null for a bar the PDF says nothing of. A text with a letter the
   *  font does not have gets null: `lacking` counts them. Where a space may stand
   *  between a mark and the text, a text is taken the way it comes nearer. */
  function pdfMeasureWidths(box, strings) {
    const m = measured.get(box);
    const face = m?.faces.find(f => f.bold === !!box.bold && f.italic === !!box.italic);
    if (!face) return null;
    let lacking = 0;
    const widths = strings.map(s => {
      const w = measureTextPt(m, s, face);
      if (w == null) { lacking++; return null; }
      return w * m.sx;
    });
    return { widths, face: face.font, lacking };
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
        measurePage(pageNum).catch(e => { if (!e?.cancelled && !e?.closed) console.warn('[vector_redactions]', e); });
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

  globalThis.pdfMeasureWidths = pdfMeasureWidths;
  globalThis.VectorRedactions = {
    state: vrState,
    detectPage,
    measurePage,
    measureTextPt,
    yieldSupersededBoxes,
    extractBoxesFromMask: (map, w, h) => VectorRedactionsCore.detectBars(null, w, h, map),
  };
})();
