// Expose two checks for proposed text at a redaction.
//   ocrMeasureWidths(box, strings) measures candidates in the page font.
//   ocrTestHypothesis(box, name) returns a promise for a verdict or null.
//
// Use RedactionRefiner.neighboursFor(box) for surrounding positions,
// span.ocr for set, baseline, phase, tolerance, bounds and palette, and
// box.refineInfo for spaces and gaps. Draw each string on the quarter-pixel
// grid and composite the bar last. Compare pixels outside its solid body.
//
// A candidate can be contradicted, consistent or lack evidence. Preserve
// ties. A fragment cannot establish identity. See the refiner guide's
// pixel-evidence-plan.md and tol0's test/hypothesis.test.js. Change the
// shared implementation in tol0, and the page integration here.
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
      if (ch === ' ' || ch === '□' || !ch || cp.unproven) { glyphs.push({ ch: ' ', pen: b.x + cp.x, adv: cp.w || 0 }); continue; }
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
// the style, else the page's own for it (pvSetsForBox). A list bullet's set
// holds the bullet and nothing else: no name is drawn in it.
function hvNameSet(box, leftChars, rightChars, setInfo) {
  const setAt = c => (c?.cp.src && setInfo.byName.get(c.cp.src)) || setInfo.primary;
  const beside = [leftChars[leftChars.length - 1], rightChars[0]].filter(c => c && !c.cp.unproven).map(setAt);
  const first = beside[0] || setInfo.primary;
  const styled = set => { const st = pvStyleOf(set); if (!st) return !pvLacking(set, 'e').length; return !!st.bold === !!box.bold && !!st.italic === !!box.italic; };
  const hit = [first, ...beside].find(styled);
  if (hit) return hit;
  const own = pvSetsForBox({ page: box.page, x: box.x, y: box.y, w: box.w, h: box.h, text: '',
    fontFamily: (beside.map(pvStyleOf).find(Boolean) || pvStyleOf(setInfo.primary))?.family || box.fontFamily, sizePt: first.sizePx / GEO.docPxPerPt(), bold: !!box.bold, italic: !!box.italic });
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
  if (!family) return undefined;                            // a set of no named face
  const tables = new Map();
  const slope = async boxes => {
    let xy = 0, xx = 0;
    for (const b of boxes) {
      const entries = (b.ocr.entries || []).filter(e => e.ch !== '□');
      for (let k = 1; k < entries.length; k++) {
        const a = entries[k - 1], c = entries[k], name = c.src || b.ocr.font.split('+')[0];
        if (a.unproven || c.unproven || c.i !== a.i + 1 || (a.src || null) !== (c.src || null)) continue;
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
// other: the same with the kerning the other way, for a page that does not say
// which of the two it is; null where it does, or somebody chose.
async function hvLaw(box, span, set, { other = false } = {}) {
  const page = pvPageLaw(span, set);
  if (!page) return null;
  // (the set's own law where its page told kerned from not: hvKernEvidence)
  const own = hvKernEvidence(window.ocrProducerFor?.(box.page, set.name));
  const said = box.kerningAuto === false ? !!box.kerning : own ? own > 0 : await hvFamilyKerned(box.page, pvStyleOf(set)?.family);
  if (other && said !== undefined) return null;
  const kerning = (said ?? page.tableKnown ?? !!page.kerned) !== other;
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
//   inside(t)  the pairs with the spaces between its own words, spaces(t) for each of them
//   before(t)  between the left neighbour and the text: "28 " and " A" over a
//              space, "(T" where they touch
//   after(t)   the same on its right
// The refiner's edges are one plain space from the neighbours' ends, so what
// is kerned in those gaps is the text's to carry. Zero without a law, and on
// a side whose edge is the bar's ink or a guess (a fragment's letters).
async function hvKerning(box, span, set, law, left, right) {
  const none = { inside: () => 0, spaces: () => null, before: () => 0, after: () => 0 };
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
  const spacesOf = t => { const out = []; for (let i = 0; i < t.length; i++) if (t[i] === ' ') out.push((i ? sp(`${t[i - 1]} `) : 0) + (i + 1 < t.length ? sp(` ${t[i + 1]}`) : 0)); return out; };
  return {
    inside: t => spacesOf(t).reduce((a, k) => a + k, 0),
    spaces: spacesOf,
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

// Is a neighbour of the bar on a line read through a pen the page's colour
// step does not know (box.ocr.inks: gray, pale or thin coloured text)? The
// pixel test draws a name in black ink, and holds colour to the bands of the
// page's own pens. The reader's pen has bands for the letters it read only, not
// for the strip beside the bar: there the true name was contradicted on 26 of
// 34 lines (2026-12-29). So no verdict. The bar's width is measured from pens
// and advances, whatever the ink is, and stays.
// The two looks can name one pen a level apart (0,0,238 by the page, 0,0,237 by
// the reader, which tries only the bytes a PDF's web colour can have).
function hvOtherInk(nb, page) {
  const same = (pen, ink) => ink.every((v, c) => Math.abs(v - pen[c]) <= 2);
  const known = ink => (page.pens || []).some(p => same(p, ink));
  return [nb.left, nb.right].some(w => w?.span?.ocr?.inks?.some(c => !known(c.split(',').map(Number))));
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
  if (hvOtherInk(nb, info.page)) return hvReason(box, 'the line is in another ink');
  const sx = (state.pageWidth || info.page.w) / info.page.w;

  const leftChars = nb.left ? hvWordChars(nb.left) : [];
  const rightChars = nb.right ? hvWordChars(nb.right) : [];
  const set = hvNameSet(box, leftChars, rightChars, setInfo);

  const ri = box.refineInfo;
  // the words beside the bar are in two faces: drawn in the wrong one, the true text would be contradicted
  if (ri?.twoFaces) return hvReason(box, 'the words beside the bar are in two faces');
  const spaceLine = await hvRowSpace(box, span, set, sx, nb.spans);
  // a side the refiner put at the bar's ink has a neighbour that is not the
  // name's (a label a tab stop away: "From:" 50 px before its field) — no pen
  // from it; the name was drawn a space after the label and contradicted
  // (the refiner's anchor where it has one: the neighbour's solved end, ocrWordPens)
  // A tab found when laying the line also rules that pen out for the pixel test.
  // Nor from a word the refiner measured nothing from: it stands too far off.
  const refined = ri?.x === box.x && ri.w === box.w, detached = refined ? box.widthOpenSide : null;
  // (nor from a letter of which fewer than three pixels are open, `unproven`:
  // which letter it is, and so where it ends, is not known. The other side still
  // places the pixels, and says nothing about a width.)
  const doubt = { left: !!leftChars[leftChars.length - 1]?.cp.unproven, right: !!rightChars[0]?.cp.unproven && !rightChars[0].cp.stands };      // (where the right one starts can be known)
  const pen = side => !doubt[side] && ri?.[side]?.kind !== 'ink' && !(refined && !ri[side]) && detached !== side && detached !== 'both';
  const penLeft = leftChars.length && pen('left') ? (ri?.left?.inkEdge ?? leftChars[leftChars.length - 1].x1) / sx : null;
  const penRight = rightChars.length && pen('right') ? (ri?.right?.inkEdge ?? rightChars[0].x0) / sx : null;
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
  // (Not the letters the reader read in the gap itself: where the bar leaves them open they are the hidden
  // text's, and a wrong text has to answer for their ink. A mark there can be the open text's, a comma the bar
  // runs into.)
  const from = nb.left ? nb.left.x1 / sx : bx0, to = nb.right ? nb.right.x0 / sx : bx1;
  const own = (s, g) => s.ocr.baseline === span.ocr.baseline && /[\p{L}\p{N}]/u.test(g.ch) && g.pen > from - 0.6 && g.pen < to - 0.6;
  const explained = [];
  const drawn = new Set();
  const draw = s => {
    if (!s || drawn.has(s.id) || !s.ocr || s.ocr.baseline == null) return;
    drawn.add(s.id);
    const si = pvSetsForBox(s);
    if (!si) return;
    const glyphs = hvSpanGlyphs(s, sx, si).filter(g => !own(s, g));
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
    spaceLine: spaceLine / sx, penLeft, penRight, gapLeft, gapRight, widthUnproven: doubt.left || doubt.right, top: span.ocr.top, bot: span.ocr.bot,
    metrics: hvKernTable(box.page, span.ocr.spaceAdv || spaceLine / sx) };
  const text = typeof utbApplyCase === 'function' ? utbApplyCase(name, box.uppercase) : box.uppercase ? name.toUpperCase() : name;
  // the law lays the name's own pairs; what is kerned across the gaps moves
  // where it starts and ends
  const law = await hvLaw(box, span, set);
  if (law) line.metrics = law;
  const kerning = await hvKerning(box, span, set, law, leftChars[leftChars.length - 1], rightChars[0]);
  if (text) { line.gapLeft += kerning.before(text); line.gapRight += kerning.after(text); line.spaces = kerning.spaces(text); }
  // How well the start is known: what the neighbour's letters leave open (an edge from one letter is good to an
  // eighth of a pixel), and the error of the row's space where it was measured from its gaps. Two hundredths more
  // for the font's own rounding. On a page Word printed every letter is moved to the printer's grid besides, and no
  // even layout lays them all (hvLoosePens): there the text and each of its words may stand GRID further off. Where
  // the printer is known its grid lays them (hvPrinted). Then the text stands up to one of its units off (of 13,300
  // texts in lines laid like that 95 % at most 0.9 to 1.1), and no word more than two from the others.
  const page = hvPageRule(box.page), ruled = !!page.rule(hvMono(hvLine(span).glyphs)), printed = ruled ? null : await hvPrinted(text, set, spaceLine / sx);
  const grid = printed ? Math.max(printed.step, HV_GRID) : !ruled && page.loosePens().loose ? HV_GRID : 0;
  const known = side => { const s = ri?.[side]; return (s?.penSlack ?? s?.slack ?? 0.125) / sx + (s?.spaceErr ?? 0) / sx * Math.max(1, s?.spaces ?? 1) + 0.02 + grid; };
  const spaceErr = Math.max(ri?.left?.spaceErr ?? 0, ri?.right?.spaceErr ?? 0) / sx, inner = (text.match(/ /g) || []).length;
  line.tolLeft = known('left'); line.tolRight = known('right') + inner * spaceErr; line.spaceTol = spaceErr + 0.02 + grid;
  if (printed) Object.assign(line, { ways: printed.ways, spaces: null, drift: 2 * grid + inner * (spaceErr + 0.02) });
  // At an exact width on a page laid by a rule, the text stands where its neighbours put it and nowhere else.
  line.placed = ruled && !!ri?.exact && ri.x === box.x && ri.w === box.w && penLeft != null && penRight != null;
  const opts = { quant: span.ocr.quant ? pvQuant(info) : null, explained }, test = (l, t) => OCRHypothesis.testHypothesis(info.page, info.det, set, l, boxObj, t, opts);
  let v = test(line, text);
  // Any other gap beside the text holds for the whole of it: it has to begin and to end at its neighbours with the very
  // gaps it was laid with. And only one of the two is read another way. With both, two spaces before the text and none
  // behind it become one and one, as wide together, and a wrong name passes a space further left, where its letters
  // happen to meet what shows.
  const room = 0.3 + line.tolLeft + line.tolRight, near = (x, pen, gap) => pen == null || Math.abs(x + gap - pen) <= room;
  // (What is too wide or too narrow for those gaps is not drawn at all.)
  const misfit = (l, t) => penLeft != null && penRight != null && !l.ways &&
    Math.abs(penLeft + l.gapLeft + l.gapRight - penRight + OCRRender.layoutLine(set, t, 0, { spaceAdv: l.spaceLine, metrics: l.metrics, spaceWidths: l.spaces?.map(k => l.spaceLine + k) ?? null }).advanceW) > 2 * room;
  // The letters before the bar say how far the line is off there, and so where each hidden letter stands, also behind
  // a place in the line where the count of units starts again. The plugin that knows the printer lays the line.
  if (v.verdict === 'contradicted' && printed) for (const own of (await hvPrinterHole(box, nb, set, [text], false, true))?.get?.(text) ?? []) {
    const at = own.pens.map(x => x / sx), w = test({ ...line, ways: [at.map(x => x - at[0])], penLeft: at[0], gapLeft: 0, penRight: null, tolLeft: 0.05, spaceTol: 0.02, drift: 0.02, placed: true }, own.text);
    if (w.verdict !== 'contradicted' && near(at[at.length - 1], penRight, own.gapRight * spaceLine / sx)) { v = w; break; }
  }
  // That the letters are kerned is only assumed where no pair on the page shows it. The text can have been laid plain.
  const other = v.verdict === 'contradicted' && !ruled && !printed ? await hvLaw(box, span, set, { other: true }) : null;
  if (other) {
    const k = await hvKerning(box, span, set, other, leftChars[leftChars.length - 1], rightChars[0]);
    const l = { ...line, metrics: other, gapLeft: gapLeft + k.before(text), gapRight: gapRight + k.after(text), spaces: k.spaces(text) }, w = misfit(l, text) ? v : test(l, text);
    if (w.verdict !== 'contradicted' && near(w.pen0, penLeft, -l.gapLeft) && near(w.pen0 + w.advanceW, penRight, l.gapRight)) v = w;
  }
  // A mark that touches the bar can be set tight or spaced, and a second space be a comma (hvReadings): what one
  // reading contradicts another may bear out.
  if (v.verdict === 'contradicted' && refined) {
    // (the first of a side is the refiner's own: the gap the line already has)
    const at = side => (hvPenSide(ri[side]) ? hvReadings(ri[side], side) : [{}]).map((c, k) => (k ? { gap: c.gap * spaceLine / sx, more: c.pre || c.post || '' } : { gap: line[side === 'left' ? 'gapLeft' : 'gapRight'], more: '' }));
    const [L, R] = [at('left'), at('right')];
    for (const [l, r] of [...R.slice(1).map(r => [L[0], r]), ...L.slice(1).map(l => [l, R[0]])]) {
      const t = l.more + text + r.more, as = { ...line, gapLeft: l.gap, gapRight: r.gap, placed: false, ...(l.more || r.more ? { spaces: null, ways: null } : {}) };
      if (misfit(as, t)) continue;
      const w = test(as, t);
      if (w.verdict !== 'contradicted' && near(w.pen0, penLeft, -l.gap) && near(w.pen0 + w.advanceW, penRight, r.gap)) { v = w; break; }
    }
    // And a guess proves nothing wrong: a second space the black asked for, or the rest of a word it cuts.
    const firm = side => (side === 'left' ? penLeft : penRight) != null && !ri[side]?.unsure && ri[side]?.kind !== 'fragment';
    if (v.verdict === 'contradicted' && !firm('left') && !firm('right')) return hvReason(box, 'where the text stands is a guess');
  }
  hypothesisView.reasons.delete(box.id);
  // plain data for box.verdicts (the render and the mismatch map stay here)
  const { render, mism, window: win, ...plain } = v;
  hypothesisView.last = { box: box.id, name, verdict: plain, window: win, mism };
  return { ...plain, set: set.name, text, adj: `${leftCh}|${rightCh}`, gaps: [gapLeft, gapRight] };
}
window.ocrTestHypothesis = ocrTestHypothesis;
window.OCRHypothesisView = hypothesisView;

// A zero-tolerance read can still be marked untrusted solely for unread
// ink in the first word. Only a complete pixel re-read of that prefix and
// a strict Word layout may answer. No plain-width fallback.
function hvCheckPrefix(nb) {
  if (nb.source !== 'ocr-tolerant' || !nb.left || !nb.right || !nb.spans?.length) return false;
  const id = nb.left.span?.lineId, fails = nb.left.span?.ocr?.fails;
  return !!id && fails > 0 && nb.spans.every(b => b.lineId === id && b.ocr?.tol === 0 && b.ocr.quant === false &&
    b.ocr.phy === 0 && b.ocr.residual === 0 && b.ocr.fails === fails) &&
    nb.spans.reduce((n, b) => n + (b.text.match(/\u25a1/g)?.length ?? 0), 0) === fails;
}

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
// On a page laid in whole lines, a bar between two pens is not measured by a
// width at all (hvHole): each string is laid into the line, and what comes
// back is the bar's width and how far the string is from fitting. The result
// then also says the page's `rule`, and for each string its `offsets` (how
// much too wide it is for the hole) and `slacks` (what the two sides leave
// open with it): it fits where |offset| ≤ slack. Where the page leaves the
// number of spaces beside the text open, each string is laid every way
// (`readings`), and `reads` says by which it fits.
// A bar with letters on one side only has no second pen. Where a word processor
// laid the page and the bar's paragraph says where the line starts or ends, that
// is the second point (`far`: the side it stands in for, 'left' or 'right');
// else `open` says why there is none: 'page' (nobody known laid this page in
// paragraphs with an edge), 'ragged', 'last', 'short', 'tab', 'unproven', 'layout'
// (word_source/desk.mjs), 'black' (another bar, or letters showing past the ink).
// `openSide` names an edge the line disproves even if the refiner found a pen there.
// `pitch`: a face whose letters all advance alike — a width counts them.
async function ocrMeasureWidths(box, strings) {
  if (typeof OCRRender === 'undefined' || typeof RedactionRefiner === 'undefined') return null;
  if (!box || box.type !== 'redaction' || !Array.isArray(strings)) return null;
  if (!ocrToolState.sets) { await pvEnsureSets(); if (!ocrToolState.sets) return null; }
  const nb = RedactionRefiner.neighboursFor(box);
  // A bar alone on its line has no neighbour to take a face from. Where it
  // opens the page's column (the refiner's `column` edge), the nearest line
  // of that column lends its face: the strings are measured from the lines'
  // start, and the other edge is the black's — an upper bound, no more.
  const ri0 = box.refineInfo, lone = !nb.left && !nb.right && ri0?.left?.kind === 'column' && ri0.x === box.x && ri0.w === box.w;
  const prefix = hvCheckPrefix(nb);
  if (!lone && !prefix && (nb.source !== 'ocr' || (!nb.left && !nb.right))) return null;
  const span = lone ? hvNearLine(box) : (nb.left || nb.right).span;
  if (!span?.ocr) return null;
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
  // Words in two faces beside the bar (the refiner says so): the text may be in
  // either, so no line is laid, and each string is measured in both faces.
  const lastLeft = leftChars[leftChars.length - 1], firstRight = rightChars[0];
  const setAt = (w, c) => { const si = pvSetsForBox(w.span); return (c?.cp.src && si?.byName?.get(c.cp.src)) || si?.primary; };
  const other = ri0?.twoFaces && nb.left && nb.right ? [setAt(nb.left, lastLeft), setAt(nb.right, firstRight)].find(s => s && s !== set) || null : null;
  const otherLaw = other ? await hvLaw(box, nb.right.span, other) : null;
  const otherKerning = other ? await hvKerning(box, nb.right.span, other, otherLaw, lastLeft, firstRight) : null;
  const cased = strings.map(s => (typeof utbApplyCase === 'function' ? utbApplyCase(String(s), box.uppercase) : box.uppercase ? String(s).toUpperCase() : String(s)));
  const laid = lone || ri0?.twoFaces ? null : (!prefix && await hvHole(box, nb, set, law, sx)) || await hvPrinterHole(box, nb, set, cased, prefix);
  const hole = typeof laid === 'function' ? laid : null;
  if (prefix && !Number.isFinite(hole?.lineLimit)) return null;
  // (the start the page's lines share is a pen of its own: with a word on the
  // right the bar is measured, whether or not its line can be laid)
  const started = !lone && !!nb.right && ri0?.left?.kind === 'column' && ri0.x === box.x && ri0.w === box.w;
  const open = started ? null : laid?.why ?? (!hole && !lone && !(nb.left && nb.right) ? 'page' : null), pitch = hvPitch(set) * sx;
  const slack = hole ? (box.refineInfo.slack || 0) / sx : 0, offsets = hole ? [] : null, slacks = hole ? [] : null, reads = hole ? [] : null;
  const widths = cased.map(text => {
    if (hole) {
      // The bar's own width, and by how much the text misses the hole on the
      // scale of the bar's tolerance: what its two sides leave open with THIS
      // text between them (r.slack), set against what the anchors left open
      // (refineInfo.slack). So "within the bar's tolerance" is "one start
      // lays both sides", and of two texts that fit, the one with more room
      // to spare is the nearer: the likelier, were every start alike.
      const r = text ? hole(text) : null;
      offsets.push(r ? r.offset * sx : null); slacks.push(r ? r.slack * sx : null); reads.push(r?.reading ? hvReadingOut(r.reading) : null);
      if (!r) return null;
      // A Word grid already includes its rounding. Send the signed error
      // on its original scale so the panel can enforce the same limit.
      if (hole.lineLimit != null) return box.w + r.offset * sx;
      const miss = Math.abs(r.offset) - r.slack + slack;
      return box.w + (miss > 0 ? Math.sign(r.offset) * miss : 0) * sx;
    }
    const plain = (set, law, kerning) => {
      const lay = OCRRender.layoutLine(set, text, 0, { spaceAdv: space / sx, metrics: law });
      return lay.missing.length ? null : (lay.advanceW + (text ? kerning.inside(text) + kerning.before(text) + kerning.after(text) : 0)) * sx;
    };
    const w = plain(set, law, kerning), v = other ? plain(other, otherLaw, otherKerning) : null;
    return v == null || (w != null && Math.abs(w - box.w) <= Math.abs(v - box.w)) ? w : v;
  });
  // readings: what was tried beside each text (hvReadings), the refiner's own
  // first; reads: for each string the one it fits by, null where that is the
  // first. justified: the line's spaces are its own.
  // a page without a rule whose letters stand a little off the font's own advances: moved by a printer's grid, by the look of it
  // — or by the word of the plugin that knows whose page it is
  const off = !hole && typeof OCRProducerRule !== 'undefined' && !hvPageRule(box.page).rule(false) && (hvPrinterKnown() || hvPageRule(box.page).loosePens().loose);
  return { widths, face: other ? `${set.name} or ${other.name}` : set.name, ...(lone ? { lone: true } : {}), ...(open ? { open } : {}), ...(laid?.side && !(started && laid.side === 'left') ? { openSide: laid.side } : {}), ...(pitch ? { pitch } : {}), ...(off ? { loosePens: true } : {}),
    ...(hole ? { rule: hole.rule, ...(hole.far ? { far: hole.far } : {}), ...(hole.lineLimit != null ? { lineLimit: hole.lineLimit * sx, ...(hole.loose ? { loose: true } : {}) } : {}),
      offsets, slacks, justified: hole.justified, readings: hole.readings.map(hvReadingOut), reads } : {}) };
}
// the advance every letter of a typewriter face has, page px; 0 for any other face
const hvPitch = set => { if (!set.byPhy) return 0; const [i, w, n] = ['i', 'w', 'n'].map(c => OCRRender.advanceOf(set, c)); return i > 0 && i === w && i === n ? i : 0; };
const hvReadingOut = c => ({ spaces: [c.l.gap, c.r.gap], before: c.l.pre || '', after: c.r.post || '', why: [c.l.why, c.r.why].filter(Boolean) });
window.ocrMeasureWidths = ocrMeasureWidths;

// ── A bar as a hole in its line ──
// Where a page was laid in whole lines, the text under a bar is part of the
// run its neighbours are in, and a width alone does not say whether it fits:
// the pen runs ahead of the exact layout by the rounding since the last
// kerned pair, the text's own pairs and a link's edges bring it back, and the
// letters after the bar stand where that leaves them. So a text is tested by
// laying the line with it (OCRProducerRule.hole), between the stretch that
// ends with the left neighbour and the one that starts with the right one:
// it fits when one start puts every visible letter of both on its pen.
//
// How many spaces stand beside the text is asked of each text, where the page
// leaves it open (hvReadings): the readings are all laid, and the text fits
// where one of them does.
//
// On a justified line the spaces are the line's own, and their width is found
// with the start (`free`): the text's spaces count like the visible ones.
//
// → fit(text) → { offset, slack, reading } | null (a glyph the set lacks),
// with .rule, .justified and .readings; or null where this is not the case to
// make: a page without a rule, an edge that is not a pen (ink, a word the
// bar partly covers), a bar moved since it was refined, neighbours of two
// lines or of one unbroken stretch, a side the rule cannot lay.
const HV_MEDIAL = /^[-–—/\\&~]$/u;
// What may stand between a side's neighbour and the hidden text, the
// refiner's own reading first: { gap: spaces, pre / post: text of the page
// that the bar hides with it, why }.
//   a word whose other part the bar hides (fragment): that part and a space —
//       or nothing of it, the neighbour being a word the list does not know;
//   a dash, a stroke, an ampersand that touches the bar: set tight, or spaced;
//   a full stop on a page that puts two spaces after a sentence: two, or one;
//   a second space the black asked for after the text: that, or a comma the
//       black swallowed — a comma is as wide as a space.
function hvReadings(s, side) {
  if (s.kind === 'column') return [{ gap: 0 }];
  const n = s.spaces ?? (s.kind === 'punct' && s.space === 0 ? 0 : 1);
  if (s.kind === 'fragment' && s.hidden) return [side === 'left' ? { gap: 0, pre: `${s.hidden} `, why: 'word-part' } : { gap: 0, post: ` ${s.hidden}`, why: 'word-part' }, { gap: 1, why: 'whole-word' }];
  if (s.kind === 'punct' && s.reason === 'abuts' && HV_MEDIAL.test(s.token || '')) return [{ gap: 0 }, { gap: 1, why: 'spaced-mark' }];
  if (s.kind === 'punct' && s.reason === 'spaced' && side === 'left' && n === 2) return [{ gap: 2 }, { gap: 1, why: 'one-space' }];
  if (s.unsure && side === 'right' && n >= 2) return [{ gap: n }, { gap: n - 1, post: ',', why: 'comma' }];
  return [{ gap: n }];
}
// a side whose neighbour's pens say where the text may stand: not the ink's edge, not a word the bar partly covers
const hvPenSide = s => !!s && !s.partial && (s.kind === 'word' || s.kind === 'punct' || (s.kind === 'fragment' && !!s.hidden));
async function hvHole(box, nb, set, law, sx) {
  const PR = typeof OCRProducerRule === 'undefined' ? null : OCRProducerRule, ri = box.refineInfo;
  if (!PR || !law || !nb.right || !ri || ri.source !== 'ocr' || ri.x !== box.x || ri.w !== box.w || !Number.isFinite(ri.slack)) return null;
  const pen = hvPenSide, spaced = s => s.kind === 'word' || (s.kind === 'punct' && s.space > 0);
  // a bar that opens its line: its left side is the start the page's lines share (ocrStartColumn)
  const column = ri.left?.kind === 'column' ? { lo: (ri.left.edge - ri.left.slack) / sx, hi: (ri.left.edge + ri.left.slack) / sx } : null;
  if (!(column || (nb.left && pen(ri.left))) || !pen(ri.right)) return null;
  const a = column ? null : nb.left.span, b = nb.right.span;
  if (b.lineId == null || b.ocr.at == null || (a && (a.lineId !== b.lineId || a.ocr.at == null))) return null;
  const line = hvLine(b), unit = w => { const e0 = w.span.ocr.entries[0]; return e0.pen ? (w.span.x + w.span.baseCharPositions[0].x) / e0.pen : 1; };
  const wl = a ? hvWordGlyphs(line, a, nb.left.x0, nb.left.x1, unit(nb.left)) : null, wr = hvWordGlyphs(line, b, nb.right.x0, nb.right.x1, unit(nb.right));
  if ((a && !wl?.[2]) || !wr) return null;
  const sl = wl ? line.stretch(wl[0]) : null, sr = line.stretch(wr[0]);
  if (sl && sl[0] === sr[0]) return null;
  const left = sl ? line.glyphs.slice(sl[0], wl[1] + 1) : [], right = line.glyphs.slice(wr[0], sr[1]);
  const page = hvPageRule(box.page), rule = page.rule(hvMono([...left, ...right]));
  if (!rule || [...left, ...right].some(g => !page.faceOf(g))) return null;
  // the bar's own face: its set's tables, kerned as the bar says (the page's
  // way until someone chose, hvLaw)
  const own = window.ocrProducerFor?.(box.page, set.name), st = pvStyleOf(set);
  let tables = own;
  if (!tables?.kernExact) {
    const m = st ? await window.FontCatalog?.metrics?.(st.family, st.bold, st.italic, set.sizePx)?.catch?.(() => null) : null;
    tables = { kernExact: m?.kern ? new Map(Object.entries(m.kern)) : null, spaceExact: m?.space ?? null, spacePairs: await hvSpacePairs(set) };
  }
  if (!(tables.spaceExact > 0)) return null;
  const kerned = box.kerningAuto === false ? !!box.kerning : own ? hvLawKerned(box.page, own) : !!law.kerned;
  const face = hvRuleFace({ quant: law.quant, scale: law.scale, setSizePx: set.sizePx, ...tables }, set, kerned);
  const faceOf = g => (g.own ? face : page.faceOf(g));
  // Each side must be a line the rule lays: the left as it stands, the right
  // with the text that fits it best — asked of every text, so only the left
  // here. With the face's space; or, where the row's spaces are not the
  // face's (the refiner measured them) or the left side asks for it, with a
  // space of the line's own — a justified line. Then the two sides must show
  // three spaces between them, and each side that has a space must be laid
  // by some space: fewer agree with anything.
  const natural = PR.snap(face.space, PR.gridOf(face, rule));
  const stretched = [ri.left, ri.right].some(s => s && s.kind !== 'column' && spaced(s) && Math.abs(s.space - natural * sx) > 0.02);
  // (a bar that opens its line has only the right side to ask. Behind a bar a
  // pen that rounds is ahead by an amount nobody knows, so there only a rule
  // that rounds nothing can say no: with the face's own space every text was
  // up to 37 px off in a justified line whose bar stood at a comma.)
  const laid = left.length ? PR.back(left, line.text, page.faceOf, rule, { natural: true })?.ok
    : !(rule === 'exact' || rule === 'kerned') || right.length < 2 || PR.back(right, line.text, page.faceOf, rule, { natural: true })?.ok;
  let free = null;
  if (stretched || !laid) {
    const range = { min: natural * PR.FREE_RANGE[0], max: natural * PR.FREE_RANGE[1] };
    const own1 = side => {
      if (side.length < 2) return 0;
      const N = PR.spacesBefore(side), z = PR.tracks(side.map(g => ({ ...g, gapW: 0 })), line.text, page.faceOf, rule);
      return !z || !PR.spaceFit(side.map(g => g.pen), z.P, N, range).ok ? -1 : N[N.length - 1];
    };
    const nl = own1(left), nr = own1(right);
    if (nl < 0 || nr < 0 || nl + nr < PR.FREE_WORDS - 1) return null;
    free = range;
  }
  const fit = PR.hole(left, right, { start: column });
  const readings = (column ? [{ gap: 0 }] : hvReadings(ri.left, 'left')).flatMap(l => hvReadings(ri.right, 'right').map(r => ({ l, r })));
  const test = text => {
    let best = null;
    for (const c of readings) {
      const r = fit({ text: (c.l.pre || '') + text + (c.r.post || ''), run: set.name, gapL: c.l.gap, gapR: c.r.gap, glyph: { own: true }, ...(free ? { free } : {}) }, faceOf, rule);
      if (!r) continue;
      const miss = Math.abs(r.offset) - r.slack;
      if (!best || miss < best.miss - 1e-9) best = { offset: r.offset, slack: r.slack, miss, space: r.space || null, reading: c === readings[0] ? null : c };
      if (best.miss <= 0) break;                                   // the first reading that fits is the one
    }
    return best;
  };
  test.rule = rule; test.justified = !!free; test.readings = readings;
  return test;
}
// Did a printer's grid move this document's letters? (A layout without a grid
// has them where the font does.)
const hvPrinterKnown = () => { const w = window.WordSource?.state?.found?.writer; return !!w && w !== 'exact'; };
// ── … on a page a word processor laid ──
// Where no browser's rule brings the page's lines back, a word processor's may:
// Word on a printer's grid, through whatever wrote the PDF. The plugin that
// knows those (window.WordSource, where it is installed) lays the bar's line
// again with each text, letters, blanks and all, and says by how much the
// letter furthest off is off. The same answer as hvHole's, asked for all the
// texts at once; null where the writer is not known or its rule does not hold
// for this line, and then a width has to do. (On such a page the refiner has no
// slack to give for its edges, and none is needed: the letters beside the bar
// are held to their pens themselves.)
//
// Letters on one side only: the paragraph may stand in for the others. A bar
// that opens its line starts where the paragraph's lines start; one that closes
// a filled line ends at the paragraph's edge, and how far the visible blanks
// are stretched says how wide the hidden text is. That takes a paragraph of
// several justified lines (asked of 436 such lines with their last words hidden,
// 376 can be laid: the hidden words fit 99.7 % of them, 1.06 % of names do).
// Where the paragraph does not say, { why }.
async function hvPrinterHole(box, nb, set, texts, prefix = false, places = false) {
  const ri = box.refineInfo, st = pvStyleOf(set), bare = !nb.left ? 'left' : !nb.right ? 'right' : null;
  if (typeof window.WordSource?.fitBar !== 'function' || !st || !(nb.left || nb.right) || !ri || ri.source !== (prefix ? 'ocr-tolerant' : 'ocr') || ri.x !== box.x || ri.w !== box.w) return null;
  if ((nb.left && !hvPenSide(ri.left)) || (nb.right && !hvPenSide(ri.right))) return null;
  // (a sibling bar beyond, or letters of the hidden text past the ink: the line does not end with this bar)
  if (bare && (ri.blocked?.[bare] || (ri.remnants || []).some(r => r.side === bare))) return { why: 'black' };
  const at = side => (side === bare ? [{ gap: 0 }] : hvReadings(ri[side], side));
  const readings = at('left').flatMap(l => at('right').map(r => ({ l, r }))), all = [...new Set(texts.filter(Boolean))];
  const stands = (t, { l, r }) => ' '.repeat(l.gap) + (l.pre || '') + t + (r.post || '') + ' '.repeat(r.gap);
  // Only requested for an incomplete open prefix. Use the pixel view's
  // original page and font cache, never an edited text box as a raster.
  const raster = async family => {
    const info = pvPageInfo(box.page), url = pvFaceUrl(family, false, false);
    if (!info?.mask || !url || typeof FTRaster === 'undefined') return null;
    pvFace(url);
    const face = await pvFaces.get(url);
    return face && { page: info.page, mask: info.mask, face, FT: FTRaster, E: BlindOCR };
  };
  const got = await window.WordSource.fitBar(box, all.flatMap(t => readings.map(c => stands(t, c))),
    { left: nb.left?.span ?? null, right: nb.right?.span ?? null, ...(nb.remnants?.length ? { shows: nb.reach } : {}), ...(prefix ? { raster } : {}), places, run: { family: st.family, bold: !!st.bold, italic: !!st.italic, sizePt: set.sizePx / GEO.docPxPerPt() } }).catch(() => null);
  if (!got) return null;
  // (places: not whether they fit, but where each text's letters stand on the printer's grid, every way the line allows)
  if (places) return new Map(all.map((t, i) => [t, readings.flatMap((c, k) => (c.l !== readings[0].l && c.r !== readings[0].r ? [] : got[i * readings.length + k].map(pens => ({ text: stands(t, c).trim(), pens, gapRight: c.r.gap }))))]));
  if (!got.offs) return { why: got.why, side: got.side ?? (got.why === 'short' ? bare : null) };
  const best = new Map(all.map((t, i) => {
    let own = null;
    readings.forEach((c, k) => {
      const offset = got.offs[i * readings.length + k];
      if (offset != null && !(own?.miss <= 0) && (!own || Math.abs(offset) - got.slack < own.miss)) own = { offset, slack: got.slack, miss: Math.abs(offset) - got.slack, reading: k ? c : null };
    });
    return [t, own];
  }));
  const test = text => best.get(text) || null;
  test.rule = got.writer; test.justified = got.filled === true; test.readings = readings; test.far = bare;
  if (got.strict) { test.lineLimit = got.slack; test.loose = !!got.loose; }
  return test;
}

// ── The producer's rule on a page (engine/producer-rule.js) ──────────────────
// A set's face as the rule wants it: the advances and pairs exact, at the size
// the producer laid at, and the step of its pen. Read glyphs carry their own
// advance; a typed one takes its set's.
function hvRuleFace(law, set, kerned) {
  const scale = law.scale || 1, on = !!kerned;
  const pairs = on ? law.kernExact : null, spaced = on ? law.spacePairs : null, typed = new Map();
  const ofSet = ch => { if (!typed.has(ch)) typed.set(ch, set ? OCRRender.advanceOf(set, ch) : null); return typed.get(ch); };
  return { law, grid: law.quant ? law.setSizePx / law.quant * scale : 0, space: (law.spaceExact ?? law.space ?? 0) * scale,
    adv: g => { const a = g.adv ?? ofSet(g.ch); return a == null ? null : a * scale; },
    kern: pair => (((pair[0] === ' ' || pair[1] === ' ' ? spaced : pairs)?.get(pair)) || 0) * scale };
}
// What a law's page says about kerning: 1 kerned, −1 not, 0 nothing. The law
// is the reading that writes most pens back, and a tie goes to "not kerned"
// (render.js producerMetrics) — so `kerned: false` is said both by a page
// whose pairs stand plain and by one whose only pairs are too small to tell,
// or under a bar. The readings it compared tell the two apart.
function hvKernEvidence(law) {
  if (!law?.tableKnown || !(law.kernable > 0)) return 0;
  if (!law.alternatives?.length) return law.kerned ? 1 : -1;
  const best = kerned => Math.max(-1, ...law.alternatives.filter(a => !!a.kerned === kerned).map(a => a.hit));
  return Math.sign(best(true) - best(false));
}
// Did the producer kern a set? Its law says, where the page showed it; else
// the family's other laws do — on the page, then in the document (a regular
// value after a bold "To:" whose "To" is kerned: with "New To" under the bar
// and no other pair in sight, the name was laid 1.4 px wide)
function hvLawKerned(pageNum, law) {
  const own = hvKernEvidence(law);
  if (own) return own > 0;
  const kin = pages => pages.flatMap(p => window.ocrProducerList?.(p) || []).filter(m => m !== law && m.family === law.family)
    .reduce((t, m) => t + hvKernEvidence(m) * m.kernable, 0);
  const says = kin([pageNum]) || kin([...new Set(utbState.boxes.filter(b => b.type === 'ocr' && b.page !== pageNum).map(b => b.page))]);
  // Nothing in sight says: then it kerned, if the face has pairs at all. The
  // producers of these pages nearly all do (of 1,341 pages, 7 are best laid
  // plain), and a page with no pair to show is the one whose pairs are under
  // its bars ("Subject: New To Do" with "New To" hidden).
  return says ? says > 0 : !!law.tableKnown;
}
// glyph → its face on a page, null where the page taught no law for its set
function hvFaces(pageNum) {
  const faces = new Map();
  return g => {
    if (!faces.has(g.run)) {
      const law = window.ocrProducerFor?.(pageNum, g.run);
      faces.set(g.run, law?.setSizePx ? hvRuleFace(law, null, hvLawKerned(pageNum, law)) : null);
    }
    return faces.get(g.run);
  };
}
// Where a text's letters stand on the grid of the printer this document was
// sent to, page px: { ways: [[each letter …, the end], …], step }, or null (any
// other document, or window.WordSource not installed).
async function hvPrinted(text, set, space) {
  const st = pvStyleOf(set);
  if (!text || !st || typeof window.WordSource?.textPlaces !== 'function') return null;
  return window.WordSource.textPlaces(text, { family: st.family, bold: !!st.bold, italic: !!st.italic, sizePt: set.sizePx / GEO.docPxPerPt() }, space).catch(() => null);
}
// A read line put together again from its boxes (line-boxes.js cuts a line at
// a bar and at a change of face, ink or underline): its glyphs in page px at
// their offsets in the line, and the stretches that were laid in one go
// (OCRProducerRule.stretches). A box that is not certified ends a stretch, as
// a bar does, and so does a letter at a bar that is not proven. → { glyphs: [{ ch, i, pen, adv, run, span }], text,
// stretch(k) → [from, to) of the stretch glyph k is in }
function hvLine(span, boxes) {
  const whole = span.lineId != null && span.ocr.at != null;
  const parts = whole ? (boxes || utbState.boxes).filter(b => b.type === 'ocr' && b.page === span.page && b.lineId === span.lineId && b.ocr?.entries?.length && b.ocr.at != null)
    .sort((a, b) => a.ocr.at - b.ocr.at) : [span];
  const entries = [];
  for (const b of parts) {
    const first = b.ocr.font.split('+')[0], at = whole ? b.ocr.at : 0, sure = b.ocr.trusted ?? b.ocr.clean;
    if (b.ocr.afterBar || !sure) entries.push({ ch: '□' });
    if (sure) for (const e of b.ocr.entries) entries.push(e.ch === '□' ? e : e.unproven ? { ch: '□' } : { ch: e.ch, i: at + e.i, pen: e.pen, adv: e.adv, run: e.src || first, span: b });
    if (!sure) entries.push({ ch: '□' });
  }
  const glyphs = [], bounds = [];
  for (const st of OCRProducerRule.stretches({ entries })) { bounds.push([glyphs.length, glyphs.length + st.length]); glyphs.push(...st); }
  let text = '';
  for (const g of glyphs) { text = text.padEnd(g.i, ' ') + (g.ch === 'ﬁ' ? 'fi' : g.ch === 'ﬂ' ? 'fl' : g.ch); }
  return { glyphs, text, stretch: k => bounds.find(([a, b]) => k >= a && k < b) };
}
// a face every glyph of which advances alike: a typewriter's
const hvMono = glyphs => glyphs.length > 1 && glyphs.every(g => g.adv === glyphs[0].adv);
// The rule a page was laid by: every stretch of its certified lines is laid
// again under each rule, and the page takes the one that brings the most
// back (OCRProducerRule.choose) — if its lines hold together at all: of the
// stretches of three words and more, four in five must come back, and by
// chance few do (every space would have to fall within a quarter pixel). A
// justified line comes back with a space of its own (OCRProducerRule.back).
// A page whose words have starts of their own (LAWS §10) has no rule, and its
// words are placed alone. Kept per page until its laws or its boxes change.
// → { rule(mono) → name | null, faceOf }
const hvPageRules = new Map();
function hvPageRule(pageNum) {
  const PR = OCRProducerRule, laws = window.ocrProducerList?.(pageNum) || [];
  const read = utbState.boxes.filter(b => b.type === 'ocr' && b.page === pageNum && b.ocr?.font && b.ocr.entries?.length);
  const kept = hvPageRules.get(pageNum);
  if (kept && kept.doc === state.docHash && kept.boxes === read.length && kept.laws.length === laws.length && kept.laws.every((m, k) => m === laws[k])) return kept.says;
  const faceOf = hvFaces(pageNum), counts = {}, own = {}, long = {};
  let n = 0;
  const seen = new Set();
  for (const b of read) {
    const id = b.lineId != null && b.ocr.at != null ? b.lineId : b;
    if (seen.has(id)) continue;
    seen.add(id);
    const line = hvLine(b, read);
    for (let k = 0; k < line.glyphs.length;) {
      const [from, to] = line.stretch(k), st = line.glyphs.slice(from, to);
      k = to;
      if (st.length < 2 || st.some(g => !faceOf(g))) continue;
      const many = PR.wordCount(st) >= 3;
      n += many;
      // with the face's space, or — a justified line — with a space of its own (those only part a tie: choose)
      for (const r of PR.RULES) {
        const b = PR.back(st, line.text, faceOf, r);
        if (!b?.ok) continue;
        if (b.space) own[r] = (own[r] || 0) + 1; else counts[r] = (counts[r] || 0) + 1;
        if (many) long[r] = (long[r] || 0) + 1;
      }
    }
  }
  const pick = mono => { const r = PR.choose(counts, mono, own); return n >= 2 && (long[r] || 0) >= 0.8 * n ? r : null; };
  const says = { rule: pick, faceOf, counts, justified: own, stretches: n, read };
  // (asked only of a page without a rule, and worked out once)
  let loose;
  says.loosePens = () => (loose ??= hvLoosePens(read, faceOf));
  hvPageRules.set(pageNum, { doc: state.docHash, boxes: read.length, laws, says });
  return says;
}
// A page no rule lays may still have its letters near the font's own advances:
// within a quarter of a pixel, but not within the eighth a pen is good for. So
// it is where a printer's grid moved every letter by a bit: Word printed to a
// PDF, through Distiller or a driver (hvPrinterHole; the affidavit EFTA00018586
// is one, 81 to 91 % of a page's long words within ⅛ px of their own layout,
// all within ¼, where a page laid once by a browser gives 99.6 %). Where that
// line cannot be laid either, a width is added up, and this says why it says less.
// Asked only of a page that has no rule.
// → { words, by, tight, wide, loose }: long words (six letters, one set); how
// many come back within ⅛ px and within ¼ px under the way of advancing that
// brings most of them back to the lattice (a word alone: rounded or not,
// kerned or not — a kerned page is not "loose" for being kerned); the verdict.
const HV_GRID = 0.15;      // px: how far a printer's grid moves a letter: all stand within a quarter of their layout (wide), and an eighth of that is the pen's own rounding
const HV_LOOSE = { letters: 6, words: 20, tight: 0.95, wide: 0.95, rules: ['words', 'plain', 'kerned', 'exact'] };
function hvLoosePens(read, faceOf) {
  const PR = OCRProducerRule, seen = new Set(), tally = Object.fromEntries(HV_LOOSE.rules.map(r => [r, { tight: 0, wide: 0 }]));
  const within = (w, P, tol) => { let lo = -Infinity, hi = Infinity; for (let k = 0; k < w.length; k++) { lo = Math.max(lo, w[k].pen - tol - P[k]); hi = Math.min(hi, w[k].pen + tol - P[k]); } return hi - lo > -1e-7; };
  let words = 0;
  for (const b of read) {
    const id = b.lineId != null && b.ocr.at != null ? b.lineId : b;
    if (seen.has(id)) continue;
    seen.add(id);
    const glyphs = hvLine(b, read).glyphs;
    for (let k = 0; k < glyphs.length;) {
      let e = k + 1;
      while (e < glyphs.length && glyphs[e].span === glyphs[e - 1].span && glyphs[e].run === glyphs[k].run && glyphs[e].i === glyphs[e - 1].i + PR.txLen(glyphs[e - 1].ch) && glyphs[e].pen > glyphs[e - 1].pen) e++;
      const w = glyphs.slice(k, e);
      k = e;
      if (w.length < HV_LOOSE.letters || !faceOf(w[0])) continue;
      const laid = HV_LOOSE.rules.map(r => PR.tracks(w, '', faceOf, r));
      if (laid.some(t => !t)) continue;
      words++;
      HV_LOOSE.rules.forEach((r, i) => { tally[r].tight += within(w, laid[i].P, PR.HALF); tally[r].wide += within(w, laid[i].P, 2 * PR.HALF); });
    }
  }
  const by = HV_LOOSE.rules.reduce((best, r) => (tally[r].tight > tally[best].tight || (tally[r].tight === tally[best].tight && tally[r].wide > tally[best].wide) ? r : best), HV_LOOSE.rules[0]);
  const { tight, wide } = tally[by];
  return { words, by, tight, wide, loose: words >= HV_LOOSE.words && tight < HV_LOOSE.tight * words && wide >= HV_LOOSE.wide * words };
}
// ── Where the page's lines start ──
// Lines set from one margin start at ONE place: a float the page shows
// snapped, line by line. Each line's first stretch says where it may start,
// to what its pens leave open, and where many lines agree the place is known
// far better than any one of them knows it: on 23,413 lines of pages tol0
// reads perfectly, the other lines name a start for three in four, the line's
// own start lies there for 98.4 % of those, and within a hundredth of a pixel
// of it for 99.9 % (2026-12-19; the place is 0.004 px wide in the median).
// → [{ y, ok, lo, hi, sx }], one per line of the page: y its middle (viewBox
// px), and where its first stretch opens the line (nothing hidden before it)
// and is laid by the page's rule (ok), the start that leaves it, page px.
// Kept with the rule.
function hvStarts(pageNum) {
  const PR = OCRProducerRule, page = hvPageRule(pageNum);
  if (page.starts) return page.starts;
  const bars = utbState.boxes.filter(b => b.type === 'redaction' && b.page === pageNum), out = [], seen = new Set();
  for (const b of page.read) {
    const id = b.lineId != null && b.ocr.at != null ? b.lineId : b;
    if (seen.has(id)) continue;
    seen.add(id);
    const line = hvLine(b, page.read);
    if (!line.glyphs.length) continue;
    const [from, to] = line.stretch(0), st = line.glyphs.slice(from, to), first = st[0].span;
    const sx = first.ocr.entries[0].pen ? (first.x + first.baseCharPositions[0].x) / first.ocr.entries[0].pen : 1;
    const at = { y: first.y + first.h / 2, ok: false, sx, span: first };
    out.push(at);
    // something stands before its first letter: hidden text, or a bar on its row
    if (st[0].i !== 0 || st.length < 2 || st.some(g => !page.faceOf(g))) continue;
    if (bars.some(r => r.x < st[0].pen * sx && Math.min(r.y + r.h, first.y + first.h) - Math.max(r.y, first.y) > 0.5 * Math.min(r.h, first.h))) { at.hidden = true; continue; }
    const rule = page.rule(hvMono(st));
    // A page no rule lays (Word's grid moved its letters by up to a quarter of
    // a pixel) still starts its lines at one place, and the first letter stands
    // there: to what a snapped pen leaves open, half a step either way.
    if (!rule) { if (page.loosePens().loose) Object.assign(at, { ok: true, lo: st[0].pen - PR.HALF, hi: st[0].pen + PR.HALF }); continue; }
    const t = PR.tracks(st, line.text, page.faceOf, rule), iv = t && PR.interval(st.map(g => g.pen), t.P);
    if (iv?.ok) Object.assign(at, { ok: true, lo: iv.lo, hi: iv.hi });
  }
  page.starts = out.sort((p, q) => p.y - q.y);
  return page.starts;
}
// window.ocrStartColumn(box, reach) → { x, slack, lines } | null, viewBox px:
// where the text under a bar that opens its line starts — the start the
// page's lines share, if one lies where the bar's black allows: from a little
// before the black (a letter's first column may show) to `reach` inside it
// (the redactor's padding). Three lines must hold it, no other place in reach
// may be held by half as many, and the line above the bar's or the one below
// must be one of them: a line with a start of its own — a label set flush
// right, beside quotes indented 5 px apart — is next to no line of the place
// it would be given. Asked of 23,727 lines with their black 0.25–2.5 px before
// them and a reach of 4 px, a start is named for 74.5 %, and it is the line's
// own, to 0.03 px, for 99.98 % of those; without the neighbour 99.5 %, and
// with a reach of 6.4 px 98.2 % (2026-12-19).
const HV_START_BEFORE = 0.75, HV_START_LINES = 3;
function ocrStartColumn(box, reach) {
  if (typeof OCRProducerRule === 'undefined' || !box?.ink || !(reach > 0)) return null;
  const all = hvStarts(box.page), starts = all.filter(s => s.ok);
  if (!starts.length) return null;
  const sx = starts[0].sx, lo = (box.ink.x0 - HV_START_BEFORE) / sx, hi = (box.ink.x0 + reach) / sx;
  // the place most lines share: where most of their intervals overlap
  const most = list => {
    const ev = list.flatMap(s => [[s.lo, 1], [s.hi, -1]]).sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let n = 0, best = { n: 0, lo: 0, hi: 0 };
    ev.forEach(([x, d], k) => { if (d > 0 && ++n > best.n) best = { n, lo: x, hi: ev[k + 1][0] }; else if (d < 0) n--; });
    return best;
  };
  const near = starts.filter(s => s.hi > lo && s.lo < hi), col = most(near);
  if (col.n < HV_START_LINES) return null;
  const holds = s => !!s && s.ok && s.lo <= col.hi + 1e-9 && s.hi >= col.lo - 1e-9;
  if (most(near.filter(s => !holds(s))).n * 2 > col.n) return null;
  // the lines next to the bar's own (which is on the bar's row); one that opens
  // with a bar shows no start and says nothing, the next one is asked
  const mid = box.y + box.h / 2, seen = all.filter(s => !s.hidden), above = seen.filter(s => s.y < mid - box.h / 2).pop(), below = seen.find(s => s.y > mid + box.h / 2);
  if (!holds(above) && !holds(below)) return null;
  return { x: (col.lo + col.hi) / 2 * sx, slack: (col.hi - col.lo) / 2 * sx, lines: col.n };
}
window.ocrStartColumn = ocrStartColumn;
// the read line nearest a bar that has no text on its own line: its face is
// the best guess at the bar's (a line that opens the page's column, laid by
// the page's rule)
function hvNearLine(box) {
  if (typeof OCRProducerRule === 'undefined') return null;
  const mid = box.y + box.h / 2;
  return hvStarts(box.page).filter(s => s.ok && s.span?.ocr?.font).sort((a, b) => Math.abs(a.y - mid) - Math.abs(b.y - mid))[0]?.span || null;
}

// the glyphs of the word a refiner found at x0…x1 of a span (viewBox px):
// [from, to, whole] in its line's glyphs, or null. Not whole: the word goes on
// with a letter in doubt, which is not among them (hvLine)
function hvWordGlyphs(line, span, x0, x1, sx) {
  const g = line.glyphs, from = g.findIndex(e => e.span === span && Math.abs(e.pen * sx - x0) < 0.01);
  if (from < 0) return null;
  let to = from;
  while (g[to + 1] && g[to + 1].span === span && g[to + 1].i === g[to].i + OCRProducerRule.txLen(g[to].ch) && g[to + 1].pen * sx < x1) to++;
  const next = g[to].i + OCRProducerRule.txLen(g[to].ch) - (span.lineId != null && span.ocr.at != null ? span.ocr.at : 0);
  return [from, to, !span.ocr.entries.some(e => e.i === next && e.pen * sx < x1)];
}

// ── The anchor seam: window.ocrWordPens(span, x0, x1) ──────────────────
// → { x0, x1, slack, set } | null, viewBox px: where the word at x0…x1 of a
// reader line truly starts and ends, consumed by redaction_refiner for the two
// words a bar is measured between. The page shows every pen snapped to the ¼-px
// lattice, so an edge read from one glyph is off by up to ⅛ px — two of them
// by ¼. The other glyphs say more: the producer laid them from ONE start by
// its rule, each snap leaves an interval of ¼ px for that start, and the start
// lies where they all overlap. Its middle is taken; slack is half its width,
// what stays open.
// A short neighbour — the "<" before an address — says little alone. Where
// the page was laid in whole lines (hvPageRule), every glyph of its stretch
// speaks for it: the words before it, over the spaces between them, and a
// bold label before a regular value.
// null where the page taught no law for the set, where the word mixes sets, or
// where no start lays every glyph (a word the law cannot write: LAWS §10) —
// its pens stand as read. Works from the read alone (box.ocr.entries): the
// refiner runs before any glyph set is loaded.
function ocrWordPens(span, x0, x1, { alone = false } = {}) {
  if (typeof OCRProducerRule === 'undefined' || !span?.ocr?.font || !span.ocr.entries?.length || !span.baseCharPositions?.length) return null;
  const PR = OCRProducerRule;
  const e0 = span.ocr.entries[0], sx = e0.pen ? (span.x + span.baseCharPositions[0].x) / e0.pen : 1;   // viewBox px per page px
  const line = hvLine(span), at = hvWordGlyphs(line, span, x0, x1, sx);
  if (!at) return null;
  const word = line.glyphs.slice(at[0], at[1] + 1), faceOf = alone ? hvFaces(span.page) : hvPageRule(span.page).faceOf;
  if (word.some(g => g.run !== word[0].run || !faceOf(g))) return null;
  const [from, to] = line.stretch(at[0]), st = line.glyphs.slice(from, to);
  const paged = alone ? null : hvPageRule(span.page).rule(hvMono(st));
  // the word by its own glyphs: one run, its pairs rounded — or not rounded
  // at all, on a page whose pen is not
  const own = PR.tracks(word, '', faceOf, paged === 'exact' || paged === 'kerned' ? paged : 'words'), iv = PR.interval(word.map(g => g.pen), own.P);
  if (!iv.ok) return null;
  let start = iv.mid, end = iv.mid + own.endP, slack = iv.half;
  const rule = st.length === word.length || st.some(g => !faceOf(g)) ? null : paged;
  if (rule) {
    // … and by every glyph of its stretch. A stretch after a bar goes on in a
    // run that began under the bar: its pen is ahead of its exact place by
    // what the rounding added up to there, and its next run starts on a grid
    // counted from there. Neither is known here, so the nearest state that
    // lays the stretch is taken (a text tried in the bar brings its own:
    // hvHole)
    const pens = st.map(g => g.pen), f = faceOf(word[0]), step = f.grid || 0.01;
    search: for (let k = 0; k <= (from ? 12 : 0); k++) for (const since of from ? [0, PR.UNIT / 2] : [0]) {
      const t = PR.tracks(st, line.text, faceOf, rule, { drift: (k % 2 ? 1 : -1) * Math.ceil(k / 2) * step, since }), all = t && PR.interval(pens, t.P);
      if (!all?.ok) continue;
      const a = at[0] - from, b = at[1] - from;
      start = all.mid + t.P[a]; end = all.mid + t.P[b] + PR.snap(f.adv(word[word.length - 1]), PR.gridOf(f, rule)); slack = all.half;
      break search;
    }
  }
  if (!at[2]) { end = x1 / sx; slack = Math.max(slack, 0.125); }      // its end is its last letter's, as read
  return { x0: start * sx, x1: end * sx, slack: slack * sx, set: word[0].run };
}
window.ocrWordPens = ocrWordPens;
