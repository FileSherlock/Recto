// hypothesis-view.js — the string-hypothesis seam: window.ocrTestHypothesis
// (box, name) → Promise<verdict | null>, consumed by redaction_matching's
// scoreMatches after every width recompute (guide/plugins/redaction-refiner/
// pixel-evidence-plan.md) — and, at the end of the file, the width seam
// window.ocrMeasureWidths(box, strings), which measures candidates in the
// page's own face. It draws a candidate name where the refiner put
// the bar — the line's own glyph set, baseline, y-phase and ¼-px pens —
// composites the bar over it as the redactor did, and lets the page bytes
// outside the bar's black body judge it (tol0 engine/hypothesis.js, synced
// verbatim; certified there by test/hypothesis.test.js and
// tools/hypothesis-bench.mjs). Nothing here identifies a sliver: a name is
// contradicted, consistent, or without evidence, and two consistent names
// are a tie.
//
// Inputs, all already on the page:
//   the neighbour words        RedactionRefiner.neighboursFor(box) — the OCR
//                              segments left/right of the bar with their
//                              baseCharPositions (the reader's pens)
//   the line's terms           span.ocr: font (set), baseline, phy, tol,
//                              top/bot, quant; the row space and the gap to
//                              each neighbour from box.refineInfo (the
//                              refiner's verdict — hvRowSpace, hvGap)
//   the page bytes + bar model pixel-view.js pvPageInfo: the whitened page,
//                              detectObjects (objects + edge model), quant
//   the sets                   pvSetsForBox / pvEnsureSets
// null, with the reason in OCRHypothesisView.reasons, when the row has no
// OCR segments, no set is loaded for the face, the raster is not 1:1, or no
// detected box overlaps the bar.
'use strict';

const hypothesisView = { reasons: new Map(), last: null };

function hvReason(box, why) {
  hypothesisView.reasons.set(box.id, why);
  hypothesisView.last = why;
  return null;
}

// a span's glyphs at their measured pens (page px), as render.js wants them
function hvSpanGlyphs(span, sx, setInfo) {
  const out = [];
  for (const cp of span.baseCharPositions || []) {
    if (cp.ligTail) continue;
    const ch = cp.lig || cp.c;
    if (ch === ' ' || ch === '□') continue;
    out.push({ ch, pen: (span.x + cp.x) / sx, set: (cp.src && setInfo.byName.get(cp.src)) || setInfo.primary });
  }
  return out;
}

// the neighbour word's char positions within its span: [{cp, x0, x1}] in
// viewBox px, glyph chars only
function hvWordChars(word) {
  const span = word.span, cps = span.baseCharPositions || [];
  const chars = [];
  for (const cp of cps) {
    if (cp.ligTail || !cp.c || !cp.c.trim()) continue;
    const x0 = span.x + cp.x, x1 = x0 + (cp.w || 0);
    if (x1 > word.x0 - 1e-6 && x0 < word.x1 + 1e-6) chars.push({ cp, x0, x1 });
  }
  return chars;
}

// the producer's metrics on this page — advances and kern pairs — measured
// from the OCR boxes' pens (render.js pageMetrics): a document set in
// another build of the face draws the same glyphs at other advances, and a
// kerned pair sits 1–2 px off the plain advance. Cached per document page.
const hvKern = new Map();
function hvKernTable(pageNum, spaceAdv) {
  const key = `${state.docHash}|${pageNum}`;
  if (hvKern.has(key)) return hvKern.get(key);
  const lines = [];
  for (const b of utbState.boxes) {
    if (b.type !== 'ocr' || b.page !== pageNum || !b.baseCharPositions) continue;
    const glyphs = [];
    for (const cp of b.baseCharPositions) {
      if (cp.ligTail) continue;
      const ch = cp.lig || cp.c;
      if (ch === ' ' || ch === '□' || !ch) { glyphs.push({ ch: ' ', pen: b.x + cp.x, adv: cp.w || 0 }); continue; }
      glyphs.push({ ch, pen: b.x + cp.x, adv: cp.w || 0 });
    }
    lines.push({ glyphs: glyphs.filter(g => g.ch !== ' ') });
  }
  const k = OCRRender.pageMetrics(lines, spaceAdv);
  hvKern.set(key, k);
  return k;
}
window.PDFHooks?.on('document:loaded', () => hvKern.clear());

