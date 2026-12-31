// Keep only the fields ocrAddBoxes needs. A live result points to
// whole glyph sets and scan canvases. Use the same compact format for
// worker messages and stored reads. Update OCR_CACHE_VERSION if the
// payload shape changes.

function srcAt(L) {
  const m = new Map();
  for (const g of L.glyphs || []) if (g.src) m.set(g.pen, g.src);
  return m;
}

// A pool of the font lookup may hold sets of several sizes: { set name: px }.
// Without them every letter of the line would take the first set's size.
function setSizes(set) {
  if (set.sizes) return { sizes: set.sizes };
  const parts = set.parts || [];
  return new Set(parts.map(p => p.sizePx)).size > 1 ? { sizes: Object.fromEntries(parts.map(p => [p.name, p.sizePx])) } : {};
}

// Why a letter at a bar is no evidence: too little of it shows (unproven), only an
// accent on it may be hidden (accent), these letters fit there as well (also).
// Which letter it is may be open and where it starts not (stands)
const ocrDoubtOf = g => (g.unproven ? { unproven: true, ...(g.accent ? { accent: true } : {}), ...(g.also ? { also: g.also } : {}), ...(g.stands ? { stands: true } : {}) } : {});

// a line's pens besides black, 'r,g,b' each
const otherInks = L => (L.inks || []).filter(c => c !== '0,0,0');

// eslint-disable-next-line no-unused-vars
function ocrSlimResult(res) {
  return {
    lines: (res.lines || []).map(L => { const src = srcAt(L); return {
      text: L.text, font: L.font, baseline: L.baseline, top: L.top, bot: L.bot,
      phy: L.phy ?? 0, clean: !!L.clean, residual: L.residual ?? 0,
      // how THIS line was read: its tolerance, through the page's palette map or
      // not, by a pool of sets or not. The lines of one page differ; a read that
      // says it only for the page (the full ladder) has none of the three
      ...(L.tol != null ? { tol: L.tol } : {}), ...(L.quant != null ? { quant: !!L.quant } : {}), ...(L.union != null ? { union: !!L.union } : {}),
      // read through other pens than black (gray, blue, …): which ones
      ...(otherInks(L).length ? { inks: otherInks(L) } : {}),
      // what a bar left of its row, and no text. box-rules.js may need its rows
      ...(L.fragOnly ? { fragOnly: true } : {}),
      // the pixels whose byte is not the one black ink gives — moved by the
      // producer's palette step, or drawn in another pen — as [x, y, lo, hi],
      // the black-ink bytes each may stand for. The pixel view compares by them,
      // or a certified line would differ. One flat array: a gray page has
      // thousands of them
      ...(L.moved?.length ? { moved: L.moved.flatMap(m => (typeof m === 'number' ? m : Array.from(m))) } : {}),
      // the space this line was shaped with — its set's calibration on the
      // page (blindocr readPage), since a Times header and a Courier body
      // on one page have different spaces; absent in older caches
      ...(L.spaceAdv != null ? { spaceAdv: L.spaceAdv } : {}),
      fails: Array.from(L.fails || []),
      // ink at a bar (or a rule) that is no letter of the text: the columns where it
      // starts. A certified line can have it, and then says so (line-boxes.js)
      ...(L.set && L.frags?.length ? { frags: Array.from(L.frags) } : {}),
      // … and of it the letters of which too little shows to say which they are,
      // [from, to) each: the hidden text reaches out to there (the refiner)
      ...(L.tips?.length ? { tips: L.tips.map(t => Array.from(t)) } : {}),
      // letters of the hidden text itself, named at a bar by what shows of them
      // (ocr-worker.js atBars). They stand beside the line, not in its text. Where one
      // shows past the bar is in `tips`, and nothing else is measured by them
      ...(L.cut?.length ? { cut: L.cut.map(g => ({ ch: g.ch, pen: g.pen, adv: g.adv, ...ocrDoubtOf(g) })) } : {}),
      boxes: (L.boxes || []).map(b => Array.from(b)),
      set: L.set ? { maxAsc: L.set.maxAsc, maxDesc: L.set.maxDesc, sizePx: L.set.sizePx, ...setSizes(L.set) } : null,
      // src: which set of a union pool drew the glyph. The engine records it on
      // L.glyphs[].src (entries are the glyphs in pen order, keyed by pen);
      // a slim result carries it on the entry already. Resolved HERE so the
      // slim is complete wherever it is taken — the worker slims before
      // ocrAddBoxes ever sees the line, and a union line whose entries lost
      // their src draws every glyph from the pool's first set (measured:
      // 303 of 1253 px wrong on an email header).
      // ink: the glyph's colour, '#rrggbb' — from the reader for a letter in
      // another pen, else stamped on the main thread after a read
      // (line-boxes.js inkColours); black glyphs carry none
      // unproven: a letter at a bar of which too little lies on the open page to
      // say that it is this one. It is read, but it is no evidence, and nothing
      // is measured from it
      entries: (L.entries || []).map(e => {
        const s = e.src ?? src.get(e.pen);
        return { i: e.i, pen: e.pen, adv: e.adv, ch: e.ch, ...(s ? { src: s } : {}), ...(e.ink ? { ink: e.ink } : {}), ...ocrDoubtOf(e) };
      }),
    }; }),
    spaceAdv: res.spaceAdv ?? null,                    // page-calibrated space (the fallback for a line without its own)
    ...(res.spaceAdvBySet ? { spaceAdvBySet: res.spaceAdvBySet } : {}),
    // the bars, and the rules (thin horizontal strokes): a rule under a
    // line's glyphs is its underline (line-boxes.js underlinedEntries)
    objects: (res.objects || []).filter(o => o.type === 'box' || o.type === 'rule')
      .map(o => ({ type: o.type, x0: o.x0, y0: o.y0, x1: o.x1, y1: o.y1 })),
  };
}

// eslint-disable-next-line no-unused-vars
function ocrSlimPass(pass) {
  // the page's weakest rung: for a line that does not say its own (above)
  return { tol: pass?.tol || 0, quant: !!pass?.quant, union: !!pass?.union, ...(pass?.lookup ? { lookup: true } : {}) };
}

// Reject stale reads when the hash of any file changes that a read is made with:
// what makes the page's picture (core/pdf-document.js and MuPDF), the engine, the
// glyphs, the worker, this file, the rules that say which bars get a second look
// and the ones that say which pages are not read at all, and line-boxes.js, which
// writes each letter's ink into the read (inkColours). Not ocr-tool.js: it calls
// them, and what it does with a finished read it does anew each time. Change
// OCR_CACHE_VERSION if its ocrReadOnePage does more to a read than that.
// The adapter can process a replay with ocrAddBoxes. Use OCR_CACHE_VERSION
// separately to check the payload format.
const OCR_READ_FILES = /^(plugins\/ocr_tool\/((engine|glyphs)\/|(ocr-worker|ocr-result|box-rules|line-boxes|page-kind)\.js$)|core\/pdf-document\.js$|vendor\/mupdf\/.*\.(js|wasm)$)/;
globalThis.ocrReadStamp = assets => Object.keys(assets || {}).filter(f => OCR_READ_FILES.test(f)).sort()
  .map(f => `${f.replace('plugins/ocr_tool/', '')}:${assets[f]}`).join(' ');