// The space between a candidate's words, viewBox px: the row's — the space
// the refiner derived the bar's edges with (box.refineInfo: a side's space,
// the face's natural advance or a justified row's stretched median), so
// name and bar are one measure. A side where a mark binds to the name ("(",
// "<", the comma after it) carries no space (0) — it says nothing about the
// row, and taken as the row's it measured "(Name Here)" one space short:
// the other side's is taken. With neither — a bar between two marks, or
// before the refiner has run — the row's own measure as the refiner takes
// it (RedactionRefiner.rowSpaceWidth over the row's spans: a justified line
// stretches every space alike; a bar opening such a line before a comma
// measured 1.8 px short without it), natural being the face's own space under
// the page's producer law (pixel-view.js pvSpaceAdv: the space typed text
// gets, which the page's natural gaps measure to 0.03 px), its face loaded
// first. The reader's calibration (box.ocr.spaceAdv) is the last resort: an
// estimate made for counting spaces, it runs low (3.19 px against 4.00 on a
// Times e-mail).
async function hvRowSpace(box, span, set, sx, spans) {
  const ri = box.refineInfo;
  const side = [ri?.left, ri?.right].find(s => s?.space > 0);
  if (side) return side.space;
  await hvFace(set);
  const natural = pvSpaceAdv(span, set, pvLaw(span, set)) * sx;
  return spans && typeof RedactionRefiner?.rowSpaceWidth === 'function' ? RedactionRefiner.rowSpaceWidth(spans, natural) : natural;
}
// pvSpaceAdv needs the face behind the set: start loading it, and wait
async function hvFace(set) {
  if (pvFaceOfSet(set)) return;
  const st = set.dynamic ? null : pvSetStyle(set.name);
  const loading = st ? pvFaces.get(pvFaceUrl(st.family, st.bold, st.italic)) : null;
  if (loading instanceof Promise) await loading;
}
// The set a hidden name is drawn in: the glyph's beside the bar (the left
// one's, else the right one's) while the bar has that glyph's weight and
// slant. The bar's own style decides where they differ: the connect step
// gives a bar after a bold "From:" the face of the value, not the label's
// (embedded_text_viewer/etv-fetch.js valueFaceFor), and the Text panel lets a
// person say otherwise. Then the set is the other neighbour's, if that has
// the style, else the page's own for it (pvSetsForBox).
function hvNameSet(box, leftChars, rightChars, setInfo) {
  const setAt = c => (c?.cp.src && setInfo.byName.get(c.cp.src)) || setInfo.primary;
  const beside = [leftChars[leftChars.length - 1], rightChars[0]].filter(Boolean).map(setAt);
  const first = beside[0] || setInfo.primary;
  const styled = set => { const st = pvStyleOf(set); return !st || (!!st.bold === !!box.bold && !!st.italic === !!box.italic); };
  const hit = [first, ...beside].find(styled);
  if (hit) return hit;
  const own = pvSetsForBox({ page: box.page, x: box.x, y: box.y, w: box.w, h: box.h, text: '',
    fontFamily: pvStyleOf(first).family, sizePt: first.sizePx / GEO.docPxPerPt(), bold: !!box.bold, italic: !!box.italic });
  return own?.primary || first;
}
// Did the producer kern a family? Asked where the law of the bar's set has no
// evidence: kerned is then false by default (producerMetrics: kernable 0), and
// an e-mail whose only kerned pair is the "ff" under the bar was laid plain,
// 0.34 px off. The family's other sets say: its pairs as the page (else the
// document) shows them against the face's table — the slope is 1 where it
// kerned, 0 where not. A bold "To:" on the row above is enough. undefined
// with no pair to look at.
async function hvFamilyKerned(pageNum, family) {
  const tables = new Map();
  const slope = async boxes => {
    let xy = 0, xx = 0;
    for (const b of boxes) {
      const entries = (b.ocr.entries || []).filter(e => e.ch !== '□');
      for (let k = 1; k < entries.length; k++) {
        const a = entries[k - 1], c = entries[k], name = c.src || b.ocr.font.split('+')[0];
        if (c.i !== a.i + 1 || (a.src || null) !== (c.src || null)) continue;
        const st = pvSetStyle(name);
        if (st?.family !== family) continue;
        if (!tables.has(name)) tables.set(name, (await window.FontCatalog?.metrics?.(family, st.bold, st.italic, b.sizePt * GEO.docPxPerPt()))?.kern || {});
        const kern = tables.get(name)[a.ch + c.ch];
        if (!kern || Math.abs(kern) < 0.25) continue;
        xy += kern * (c.pen - a.pen - a.adv); xx += kern * kern;
      }
    }
    return xx ? xy / xx : null;
  };
  const read = utbState.boxes.filter(b => b.type === 'ocr' && b.ocr?.font && (b.ocr.trusted ?? b.ocr.clean));
  const here = await slope(read.filter(b => b.page === pageNum));
  const s = here ?? await slope(read.filter(b => b.page !== pageNum));
  return s == null ? undefined : s >= 0.5;
}
// The law the page's producer laid that set with (pixel-view.js pvLaw):
// advances rounded as the PDF rounds them, and the face's kern pairs where
// the producer kerned — the bar's own Pair kerning once someone chose it.
// null until a law is known. The face's kern table is awaited.
async function hvLaw(box, span, set) {
  const page = pvPageLaw(span, set);
  if (!page) return null;
  const seen = window.ocrProducerFor?.(box.page, set.name)?.kernable > 0;
  const kerning = box.kerningAuto === false ? !!box.kerning
    : seen ? !!page.kerned : await hvFamilyKerned(box.page, pvStyleOf(set)?.family) ?? !!page.kerned;
  const asked = { page: box.page, fontFamily: span.fontFamily, kerning, kerningAuto: true };
  pvLaw(asked, set);                                        // starts the table's load
  await Promise.allSettled([...pvKernTables.values()].filter(t => t instanceof Promise));
  return pvLaw(asked, set);
}

// ── Kerning beside a space ──
// The faces kern with the space too — Times draws A, T, V, W and Y closer
// after one (" A" −0.88 px at 16 px) and the space closer after P — and a
// producer that shapes whole lines applies it: "28 Aug" on an e-mail stands
// 0.88 px tighter than 28, a space, Aug. The kern table of the law
// (FontCatalog.metrics) has no pair with a space, so these come from the
// shaper, once per face and size: Map " A" | "P " → px, plain.
const hvSpaceKerns = new Map();   // `${family}|b|i|sizePx` → Promise<Map>
const HV_KERN_CHARS = [...Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)), ...'“”‘’–—…', ...Array.from({ length: 64 }, (_, i) => String.fromCharCode(192 + i))];
function hvSpacePairs(set) {
  const st = pvStyleOf(set);
  if (!st || typeof Shaping === 'undefined') return Promise.resolve(new Map());
  const key = `${st.family}|${st.bold ? 1 : 0}|${st.italic ? 1 : 0}|${set.sizePx}`;
  if (!hvSpaceKerns.has(key)) hvSpaceKerns.set(key, (async () => {
    const strings = [' ', ...HV_KERN_CHARS.flatMap(c => [c, ` ${c}`, `${c} `])], out = new Map();
    const r = await Shaping.widths({ strings, family: st.family, bold: !!st.bold, italic: !!st.italic,
      size: set.sizePx / GEO.docPxPerPt(), scale: GEO.docScale(), kerning: true, ligatures: false, space_width: null });
    const w = new Map(strings.map((t, k) => [t, r?.results?.[k]?.width]));
    for (const [t, v] of w) {
      if (t.length !== 2) continue;
      const k = v - w.get(t[0]) - w.get(t[1]);
      if (Number.isFinite(k) && Math.abs(k) > 1e-3) out.set(t, k);
    }
    return out;
  })().catch(() => new Map()));
  return hvSpaceKerns.get(key);
}
// Did THIS page's producer kern beside spaces? Its open word gaps say: where
// a pair with a space is kerned by the face, the gap is either the line's
// space or the line's space and the pair. Cached per law; without a vote a
// producer that kerned its words is taken to have kerned its lines.
const hvSpaceVotes = new WeakMap();
function hvKernsSpaces(pageNum, set, law, pairs) {
  if (hvSpaceVotes.has(law)) return hvSpaceVotes.get(law);
  let yes = 0, no = 0;
  for (const b of utbState.boxes) {
    if (b.type !== 'ocr' || b.page !== pageNum || !(b.ocr?.trusted ?? b.ocr?.clean) || !b.baseCharPositions) continue;
    const words = RedactionRefiner.rowWords([b]).map(w => ({ text: w.text, pens: ocrWordPens(b, w.x0, w.x1, { alone: true }) }));
    const gaps = [];
    for (let k = 1; k < words.length; k++) {
      const a = words[k - 1], c = words[k];
      if (!a.pens || !c.pens || a.pens.set !== set.name || c.pens.set !== set.name) continue;
      gaps.push({ w: c.pens.x0 - a.pens.x1, kern: (pairs.get(`${a.text[a.text.length - 1]} `) || 0) + (pairs.get(` ${c.text[0]}`) || 0) });
    }
    const plain = gaps.filter(g => Math.abs(g.kern) < 1e-3).map(g => g.w).sort((x, y) => x - y);
    if (plain.length < 2) continue;
    const space = plain[plain.length >> 1];
    for (const g of gaps) {
      if (Math.abs(g.kern) < 0.2 || Math.abs(g.w - space) > 1.5) continue;       // a wide gap is two spaces or a tab
      if (Math.abs(g.w - space - g.kern) < Math.abs(g.w - space)) yes++; else no++;
    }
  }
  const says = yes + no ? yes > no : !!law.kerned;
  hvSpaceVotes.set(law, says);
  return says;
}
// Everything kerning adds to a text between its neighbours, px on the page:
//   inside(t)  the pairs with the spaces between its own words
//   before(t)  between the left neighbour and the text: "28 " and " A" over a
//              space, "(T" where they touch
//   after(t)   the same on its right
// The refiner's edges are one plain space from the neighbours' ends, so what
// is kerned in those gaps is the text's to carry. Zero without a law, and on
// a side whose edge is the bar's ink or a guess (a fragment's letters).
async function hvKerning(box, span, set, law, left, right) {
  const none = { inside: () => 0, before: () => 0, after: () => 0 };
  if (!law) return none;
  const kerned = law.kern?.size ? law.kern : null;
  const plain = kerned || law.kerned ? await hvSpacePairs(set) : new Map();
  const own = window.ocrProducerFor?.(box.page, set.name) || pvPageLaw(span, set) || law;
  const spaces = kerned && plain.size && hvKernsSpaces(box.page, set, own, plain) ? plain : null;
  const sp = pair => { const k = spaces?.get(pair); return k ? OCRRender.lawAdv(k, set.sizePx, law) : 0; };
  const touch = pair => kerned?.get(pair) || 0;
  const ri = box.refineInfo, leftCh = left?.cp.c || '', rightCh = right?.cp.c || '';
  // a change of face is a change of run, and nothing kerns across it: the
  // space after a bold "Date:" is the label's, "Wed" starts plain after it
  const sameRun = c => !c?.cp.src || c.cp.src === set.name;
  const spaced = s => s && (s.kind === 'word' || s.kind === 'punct') && s.space > 0;
  const touching = s => s && s.kind === 'punct' && s.space === 0;
  return {
    inside: t => { let k = 0; for (let i = 0; i < t.length; i++) if (t[i] === ' ') k += (i ? sp(`${t[i - 1]} `) : 0) + (i + 1 < t.length ? sp(` ${t[i + 1]}`) : 0); return k; },
    before: t => !sameRun(left) ? 0 : spaced(ri?.left) ? sp(`${leftCh} `) + sp(` ${t[0]}`) : touching(ri?.left) ? touch(leftCh + t[0]) : 0,
    after: t => !sameRun(right) ? 0 : spaced(ri?.right) ? sp(`${t[t.length - 1]} `) + sp(` ${rightCh}`) : touching(ri?.right) ? touch(t[t.length - 1] + rightCh) : 0,
  };
}

// The gap a name leaves to its neighbour on one side, page px: the
// refiner's verdict there — how far from the neighbour's ink it put the
// bar's edge: a space; two after a sentence on a page that spaces its
// sentences so ("plane.  [Bledsoe] said" — one put the name a space too far
// left, and with no word after it the truth was contradicted); none where a
// mark binds to the name; a fragment's missing letters and a space. No
// verdict: the fallback (a space, or none beside a mark that touches); an
// edge at the bar's ink gives no pen at all (ocrTestHypothesis).
function hvGap(s, side, fallback, sx) {
  if (!s || s.kind === 'ink' || s.edge == null || s.inkEdge == null) return fallback;
  return (side === 'left' ? s.edge - s.inkEdge : s.inkEdge - s.edge) / sx;
}

async function ocrTestHypothesis(box, name) {
  if (typeof OCRHypothesis === 'undefined' || typeof OCRRender === 'undefined') return hvReason(box, 'engine not loaded');
  if (typeof RedactionRefiner === 'undefined') return hvReason(box, 'no refiner');
  if (!box || box.type !== 'redaction') return hvReason(box, 'not a redaction');
  if (!ocrToolState.sets) { await pvEnsureSets(); if (!ocrToolState.sets) return hvReason(box, 'glyph sets not loaded'); }

  const nb = RedactionRefiner.neighboursFor(box);
  if (nb.source !== 'ocr' || (!nb.left && !nb.right)) return hvReason(box, 'the row has no OCR segments');
  const anchor = nb.left || nb.right;
  const span = anchor.span;
  if (!span.ocr || span.ocr.baseline == null) return hvReason(box, 'the neighbour is not a reader line');
  const setInfo = pvSetsForBox(span);
  if (!setInfo) return hvReason(box, `set ${span.ocr.font} is not loaded`);

  const info = pvPageInfo(box.page);
  if (!info || !info.det) return hvReason(box, 'page raster not ready (or not 1:1 with the viewBox)');
  const sx = (state.pageWidth || info.page.w) / info.page.w;

  const leftChars = nb.left ? hvWordChars(nb.left) : [];
  const rightChars = nb.right ? hvWordChars(nb.right) : [];
  const set = hvNameSet(box, leftChars, rightChars, setInfo);

  const ri = box.refineInfo;
  const spaceLine = await hvRowSpace(box, span, set, sx, nb.spans);
  // a side the refiner put at the bar's ink has a neighbour that is not the
  // name's (a label a tab stop away: "From:" 50 px before its field) — no pen
  // from it; the name was drawn a space after the label and contradicted
  // (the refiner's anchor where it has one: the neighbour's solved end, ocrWordPens)
  const penLeft = leftChars.length && ri?.left?.kind !== 'ink' ? (ri?.left?.inkEdge ?? leftChars[leftChars.length - 1].x1) / sx : null;
  const penRight = rightChars.length && ri?.right?.kind !== 'ink' ? (ri?.right?.inkEdge ?? rightChars[0].x0) / sx : null;
  if (penLeft == null && penRight == null) return hvReason(box, 'no pen on either side');
  // the gap the name leaves to each neighbour (hvGap): the refiner's verdict,
  // else a space, or none where the neighbour is punctuation that touches
  // it ("Kellen," — the memo's lists)
  const closes = ch => /[,.;:!?'"’”)\]}]/.test(ch), opens = ch => /[('"‘“\[{]/.test(ch);
  const leftCh = leftChars.length ? leftChars[leftChars.length - 1].cp.c : '';
  const rightCh = rightChars.length ? rightChars[0].cp.c : '';
  const gapLeft = hvGap(ri?.left, 'left', leftCh && opens(leftCh) ? 0 : spaceLine / sx, sx);
  const gapRight = hvGap(ri?.right, 'right', rightCh && closes(rightCh) ? 0 : spaceLine / sx, sx);

  // the bar: the detected box object over it
  const bx0 = box.x / sx, bx1 = (box.x + box.w) / sx, by0 = box.y / sx, by1 = (box.y + box.h) / sx;
  const boxObj = info.det.objects.find(o => o.type === 'box' && o.x1 > bx0 && o.x0 < bx1 && o.y1 > by0 && o.y0 < by1) || null;
  if (!boxObj) return hvReason(box, 'no detected redaction box under the bar');

  // ink already accounted for: the neighbour spans, and the other reader
  // lines whose rows reach into this line's window
  const explained = [];
  const drawn = new Set();
  const draw = s => {
    if (!s || drawn.has(s.id) || !s.ocr || s.ocr.baseline == null) return;
    drawn.add(s.id);
    const si = pvSetsForBox(s);
    if (!si) return;
    const glyphs = hvSpanGlyphs(s, sx, si);
    if (!glyphs.length) return;
    const r = OCRRender.renderLine(si.primary, glyphs, s.ocr.baseline, { phy: s.ocr.phy || 0 });
    if (r.glyphs) explained.push(r);
  };
  for (const s of nb.spans) draw(s);
  const reach = set.maxAsc + set.maxDesc;
  for (const b of utbState.boxes)
    if (b.type === 'ocr' && b.page === box.page && b.ocr?.baseline != null &&
        Math.abs(b.ocr.baseline - span.ocr.baseline) < reach && b.ocr.baseline !== span.ocr.baseline) draw(b);

  const line = { baseline: span.ocr.baseline, phy: span.ocr.phy || 0, tol: span.ocr.tol || 0,
    spaceLine: spaceLine / sx, penLeft, penRight, gapLeft, gapRight, top: span.ocr.top, bot: span.ocr.bot,
    metrics: hvKernTable(box.page, span.ocr.spaceAdv || spaceLine / sx) };
  const text = typeof utbApplyCase === 'function' ? utbApplyCase(name, box.uppercase) : box.uppercase ? name.toUpperCase() : name;
  // the law lays the name's own pairs; what is kerned across the gaps moves
  // where it starts and ends
  const law = await hvLaw(box, span, set);
  if (law) line.metrics = law;
  const kerning = await hvKerning(box, span, set, law, leftChars[leftChars.length - 1], rightChars[0]);
  if (text) { line.gapLeft += kerning.before(text); line.gapRight += kerning.after(text); }
  const v = OCRHypothesis.testHypothesis(info.page, info.det, set, line, boxObj, text,
    { quant: span.ocr.quant ? pvQuant(info) : null, explained });
  hypothesisView.reasons.delete(box.id);
  // plain data for box.verdicts (the render and the mismatch map stay here)
  const { render, mism, window: win, ...plain } = v;
  hypothesisView.last = { box: box.id, name, verdict: plain, window: win, mism };
  return { ...plain, set: set.name, text, adj: `${leftCh}|${rightCh}`, gaps: [gapLeft, gapRight] };
}
window.ocrTestHypothesis = ocrTestHypothesis;
window.OCRHypothesisView = hypothesisView;

// ── The width seam: window.ocrMeasureWidths(box, strings) ──────────────
// → Promise<{ widths: (number|null)[], face } | null>, consumed by
// redaction_matching after its HarfBuzz measurement. The strings are laid
// out in the reader's glyph set for the bar's row — the face that drew the
// page, glyph by glyph — under the law the page's producer laid it with once
// that is learned (hvLaw): its advances as the PDF rounds them, its kerning.
// Laid plain, "Text Wording" on a kerned Times e-mail measured up to 1.75 px
// wide of itself (Te, Wo, Av, Yo). Until a law is known, and for a set the
// page certified nothing in, the plain advances stand. This is the producer's
// law, the face's own table; the kern table hvKernTable measures from the
// page's pens is for placing glyphs on the page and widened every name's miss
// on the memos. Words are spaced with the row space (hvRowSpace: the
// refiner's, the space the bar was derived with, so the two are the same
// measure). Plain, this agrees with HarfBuzz to the font unit once HarfBuzz
// stops forming ligatures (RICHARD BARNETT, LESLEY GROFF: 0.5 px short with
// them).
// Widths are returned in viewBox px like box.w. A string with a glyph the
// set lacks gets null; the whole call is null when the row has no reader
// line or no set is loaded.
async function ocrMeasureWidths(box, strings) {
  if (typeof OCRRender === 'undefined' || typeof RedactionRefiner === 'undefined') return null;
  if (!box || box.type !== 'redaction' || !Array.isArray(strings)) return null;
  if (!ocrToolState.sets) { await pvEnsureSets(); if (!ocrToolState.sets) return null; }
  const nb = RedactionRefiner.neighboursFor(box);
  if (nb.source !== 'ocr' || (!nb.left && !nb.right)) return null;
  const span = (nb.left || nb.right).span;
  if (!span.ocr) return null;
  const setInfo = pvSetsForBox(span);
  if (!setInfo) return null;
  const leftChars = nb.left ? hvWordChars(nb.left) : [];
  const rightChars = nb.right ? hvWordChars(nb.right) : [];
  const set = hvNameSet(box, leftChars, rightChars, setInfo);
  // viewBox px per page px: the OCR boxes were scaled by this when created
  const info = pvPageInfo(box.page);
  const sx = info ? (state.pageWidth || info.page.w) / info.page.w : 1;
  const space = await hvRowSpace(box, span, set, sx, nb.spans);
  const law = await hvLaw(box, span, set);
  const kerning = await hvKerning(box, span, set, law, leftChars[leftChars.length - 1], rightChars[0]);
  const widths = strings.map(s => {
    const text = typeof utbApplyCase === 'function' ? utbApplyCase(String(s), box.uppercase) : box.uppercase ? String(s).toUpperCase() : String(s);
    const lay = OCRRender.layoutLine(set, text, 0, { spaceAdv: space / sx, metrics: law });
    return lay.missing.length ? null : (lay.advanceW + (text ? kerning.inside(text) + kerning.before(text) + kerning.after(text) : 0)) * sx;
  });
  return { widths, face: set.name };
}
window.ocrMeasureWidths = ocrMeasureWidths;

// ── The anchor seam: window.ocrWordPens(span, x0, x1) ──────────────────
// → { x0, x1, slack, set } | null, viewBox px: where the word at x0…x1 of a
// reader line truly starts and ends, consumed by redaction_refiner for the two
// words a bar is measured between. The page shows every pen snapped to the ¼-px
// lattice, so an edge read from one glyph is off by up to ⅛ px — two of them
// by ¼. The word's other glyphs say more: the producer laid them from ONE
// start by its law, each snap leaves an interval of ¼ px for that start, and
// the start lies where they all overlap. Its middle is taken; slack is half
// its width, what stays open.
// A short neighbour — the "<" before an address — says little alone. Where
// the page's producer laid whole lines from one start (hvWholeLines), every
// word of the piece speaks for it, over the spaces between them.
// null where the page taught no law for the set, where the word mixes sets, or
// where no start lays every glyph (a word the law cannot write: LAWS §10) —
// its pens stand as read. Works from the read alone (box.ocr.entries): the
// refiner runs before any glyph set is loaded.
const HV_HALF_SNAP = 0.125;
// The words of a piece: [{ glyphs, set, gap: spaces before it }]
function hvPieceWords(span) {
  const first = span.ocr.font.split('+')[0], words = [];
  let prev = null;
  for (const e of span.ocr.entries || []) {
    if (e.ch === '□') { prev = null; words.push({ glyphs: [], set: null, gap: 0 }); continue; }
    const gap = prev ? e.i - prev.i - (prev.ch === 'ﬁ' || prev.ch === 'ﬂ' ? 2 : 1) : 0;
    if (!prev || gap > 0) words.push({ glyphs: [], set: e.src || first, gap });
    const w = words[words.length - 1];
    if ((e.src || first) !== w.set) w.set = null;                 // two sets in one word
    w.glyphs.push(e);
    prev = e;
  }
  return words;
}
// where the word may start by its own glyphs, and how far it advances
function hvWordRange(word, law) {
  let lo = -Infinity, hi = Infinity, at = 0;
  word.glyphs.forEach((e, k) => {
    if (k && law.kern) at += law.kern.get(word.glyphs[k - 1].ch + e.ch) || 0;
    lo = Math.max(lo, e.pen - HV_HALF_SNAP - at);
    hi = Math.min(hi, e.pen + HV_HALF_SNAP - at);
    at += law.adv?.get(e.ch) ?? OCRRender.lawAdv(e.adv, law.setSizePx, law);
  });
  return { lo, hi, adv: at };
}
// … and by every word of its piece in the same set, laid as one line: null
// where the line does not hold together (justified, a tab, a start of its own)
function hvLineRange(words, k, law, kernSpaces) {
  const pair = t => (kernSpaces && law.spacePairs?.get(t) ? OCRRender.lawAdv(law.spacePairs.get(t), law.setSizePx, law) : 0);
  const between = (a, b) => b.gap * law.space + pair(`${a.glyphs[a.glyphs.length - 1].ch} `) + pair(` ${b.glyphs[0].ch}`);
  const set = words[k].set, own = hvWordRange(words[k], law);
  let { lo, hi } = own, n = 1;
  for (const dir of [-1, 1]) {
    let off = 0, adv = own.adv;                                  // the last word's start and advance, from word k's start
    for (let j = k + dir; words[j] && words[j].set === set; j += dir) {
      const r = hvWordRange(words[j], law);
      off += dir < 0 ? -between(words[j], words[j + 1]) - r.adv : adv + between(words[j - 1], words[j]);
      adv = r.adv;
      lo = Math.max(lo, r.lo - off); hi = Math.min(hi, r.hi - off);
      n++;
    }
  }
  return hi < lo - 1e-6 ? null : { lo, hi, adv: own.adv, words: n };
}
// Did the page's producer lay whole lines from one start? Its pieces of three
// words and more say: laid so, each must hold together, and by chance few do
// (every space would have to fall within a quarter pixel). Cached per law.
const hvLineVotes = new WeakMap();
function hvWholeLines(pageNum, law) {
  if (hvLineVotes.has(law)) return hvLineVotes.get(law);
  hvLineVotes.set(law, null);                                     // asked again from inside: not known yet
  const kernSpaces = !!law.spacePairs?.size && hvKernsSpaces(pageNum, { name: law.set }, law, law.spacePairs);
  let held = 0, n = 0;
  for (const b of utbState.boxes) {
    if (b.type !== 'ocr' || b.page !== pageNum || !b.ocr?.font || !(b.ocr.trusted ?? b.ocr.clean)) continue;
    const words = hvPieceWords(b), k = words.findIndex(w => w.set === law.set);
    if (k < 0 || words.filter(w => w.set === law.set).length < 3) continue;
    n++;
    if (hvLineRange(words, k, law, kernSpaces)) held++;
  }
  const says = n >= 2 && held >= 0.8 * n ? { kernSpaces } : null;
  hvLineVotes.set(law, says);
  return says;
}
function ocrWordPens(span, x0, x1, { alone = false } = {}) {
  if (typeof OCRRender === 'undefined' || !span?.ocr?.font || !span.ocr.entries?.length || !span.baseCharPositions?.length) return null;
  const e0 = span.ocr.entries[0], sx = e0.pen ? (span.x + span.baseCharPositions[0].x) / e0.pen : 1;   // viewBox px per page px
  const words = hvPieceWords(span);
  const k = words.findIndex(w => w.glyphs.length && Math.abs(w.glyphs[0].pen * sx - x0) < 0.01);
  const law = words[k]?.set ? window.ocrProducerFor?.(span.page, words[k].set) : null;
  if (!law?.setSizePx) return null;
  const last = words[k].glyphs[words[k].glyphs.length - 1];
  if (last.pen * sx >= x1) return null;
  const own = hvWordRange(words[k], law);
  if (own.hi < own.lo - 1e-6) return null;
  const line = !alone && law.space > 0 ? hvWholeLines(span.page, law) : null;
  const r = (line && hvLineRange(words, k, law, line.kernSpaces)) || own;
  const start = (r.lo + r.hi) / 2;
  return { x0: start * sx, x1: (start + r.adv) * sx, slack: Math.max(0, r.hi - r.lo) / 2 * sx, set: words[k].set };
}
window.ocrWordPens = ocrWordPens;
