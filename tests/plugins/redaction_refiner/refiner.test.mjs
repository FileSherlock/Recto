// Test the refiner's geometry under Node with stand-ins for the viewer globals.
// Run node tests/plugins/redaction_refiner/refiner.test.mjs on its own or node
// --test "tests/**/*.test.mjs" for the suite.
//
// The shaper stub uses Times-Roman advance widths (Times New Roman is
// metric-compatible), so widths match what HarfBuzz reports for the real
// font to within rounding. Fixture rows are real embedded spans of a scanned
// page (fixtures/efta_rows.json) with the bars measured from its raster.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..', 'web', 'plugins', 'redaction_refiner');   // the plugin's folder
// Skipped when the plugin is not installed (its folder dragged out), like every plugin's suite.
if (!fs.existsSync(path.join(root, 'redaction-refiner.js'))) { console.log('# skip: redaction_refiner is not installed'); process.exit(0); }
const PX_PER_PT = 96 / 72;

// Times-Roman AFM advance widths, 1/1000 em.
const AFM = {
  ' ': 250, '.': 250, ',': 250, '(': 333, ')': 333, "'": 333, '-': 333,
  a: 444, b: 500, c: 444, d: 500, e: 444, f: 333, g: 500, h: 500, i: 278, j: 278, k: 500, l: 278, m: 778,
  n: 500, o: 500, p: 500, q: 500, r: 333, s: 389, t: 278, u: 500, v: 500, w: 722, x: 500, y: 500, z: 444,
  A: 722, B: 667, C: 667, D: 722, E: 611, F: 556, G: 722, H: 722, I: 333, J: 389, K: 722, L: 611, M: 889,
  N: 722, O: 722, P: 556, Q: 722, R: 667, S: 556, T: 611, U: 722, V: 722, W: 944, X: 722, Y: 722, Z: 611,
};
const widthPx = (text, sizePt) =>
  [...text].reduce((s, ch) => s + (AFM[ch] ?? 500), 0) / 1000 * sizePt * PX_PER_PT;

// ── Viewer globals ─────────────────────────────────────────
globalThis.window = globalThis;
const hooks = {};
globalThis.PDFHooks = {
  on(ev, fn) { (hooks[ev] ||= []).push(fn); },
  emit(ev, d) { (hooks[ev] || []).forEach((f) => f(d)); },
};
globalThis.GEO = {
  docPxPerPt: () => PX_PER_PT,
  docScale: () => PX_PER_PT * 100,
  docPtToPx: (pt) => pt * PX_PER_PT,
};
globalThis.utbState = {
  boxes: [], selectedId: null, editingId: null,
  getBox(id) { return this.boxes.find((b) => b.id === id); },
};
globalThis.state = { namesData: [], customCandidates: [] };
const rendered = [];
globalThis.renderBox = (b) => rendered.push(b.id);
let widthsRecalcs = 0;
globalThis.calculateAllWidths = () => { widthsRecalcs++; };
globalThis.getNaturalSpaceWidth = async ({ sizePt }) => widthPx(' ', sizePt);
globalThis.assetURL = (p) => p;
globalThis.Shaping = { widths: async (body) => ({ results: body.strings.map((s) => ({ width: widthPx(s, body.size) })) }) };
globalThis.fetch = async (url) => {
  if (String(url).endsWith('words.txt')) {
    const text = fs.readFileSync(path.join(root, 'words.txt'), 'utf8');
    return { ok: true, text: async () => text };
  }
  return { ok: false, status: 404 };
};

vm.runInThisContext(fs.readFileSync(path.join(root, 'redaction-refiner.js'), 'utf8'));
const R = globalThis.RedactionRefiner;
assert.ok(R, 'refiner did not export RedactionRefiner');

const fixture = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'efta_rows.json'), 'utf8'));

// ── Box factories ──────────────────────────────────────────
let nextId = 1;
const span = (f) => ({
  id: `s${nextId++}`, type: 'embedded', page: 1, fontFamily: 'Times New Roman', sizePt: 12,
  kerning: false, lineId: null, baseCharPositions: null, text: '', x: 0, y: 0, w: 0, h: 20, ...f,
});
const redaction = (x, x1, y = 0, h = 20) => ({
  id: `r${nextId++}`, type: 'redaction', page: 1, x, w: x1 - x, y, h, lineId: null,
});
// The viewer's etvNormalize snaps a span's size to the document body size (12pt here).
const fromFixture = (s, lineId) =>
  span({ text: s.text, x: s.x, y: s.y, w: s.w, h: s.h, sizePt: 12, lineId, baseCharPositions: s.chars });
// Synthetic per-char positions laid out from the AFM table, starting at x0.
const charsFor = (text, sizePt = 12) => {
  const cps = [];
  let x = 0;
  for (const c of text) { const w = widthPx(c, sizePt); cps.push({ c, x, w }); x += w; }
  return cps;
};
const inkEnd = (s) => {
  const cps = s.baseCharPositions.filter((cp) => cp.c.trim());
  const last = cps[cps.length - 1];
  return s.x + last.x + last.w;
};
const reset = () => { utbState.boxes = []; utbState.selectedId = null; rendered.length = 0; };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a.toFixed(2)} vs ${b.toFixed(2)} (±${tol})`);

const SPACE = widthPx(' ', 12);           // 4.00 px
const HIDDEN_A = widthPx('a', 12);        // 7.10 px
const NAME_W = widthPx('SARAH KELLEN', 12);

// ── Runner ─────────────────────────────────────────────────
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ── Dictionary & tokens ────────────────────────────────────
test('dictionary loads and answers membership', async () => {
  const n = await R.loadDictionary();
  assert.ok(n > 10000, `only ${n} words`);
  for (const w of ['including', 'and', 'the', "device's", "devices'", 'well-known', 'A', 'I']) {
    assert.ok(R.isWord(w), `${w} should be a word`);
  }
  for (const w of ['nd', 'Kellen', 'GHISLAINE', 'inclu', 'xq', '']) {
    assert.ok(!R.isWord(w), `${w} should not be a word`);
  }
});

test('completions are frequency-ranked, per side', () => {
  assert.equal(R.completions('nd', 'right')[0], 'and');
  assert.ok(R.completions('inclu', 'left').includes('including'));
  assert.deepEqual(R.completions('maxwell', 'right'), []);
  assert.deepEqual(R.completions("n'd", 'right'), []);          // only letter runs
  assert.equal(R.hiddenPart('and', 'nd', 'right'), 'a');
  assert.equal(R.hiddenPart('and', 'ND', 'right'), 'A');
  assert.equal(R.hiddenPart('including', 'inclu', 'left'), 'ding');
});

test('facing token is the letter run touching the bar', () => {
  assert.equal(R.facingToken('EPSTEIN, including ', 'left'), 'including');
  assert.equal(R.facingToken('nd GHISLAINE MAXWELL. ', 'right'), 'nd');
  assert.equal(R.facingToken('(and', 'right'), '');
  assert.equal(R.facingToken("Kellen's", 'left'), "Kellen's");
  assert.equal(R.caseOf('nd'), 'lower');
  assert.equal(R.caseOf('ND'), 'upper');
  assert.equal(R.caseOf('Smith'), 'title');
  assert.equal(R.caseOf('McA'), 'mixed');
});

test('classifyToken: words, proper nouns, names, fragments', () => {
  assert.equal(R.classifyToken('including', 'left').reason, 'dictionary');
  assert.equal(R.classifyToken('Wexner', 'right').reason, 'proper-noun');
  assert.equal(R.classifyToken('MAXWELL', 'right').reason, 'no-completion');
  assert.equal(R.classifyToken('McA', 'right').reason, 'mixed-case');
  const frag = R.classifyToken('nd', 'right');
  assert.equal(frag.kind, 'fragment');
  assert.equal(frag.words[0], 'and');
  // A surname from the candidate pool is a whole word even if a dictionary
  // word happens to end with it.
  state.namesData = [{ first: ['Sarah'], last: ['Kellen', 'Ford'] }];
  state.customCandidates = [];
  assert.equal(R.classifyToken('KELLEN', 'right').reason, 'name');
  assert.equal(R.classifyToken('ORD', 'right').reason, 'acronym');                    // capitals on a mixed row: a word
  assert.equal(R.classifyToken('ORD', 'right', { caps: true }).kind, 'fragment');    // on a row in capitals: "…ord" → word, record …
  state.namesData = [];
});

test('an abbreviation, an acronym or a name particle beside a bar is a word, not a cut word', async () => {
  for (const t of ['Dr', 'Ms', 'Ph', 'El', 'Da']) assert.equal(R.classifyToken(t, 'left').kind, 'word', t);
  for (const t of ['NY', 'IRS', 'CIA', 'MS', 'IV']) assert.equal(R.classifyToken(t, 'right').kind, 'word', t);
  assert.equal(R.classifyToken('IRS', 'right').reason, 'acronym');
  for (const t of ['der', 'da', 'van']) assert.equal(R.classifyToken(t, 'left').kind, 'word', t);
  assert.equal(R.classifyToken('nd', 'right').kind, 'fragment');                     // lower case: still the tail of "and"
  assert.equal(R.classifyToken('ND', 'right', { caps: true }).kind, 'fragment');     // on a row in capitals, so is ND

  // "Dr ███ said", the bar 1 px past "Dr": the edge is a space past "Dr" (read
  // as "drive" it was 20 px further in, and the name it hides no longer fit)
  reset();
  const left = span({ text: 'Dr', x: 100, w: widthPx('Dr', 12), baseCharPositions: charsFor('Dr'), lineId: 'L' });
  const x0 = 100 + widthPx('Dr', 12) + 1;
  const right = span({ text: 'said', x: x0 + 80 + SPACE, w: widthPx('said', 12), baseCharPositions: charsFor('said'), lineId: 'L' });
  const box = redaction(x0, x0 + 80); box.lineId = 'L';
  utbState.boxes.push(left, right, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.left.kind, 'word');
  near(box.x, inkEnd(left) + SPACE, 0.05, 'left edge = Dr + space');

  // edges the PDF itself gave stand, whatever the words beside the bar say; a bar moved since is refined again
  box.x -= 2; box.w += 2;
  box.refineInfo = { source: 'pdf', exact: true, x: box.x, w: box.w };
  const { x, w } = box;
  assert.equal(await R.refineRedaction(box, { force: true }), false);
  assert.deepEqual([box.x, box.w, box.refineInfo.source], [x, w, 'pdf']);
  box.x += 1;
  await R.refineRedaction(box, { force: true });
  assert.notEqual(box.refineInfo.source, 'pdf');
});

test('a list changed to one of the same size is read anew (namesVersion)', () => {
  state.namesData = [{ first: ['Sarah'], last: ['Kellen'] }];
  state.customCandidates = [];
  state.namesVersion = 1;
  assert.equal(R.classifyToken('KELLEN', 'right').reason, 'name');
  state.namesData = [{ first: ['Sarah'], last: ['Maxwell'] }];      // one entry swapped for another
  state.namesVersion = 2;
  assert.equal(R.classifyToken('MAXWELL', 'right').reason, 'name');
  assert.notEqual(R.classifyToken('KELLEN', 'right').reason, 'name');
  state.namesData = [];
  state.namesVersion = 3;
});

// ── Real page: embedded layer only (the "a" of "and" dropped) ──
for (const [rowIdx, label] of [[1, 'item 3'], [0, 'item 2']]) {
  test(`fixture ${label}: fragment "nd" recovers the dropped "a"; bar = SARAH KELLEN`, async () => {
    reset();
    const bar = fixture.bars[rowIdx];
    const spans = fixture.spans.filter((s) => s.text.includes('including') || s.text.startsWith('nd '));
    // Rows pair by y: the fixture holds the two rows' spans; pick this row's.
    const ys = [...new Set(spans.map((s) => s.y))].sort((a, b) => a - b);
    const y = ys[rowIdx];
    const row = spans.filter((s) => s.y === y).map((s) => fromFixture(s, `L${rowIdx}`));
    const left = row.find((s) => s.text.includes('including'));
    const right = row.find((s) => s.text.startsWith('nd '));
    const box = redaction(bar.x, bar.x1, left.y, left.h);
    box.lineId = `L${rowIdx}`;
    utbState.boxes.push(...row, box);

    assert.equal(await R.refineRedaction(box), true);
    const info = box.refineInfo;
    assert.equal(info.source, 'embedded');
    assert.equal(info.left.kind, 'word');
    assert.equal(info.left.reason, 'dictionary');
    assert.equal(info.right.kind, 'fragment');
    assert.equal(info.right.word, 'and');
    assert.equal(info.right.hidden, 'a');
    assert.equal(info.right.placement, 'unread');
    near(box.x, inkEnd(left) + SPACE, 0.05, 'left edge = including + space');
    near(box.x + box.w, right.x - HIDDEN_A - SPACE, 0.05, 'right edge = nd − a − space');
    near(box.w, NAME_W, 0.5, 'refined width matches SARAH KELLEN');
    assert.ok(rendered.includes(box.id), 'redrawn');
  });
}

// ── A bar the user holds during a pass is refined once let go ──
test('a bar selected during a pass is left alone, and refined once it is let go', async () => {
  reset();
  const bar = fixture.bars[1];
  const spans = fixture.spans.filter((s) => s.text.includes('including') || s.text.startsWith('nd '));
  const y = [...new Set(spans.map((s) => s.y))].sort((a, b) => a - b)[1];
  const row = spans.filter((s) => s.y === y).map((s) => fromFixture(s, 'L1'));
  const box = redaction(bar.x, bar.x1, row[0].y, row[0].h);
  box.lineId = 'L1';
  utbState.boxes.push(...row, box);
  const before = [box.x, box.w], recalcs = widthsRecalcs;

  utbState.selectedId = box.id;
  await R.refineAllRedactions();
  assert.deepEqual([box.x, box.w], before, 'held: not moved under the user');
  await new Promise((r) => setTimeout(r, 900));
  assert.deepEqual([box.x, box.w], before, 'still held: still not moved');

  utbState.selectedId = null;
  await new Promise((r) => setTimeout(r, 900));
  near(box.w, NAME_W, 0.5, 'let go: refined to SARAH KELLEN');
  assert.ok(widthsRecalcs > recalcs, 'and the widths measured again');
});

// ── OCR lands later and reads "and" in full: same edge, no drift ──
test('OCR layer wins once present and converges on the same edge', async () => {
  reset();
  const bar = fixture.bars[1];
  const emb = fixture.spans.filter((s) => s.y === fixture.spans[2].y).map((s) => fromFixture(s, 'L'));
  const embLeft = emb.find((s) => s.text.includes('including'));
  const embRight = emb.find((s) => s.text.startsWith('nd '));
  const box = redaction(bar.x, bar.x1, embLeft.y, embLeft.h);
  box.lineId = 'L';
  utbState.boxes.push(...emb, box);
  await R.refineRedaction(box);
  const x1Embedded = box.x + box.w;
  assert.equal(box.refineInfo.exact, false, 'embedded pens are not lattice-exact');

  // Same call again: nothing new → untouched.
  assert.equal(await R.refineRedaction(box), false);

  // OCR segments arrive: the right one starts at the visible "a".
  const leftText = 'of JEFFREY EPSTEIN, including';
  const leftChars = charsFor(leftText);
  const leftW = leftChars[leftChars.length - 1].x + leftChars[leftChars.length - 1].w;
  const ocrLeft = span({ type: 'ocr', text: leftText, x: inkEnd(embLeft) - leftW, y: embLeft.y, w: leftW, h: embLeft.h,
    lineId: 'ocr_L', baseCharPositions: leftChars, ocr: { clean: true } });
  const rightText = 'and GHISLAINE MAXWELL.';
  const ocrRight = span({ type: 'ocr', text: rightText, x: embRight.x - HIDDEN_A, y: embRight.y,
    w: widthPx(rightText, 12), h: embRight.h, lineId: 'ocr_L', baseCharPositions: charsFor(rightText), ocr: { clean: true } });
  utbState.boxes.push(ocrLeft, ocrRight);

  await R.refineRedaction(box);
  assert.equal(box.refineInfo.source, 'ocr');
  assert.equal(box.refineInfo.right.kind, 'word');
  assert.equal(box.refineInfo.right.token, 'and');
  near(box.x + box.w, x1Embedded, 0.05, 'OCR-derived right edge equals the embedded-derived one');
  near(box.w, NAME_W, 0.5, 'still SARAH KELLEN');
  assert.equal(box.refineInfo.exact, true, 'both edges from OCR pens → pen-exact');
  assert.equal(box.refineInfo.x, box.x);
  assert.equal(box.refineInfo.w, box.w);
  near(Math.abs(box.w - NAME_W), 0, 0.3, 'the pen equation holds to the lattice');
});

test('an edge set by a fragment is never exact, even from OCR pens', async () => {
  reset();
  const bar = fixture.bars[1];
  const emb = fixture.spans.filter((s) => s.y === fixture.spans[2].y).map((s) => fromFixture(s, 'L'));
  const embLeft = emb.find((s) => s.text.includes('including'));
  const embRight = emb.find((s) => s.text.startsWith('nd '));
  const box = redaction(bar.x, bar.x1, embLeft.y, embLeft.h);
  box.lineId = 'L';
  // the reader, like the text layer, missed the "a": its line starts at "nd"
  const leftText = 'of JEFFREY EPSTEIN, including';
  const leftChars = charsFor(leftText);
  const leftW = leftChars[leftChars.length - 1].x + leftChars[leftChars.length - 1].w;
  const ocrLeft = span({ type: 'ocr', text: leftText, x: inkEnd(embLeft) - leftW, y: embLeft.y, w: leftW, h: embLeft.h,
    lineId: 'ocr_L', baseCharPositions: leftChars, ocr: { clean: true } });
  const rightText = 'nd GHISLAINE MAXWELL.';
  const ocrRight = span({ type: 'ocr', text: rightText, x: embRight.x, y: embRight.y,
    w: widthPx(rightText, 12), h: embRight.h, lineId: 'ocr_L', baseCharPositions: charsFor(rightText), ocr: { clean: true } });
  utbState.boxes.push(...emb, ocrLeft, ocrRight, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.source, 'ocr');
  assert.equal(box.refineInfo.right.kind, 'fragment');
  assert.equal(box.refineInfo.right.word, 'and');
  assert.equal(box.refineInfo.exact, false, 'the hidden "a" is a guess: not lattice-exact');
});

// ── Adjacent bars ──────────────────────────────────────────
test('two bars a space apart do not stretch across each other', async () => {
  // "for [A] [B] traveling" — the shape that used to collapse both bars onto
  // one span, so the same stretch of page was scored twice.
  reset();
  const left = span({ text: 'for', x: 100, w: widthPx('for', 12), baseCharPositions: charsFor('for'), lineId: 'L' });
  const right = span({ text: 'traveling', x: 290, w: widthPx('traveling', 12), baseCharPositions: charsFor('traveling'), lineId: 'L' });
  const A = redaction(130, 200); A.lineId = 'L';
  const B = redaction(210, 280); B.lineId = 'L';
  utbState.boxes.push(left, right, A, B);

  await R.refineRedaction(A);
  await R.refineRedaction(B);

  // Outer edges refine against the real words; inner edges keep the ink.
  assert.equal(A.refineInfo.left.token, 'for');
  assert.equal(A.refineInfo.right, null, 'A must not see past B');
  assert.deepEqual(A.refineInfo.blocked, { left: false, right: true });
  near(A.x, inkEnd(left) + SPACE, 0.01, 'A left edge from "for"');
  near(A.x + A.w, 200, 0.01, 'A right edge unchanged');

  assert.equal(B.refineInfo.left, null, 'B must not see past A');
  assert.equal(B.refineInfo.right.token, 'traveling');
  assert.deepEqual(B.refineInfo.blocked, { left: true, right: false });
  near(B.x, 210, 0.01, 'B left edge unchanged');
  near(B.x + B.w, 290 - SPACE, 0.01, 'B right edge from "traveling"');

  // The two bars stay disjoint — neither covers the other.
  assert.ok(A.x + A.w <= B.x, `bars overlap: A ends ${A.x + A.w}, B starts ${B.x}`);
});

test('a word between the bar and its sibling is still a neighbour', async () => {
  // "[A] and [B] had" — the "and" sits between the two bars and is legitimate
  // evidence for A's right edge and B's left edge.
  reset();
  const mid = span({ text: 'and', x: 210, w: widthPx('and', 12), baseCharPositions: charsFor('and'), lineId: 'L' });
  const tail = span({ text: 'had', x: 330, w: widthPx('had', 12), baseCharPositions: charsFor('had'), lineId: 'L' });
  const A = redaction(130, 200); A.lineId = 'L';
  const B = redaction(260, 320); B.lineId = 'L';
  utbState.boxes.push(mid, tail, A, B);

  await R.refineRedaction(A);
  await R.refineRedaction(B);
  assert.equal(A.refineInfo.right.token, 'and');
  near(A.x + A.w, 210 - SPACE, 0.01, 'A right edge from "and"');
  assert.equal(B.refineInfo.left.token, 'and');
  near(B.x, inkEnd(mid) + SPACE, 0.01, 'B left edge from "and"');
  assert.ok(A.x + A.w <= B.x, 'still disjoint');
});

test('a comma the sibling\'s painted edge runs into is still this bar\'s neighbour', async () => {
  // "[A], [B]" — the detector's box for A ends a pixel into the comma. B,
  // refined first, must still see the comma (its centre stands clear of A).
  reset();
  const comma = span({ text: ',', x: 200, w: widthPx(',', 12), baseCharPositions: charsFor(','), lineId: 'L' });
  const tail = span({ text: 'and', x: 290, w: widthPx('and', 12), baseCharPositions: charsFor('and'), lineId: 'L' });
  const head = span({ text: 'for', x: 60, w: widthPx('for', 12), baseCharPositions: charsFor('for'), lineId: 'L' });
  const A = redaction(100, 201); A.lineId = 'L';
  const B = redaction(208, 280); B.lineId = 'L';
  utbState.boxes.push(head, comma, tail, A, B);

  await R.refineRedaction(B);
  assert.equal(B.refineInfo.left && B.refineInfo.left.token, ',', 'B reads the comma');
  assert.equal(B.refineInfo.left.reason, 'spaced');
  near(B.x, 200 + widthPx(',', 12) + SPACE, 0.01, 'B left edge = comma + space');
  await R.refineRedaction(A);
  assert.equal(A.refineInfo.right.token, ',');
  near(A.x + A.w, 200, 0.01, 'A abuts the comma');
});

test('refineAllRedactions settles siblings in reading order, whatever their creation order', async () => {
  reset();
  const comma = span({ text: ',', x: 200, w: widthPx(',', 12), baseCharPositions: charsFor(','), lineId: 'L' });
  const tail = span({ text: 'and', x: 290, w: widthPx('and', 12), baseCharPositions: charsFor('and'), lineId: 'L' });
  const head = span({ text: 'for', x: 60, w: widthPx('for', 12), baseCharPositions: charsFor('for'), lineId: 'L' });
  const B = redaction(208, 280); B.lineId = 'L';      // created first
  const A = redaction(100, 202); A.lineId = 'L';      // two px into the comma
  utbState.boxes.push(head, comma, tail, B, A);
  const before = widthsRecalcs;
  await R.refineAllRedactions();
  assert.equal(A.refineInfo.right.token, ',');
  assert.equal(B.refineInfo.left && B.refineInfo.left.token, ',');
  assert.ok(A.x + A.w <= B.x, 'disjoint');
  assert.equal(widthsRecalcs, before + 1, 'one re-measure for the whole run');
});

test('a lone bar records what bounds it', async () => {
  reset();
  const head = span({ text: 'for', x: 60, w: widthPx('for', 12), baseCharPositions: charsFor('for'), lineId: 'L' });
  const A = redaction(100, 200); A.lineId = 'L';
  const B = redaction(204, 260); B.lineId = 'L';      // nothing but A on its row
  utbState.boxes.push(head, A, B);
  assert.equal(await R.refineRedaction(B), false);
  assert.deepEqual(B.refineInfo.blocked, { left: true, right: false });
  assert.equal(B.refineInfo.left, null);
  assert.equal(B.refineInfo.right, null);
  assert.equal(B.refineInfo.exact, false);
  const alone = redaction(100, 200, 300);
  utbState.boxes.push(alone);
  assert.equal(await R.refineRedaction(alone), false);
  assert.deepEqual(alone.refineInfo.blocked, { left: false, right: false });
});

test('a comma the bar covers most of is still the neighbour — and the edge is not exact', async () => {
  // "[Lesley Groff,] Jean" — the redactor's box ran 2.75 px over the comma;
  // the reader still certified it. It is the visible text's comma, so the
  // bar ends at its pen; but a pen read from a sliver is not lattice-exact.
  reset();
  const ocr = (f) => span({ type: 'ocr', ocr: { clean: true }, ...f });
  const head = ocr({ text: ',', x: 280.25, w: widthPx(',', 12), baseCharPositions: charsFor(',') });
  const comma = ocr({ text: ',', x: 365.25, w: 4, baseCharPositions: [{ c: ',', x: 0, w: 4 }] });
  const jean = ocr({ text: 'Jean', x: 372.75, w: widthPx('Jean', 12), baseCharPositions: charsFor('Jean') });
  const box = redaction(285, 368);
  utbState.boxes.push(head, comma, jean, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.right.token, ',');
  assert.equal(box.refineInfo.right.reason, 'abuts');
  assert.equal(box.refineInfo.right.partial, true);
  assert.equal(box.refineInfo.left.partial, false);
  near(box.x + box.w, 365.25, 0.01, 'bar ends at the comma\'s pen');
  assert.equal(box.refineInfo.exact, false, 'a sliver pen is not exact');
  // Covered whole, the comma is hidden text and the next word out is the neighbour.
  reset();
  const box2 = redaction(285, 370);
  utbState.boxes.push(head, comma, jean, box2);
  await R.refineRedaction(box2);
  assert.equal(box2.refineInfo.right.token, 'Jean');
  // A comma the bar's edge merely touches (1.5 px, bearing + a detector column) is exact.
  reset();
  const comma3 = ocr({ text: ',', x: 472.5, w: 4, baseCharPositions: [{ c: ',', x: 0, w: 4 }] });
  const head3 = ocr({ text: ',', x: 384.75, w: 4, baseCharPositions: [{ c: ',', x: 0, w: 4 }] });
  const box3 = redaction(392, 474);
  utbState.boxes.push(head3, comma3, box3);
  await R.refineRedaction(box3);
  assert.equal(box3.refineInfo.right.partial, false);
  assert.equal(box3.refineInfo.exact, true);
});

test('nothing is measured from a letter of which fewer than three pixels show', async () => {
  const doubtful = (text, at) => charsFor(text).map((cp, i) => (i === at ? { ...cp, unproven: true } : cp));
  const ocr = (text, x, at = -1) => span({ type: 'ocr', ocr: { clean: true }, text, x, w: widthPx(text, 12), baseCharPositions: doubtful(text, at) });
  const run = async (left, right, x0, x1) => {
    reset();
    const box = { ...redaction(x0, x1), ink: { x0, x1 } };
    utbState.boxes.push(...left, ...right, box);
    let told = null; const hear = (e) => { told = e; };
    (hooks['redaction:refined'] ||= []).push(hear);
    await R.refineRedaction(box);
    hooks['redaction:refined'].splice(hooks['redaction:refined'].indexOf(hear), 1);
    return { box, i: box.refineInfo, told };
  };
  const and = ocr('and', 300), end = 100 + widthPx('Jean', 12);
  // the word before the bar ends in one: it is the neighbour, and gives no pen
  let { box, i } = await run([ocr('Jean', 100, 3)], [and], end - 5, 297);
  assert.deepEqual([i.left.kind, i.left.reason, i.left.token], ['ink', 'unproven', 'Jean']);
  assert.equal(i.right.kind, 'word');
  assert.equal(i.exact, false);
  near(box.x, end - 5, 1e-9, 'the edge is where the black ends');
  // proven, the same letter is a pen
  ({ box, i } = await run([ocr('Jean', 100)], [and], end - 5, 297));
  assert.equal(i.left.kind, 'word');
  near(box.x, end + SPACE, 0.01, 'a space after the word');
  // the doubtful letter at the word's other end is none of this bar's business
  ({ i } = await run([ocr('Jean', 100, 0)], [and], end + 1, 297));
  assert.equal(i.exact, true);
  // a mark: passed over, its width would be the name's — even with its pen's box all under the bar
  const comma = (at) => [ocr(',', 290, at), ocr('Jean', 300)];
  ({ box, i } = await run([ocr('and', 100)], comma(0), 125, 294.2));
  assert.deepEqual([i.right.kind, i.right.reason, i.right.token], ['ink', 'unproven', ',']);
  near(box.x + box.w, 294.2, 1e-9, 'the black\'s right edge');
  assert.equal(i.exact, false);
  // a letter by itself, mostly under the bar, is hidden text whichever letter it is:
  // the bar is measured between the words around it, and the letter names nothing
  const shown = await run([ocr('and', 100), ocr('S', 126, 0)], [ocr('to', 300)], 128, 297);
  assert.deepEqual([shown.i.left.kind, shown.i.left.token, shown.i.exact], ['word', 'and', true]);
  assert.deepEqual(shown.told.remnants, []);
  const sure = await run([ocr('and', 100), ocr('S', 126)], [ocr('to', 300)], 128, 297);
  assert.deepEqual(sure.told.remnants, [{ text: 'S', side: 'left' }]);
  near(shown.box.x, sure.box.x, 1e-9, 'the same edge');
  // nor does the row's space rest on its pen
  reset();                                                           // no bar over the row
  const gap = (at) => { const s = ocr('to the end', 100, at); s.baseCharPositions.forEach((cp, k) => { if (k > 2) cp.x += 3; if (k > 6) cp.x += 3; }); return R.rowSpaceWidth([s], SPACE); };
  near(gap(-1), SPACE + 3, 0.01, 'a justified row');
  near(gap(0), SPACE + 3, 0.01, 'one gap less says the same');
});

test('a bar opening a sentence starts two spaces in when the page spaces sentences that way', async () => {
  // Rows elsewhere on the page: "incident.  The" and "seized.  There" with
  // two spaces; "Dr. Gregory" with one (an abbreviation, not a sentence end).
  const cpsOf = (text) => {
    const cps = []; let x = 0;
    for (const c of text) { const w = c === ' ' ? SPACE : widthPx(c, 12); cps.push({ c, x, w }); x += w; }
    return cps;
  };
  const ocr = (f) => span({ type: 'ocr', ocr: { clean: true }, ...f });
  const row = (text, y) => ocr({ text, x: 100, y, w: cpsOf(text).reduce((s, cp) => s + cp.w, 0), baseCharPositions: cpsOf(text) });
  const setup = (double) => {
    reset();
    const two = double ? '  ' : ' ';
    utbState.boxes.push(row(`without incident.${two}The same day, a warrant`, 100));
    utbState.boxes.push(row(`items were seized.${two}There was a number`, 200));
    utbState.boxes.push(row('interviewed Dr. Gregory by telephone', 300));
  };
  setup(true);
  assert.equal(R.sentenceSpaces(1, 'ocr'), 2);
  assert.equal(R.isSentenceEnd('plane.'), true);
  assert.equal(R.isSentenceEnd('2002.'), true);
  assert.equal(R.isSentenceEnd('Dr.'), false);
  assert.equal(R.isSentenceEnd('J.'), false);
  assert.equal(R.isSentenceEnd('U.S.'), false);
  assert.equal(R.isSentenceEnd('plane,'), false);
  // "plane. [Bledsoe] said" — the bar opens a sentence: two spaces in.
  const plane = ocr({ text: 'plane.', x: 300, w: widthPx('plane.', 12), baseCharPositions: charsFor('plane.') });
  const said = ocr({ text: 'said', x: 300 + widthPx('plane.', 12) + 2 * SPACE + widthPx('Bledsoe', 12) + SPACE, w: widthPx('said', 12), baseCharPositions: charsFor('said') });
  const bar = redaction(inkEnd(plane) + 4, said.x - 2);
  utbState.boxes.push(plane, said, bar);
  await R.refineRedaction(bar);
  assert.equal(bar.refineInfo.left.spaces, 2);
  near(bar.x, inkEnd(plane) + 2 * SPACE, 0.01, 'two spaces after the sentence');
  near(bar.w, widthPx('Bledsoe', 12), 0.01, 'the bar is exactly the name');
  assert.equal(bar.refineInfo.exact, true);
  // "Dr. [Gregory Bledsoe] by" — an abbreviation: one space.
  const dr = ocr({ text: 'Dr.', x: 300, y: 400, w: widthPx('Dr.', 12), baseCharPositions: charsFor('Dr.') });
  const by = ocr({ text: 'by', x: 420, y: 400, w: widthPx('by', 12), baseCharPositions: charsFor('by') });
  const bar2 = redaction(inkEnd(dr) + 3, 416, 400);
  utbState.boxes.push(dr, by, bar2);
  await R.refineRedaction(bar2);
  assert.equal(bar2.refineInfo.left.spaces, 1);
  near(bar2.x, inkEnd(dr) + SPACE, 0.01, 'one space after "Dr."');
  // A page that single-spaces its sentences: one space.
  setup(false);
  assert.equal(R.sentenceSpaces(1, 'ocr'), 1);
  utbState.boxes.push(plane, said, bar);
  await R.refineRedaction(bar, { force: true });
  assert.equal(bar.refineInfo.left.spaces, 1);
  near(bar.x, inkEnd(plane) + SPACE, 0.01, 'one space when the page single-spaces');
});

test('siblingBars sees only bars sharing the row', () => {
  reset();
  const A = redaction(130, 200, 0);
  const sameRow = redaction(210, 280, 0);
  const otherRow = redaction(210, 280, 100);
  const notABar = span({ text: 'x', x: 210, y: 0, w: 10 });
  utbState.boxes.push(A, sameRow, otherRow, notABar);
  const ids = R.siblingBars(A).map((b) => b.id);
  assert.deepEqual(ids, [sameRow.id]);
});

test('a bar the user moved is kept unless better evidence (OCR) arrives', async () => {
  reset();
  const left = span({ text: 'including', x: 100, w: widthPx('including', 12), baseCharPositions: charsFor('including'), lineId: 'L' });
  const right = span({ text: 'and', x: 260, w: widthPx('and', 12), baseCharPositions: charsFor('and'), lineId: 'L' });
  const box = redaction(150, 258); box.lineId = 'L';
  utbState.boxes.push(left, right, box);
  await R.refineRedaction(box);
  const refinedX = box.x;
  box.x += 3;                       // user nudges it
  assert.equal(await R.refineRedaction(box), false);
  assert.equal(box.x, refinedX + 3);
  const ocr = span({ type: 'ocr', text: 'and', x: 260, w: widthPx('and', 12), baseCharPositions: charsFor('and'), lineId: 'O', ocr: { clean: true } });
  const ocrL = span({ type: 'ocr', text: 'including', x: 100, w: widthPx('including', 12), baseCharPositions: charsFor('including'), lineId: 'O', ocr: { clean: true } });
  utbState.boxes.push(ocr, ocrL);
  assert.equal(await R.refineRedaction(box), true);
  near(box.x, refinedX, 0.01, 'OCR evidence re-derives the edge');
});

// ── Rules on synthetic rows ────────────────────────────────
// ── Punctuation binding ────────────────────────────────────
test('punctBindsToward: closing binds left, opening binds right', () => {
  // A closing mark is flush against a bar on its LEFT, spaced from one on its right.
  for (const ch of ['.', ',', ';', ':', '!', '?', ')', ']', '”', '%']) {
    assert.equal(R.punctBindsToward(`word${ch}`, 'left'), false, `${ch} left`);
    assert.equal(R.punctBindsToward(`${ch}word`, 'right'), true, `${ch} right`);
  }
  // An opening mark is the mirror.
  for (const ch of ['(', '[', '{', '“']) {
    assert.equal(R.punctBindsToward(`${ch}`, 'left'), true, `${ch} left`);
    assert.equal(R.punctBindsToward(`${ch}word`, 'right'), false, `${ch} right`);
  }
});

test('angle brackets delimit like parens: an address bar is flush on both sides', async () => {
  // "Bella Klein <NAME>, Valdson Cotrin" — the bar sits inside the brackets, so
  // neither edge carries a space. < and > are math symbols, not \p{P}, and used
  // to fall through to the word rule and lose a space-width at each edge.
  assert.equal(R.punctBindsToward('<', 'left'), true);
  assert.equal(R.punctBindsToward('>,', 'right'), true);
  reset();
  const open = span({ type: 'ocr', text: '<', x: 100, w: widthPx('-', 12), lineId: 'L', ocr: { clean: true },
    baseCharPositions: [{ c: '<', x: 0, w: widthPx('-', 12) }] });
  const close = span({ type: 'ocr', text: '>,', x: 260, w: widthPx('-,', 12), lineId: 'L', ocr: { clean: true },
    baseCharPositions: [{ c: '>', x: 0, w: widthPx('-', 12) }, { c: ',', x: widthPx('-', 12), w: widthPx(',', 12) }] });
  const box = redaction(inkEnd(open), 260); box.lineId = 'L';
  utbState.boxes.push(open, close, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.left.reason, 'abuts');
  assert.equal(box.refineInfo.right.reason, 'abuts');
  near(box.x, inkEnd(open), 0.01, 'flush after <');
  near(box.x + box.w, 260, 0.01, 'flush before >');
});

test('punctBindsToward: quotes bind to the word they are glued to', () => {
  // Glued to a word — it has closed that word, so the bar is a separate word.
  assert.equal(R.punctBindsToward('example"', 'left'), false);
  assert.equal(R.punctBindsToward('"and', 'right'), false);
  // … but "███’s conduct" is the hidden word's own ending, not a quote that closed
  for (const end of ['’s', "'s", '’s,', '’S', '’ll', '’d']) assert.equal(R.punctBindsToward(end, 'right'), true, end);
  for (const quoted of ['’some', '’sir’', '’stis', "'the"]) assert.equal(R.punctBindsToward(quoted, 'right'), false, quoted);
  assert.equal(R.punctBindsToward("girls'", 'left'), false);
  // Standing alone — it opens onto the hidden word, flush.
  assert.equal(R.punctBindsToward('"', 'left'), true);
  assert.equal(R.punctBindsToward('"', 'right'), true);
  assert.equal(R.punctBindsToward("'", 'left'), true);
  // Stacked marks: the paren behind the quote is not a word.
  assert.equal(R.punctBindsToward('("', 'left'), true);
});

test('punctBindsToward: a dash glued to a word is a compound, alone it is spaced', () => {
  assert.equal(R.punctBindsToward('co-', 'left'), true);
  assert.equal(R.punctBindsToward('-conspirators', 'right'), true);
  assert.equal(R.punctBindsToward('and/', 'left'), true);
  assert.equal(R.punctBindsToward('—', 'left'), false);
  assert.equal(R.punctBindsToward('—', 'right'), false);
});

test('facingRun takes only the run touching the bar', () => {
  assert.equal(R.facingRun('EPSTEIN, including', 'left'), 'including');
  assert.equal(R.facingRun('Device-58");', 'left'), 'Device-58");');
  assert.equal(R.facingRun('and GHISLAINE', 'right'), 'and');
  assert.equal(R.facingRun('', 'left'), '');
});

test('a comma or semicolon before the bar leaves a space (both sides of the same comma)', async () => {
  for (const mark of [',', ';', '.']) {
    reset();
    const leftText = `EPSTEIN${mark}`;
    const left = span({ text: leftText, x: 100, w: widthPx(leftText, 12), baseCharPositions: charsFor(leftText), lineId: 'L' });
    const rightText = `${mark} and`;
    const right = span({ text: rightText, x: 260, w: widthPx(rightText, 12), baseCharPositions: charsFor(rightText), lineId: 'L' });
    const box = redaction(inkEnd(left) + 2, 258); box.lineId = 'L';
    utbState.boxes.push(left, right, box);
    await R.refineRedaction(box);
    assert.equal(box.refineInfo.left.kind, 'punct');
    assert.equal(box.refineInfo.left.reason, 'spaced', `${mark} left`);
    assert.equal(box.refineInfo.right.reason, 'abuts', `${mark} right`);
    near(box.x, inkEnd(left) + SPACE, 0.01, `${mark}: left edge one space in`);
    near(box.x + box.w, 260, 0.01, `${mark}: right edge flush`);
  }
});

test('an opening bracket is flush on the left and spaced on the right', async () => {
  reset();
  const left = span({ text: '(', x: 100, w: widthPx('(', 12), baseCharPositions: charsFor('('), lineId: 'L' });
  const right = span({ text: '(Subject', x: 260, w: widthPx('(Subject', 12), baseCharPositions: charsFor('(Subject'), lineId: 'L' });
  const box = redaction(inkEnd(left), 258); box.lineId = 'L';
  utbState.boxes.push(left, right, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.left.reason, 'abuts');
  assert.equal(box.refineInfo.right.reason, 'spaced');
  near(box.x, inkEnd(left), 0.01, 'flush after the bracket');
  near(box.x + box.w, 260 - SPACE, 0.01, 'one space before the bracket');
});

test('a quote is flush when it opens the hidden word, spaced when it closed another', async () => {
  // he said "NAME" today — both quotes stand alone, both flush.
  reset();
  const openQ = span({ text: '"', x: 100, w: widthPx('"', 12), baseCharPositions: charsFor('"'), lineId: 'L' });
  const closeQ = span({ text: '"', x: 260, w: widthPx('"', 12), baseCharPositions: charsFor('"'), lineId: 'L' });
  const box = redaction(inkEnd(openQ), 260); box.lineId = 'L';
  utbState.boxes.push(openQ, closeQ, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.left.reason, 'abuts');
  assert.equal(box.refineInfo.right.reason, 'abuts');
  near(box.x, inkEnd(openQ), 0.01, 'flush after the opening quote');
  near(box.x + box.w, 260, 0.01, 'flush before the closing quote');

  // the word "example" NAME "and so on" — both quotes are glued to words, so
  // both sides carry a real space.
  reset();
  const l = span({ text: '"example"', x: 100, w: widthPx('"example"', 12), baseCharPositions: charsFor('"example"'), lineId: 'L' });
  const r = span({ text: '"and', x: 300, w: widthPx('"and', 12), baseCharPositions: charsFor('"and'), lineId: 'L' });
  const box2 = redaction(inkEnd(l) + 2, 298); box2.lineId = 'L';
  utbState.boxes.push(l, r, box2);
  await R.refineRedaction(box2);
  assert.equal(box2.refineInfo.left.reason, 'spaced');
  assert.equal(box2.refineInfo.right.reason, 'spaced');
  near(box2.x, inkEnd(l) + SPACE, 0.01, 'space after the closing quote');
  near(box2.x + box2.w, 300 - SPACE, 0.01, 'space before the opening quote');
});

test('a hyphen compound stays flush, a spaced dash does not', async () => {
  reset();
  const left = span({ text: 'co-', x: 100, w: widthPx('co-', 12), baseCharPositions: charsFor('co-'), lineId: 'L' });
  const right = span({ text: '-and', x: 260, w: widthPx('-and', 12), baseCharPositions: charsFor('-and'), lineId: 'L' });
  const box = redaction(inkEnd(left), 260); box.lineId = 'L';
  utbState.boxes.push(left, right, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.left.reason, 'abuts');
  assert.equal(box.refineInfo.right.reason, 'abuts');
  near(box.x, inkEnd(left), 0.01, 'flush after "co-"');
  near(box.x + box.w, 260, 0.01, 'flush before "-and"');

  reset();
  const dash = span({ text: '\u2014', x: 100, w: widthPx('-', 12), baseCharPositions: charsFor('-'), lineId: 'L' });
  dash.baseCharPositions = [{ c: '\u2014', x: 0, w: widthPx('-', 12) }];
  const word = span({ text: 'and', x: 260, w: widthPx('and', 12), baseCharPositions: charsFor('and'), lineId: 'L' });
  const box2 = redaction(inkEnd(dash) + 2, 256); box2.lineId = 'L';
  utbState.boxes.push(dash, word, box2);
  await R.refineRedaction(box2);
  assert.equal(box2.refineInfo.left.reason, 'spaced');
  near(box2.x, inkEnd(dash) + SPACE, 0.01, 'a spaced dash keeps its space');
});

test('punctuation abuts: edges flush to the neighbour', async () => {
  reset();
  const left = span({ text: '(', x: 100, w: widthPx('(', 12), baseCharPositions: charsFor('('), lineId: 'L' });
  const right = span({ text: ', and', x: 240, w: widthPx(', and', 12), baseCharPositions: charsFor(', and'), lineId: 'L' });
  const box = redaction(106, 236); box.lineId = 'L';
  utbState.boxes.push(left, right, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.left.kind, 'punct');
  assert.equal(box.refineInfo.right.kind, 'punct');
  near(box.x, inkEnd(left), 0.01, 'flush left');
  near(box.x + box.w, 240, 0.01, 'flush right');
});

test('a text-layer span running under the bar yields only its visible words', async () => {
  reset();
  const text = 'including SARAH KELLEN and GHISLAINE';
  const cps = charsFor(text);
  const s = span({ text, x: 100, w: widthPx(text, 12), baseCharPositions: cps, lineId: 'L' });
  const words = R.rowWords([s]);
  const at = (w) => 100 + cps[text.indexOf(w)].x;
  const box = redaction(at('SARAH') - 2, at('and') - 1); box.lineId = 'L';
  utbState.boxes.push(s, box);
  await R.refineRedaction(box);
  assert.deepEqual(words.map((w) => w.text), ['including', 'SARAH', 'KELLEN', 'and', 'GHISLAINE']);
  assert.equal(box.refineInfo.left.token, 'including');
  assert.equal(box.refineInfo.right.token, 'and');
  near(box.x, at('SARAH'), 0.01, 'left');
  near(box.x + box.w, at('and') - SPACE, 0.01, 'right');
  near(box.w, NAME_W, 0.01, 'exactly the name');
});

test('a lone capital letter touching the bar is a sliver of the name: the bar grows over it', async () => {
  reset();
  // OCR reads the exposed "S" of SARAH: "EPSTEIN, including S" ends 1 px inside the bar.
  const leftText = 'EPSTEIN, including S';
  const left = span({ type: 'ocr', text: leftText, x: 96, w: widthPx(leftText, 12), baseCharPositions: charsFor(leftText), lineId: 'L', ocr: { clean: true } });
  const sEnd = inkEnd(left);
  const right = span({ type: 'ocr', text: 'and GHISLAINE', x: sEnd + 120, w: widthPx('and GHISLAINE', 12), baseCharPositions: charsFor('and GHISLAINE'), lineId: 'L', ocr: { clean: true } });
  const box = redaction(sEnd - 1, sEnd + 118); box.lineId = 'L'; box.uppercase = true;
  utbState.boxes.push(left, right, box);
  const events = [];
  PDFHooks.on('redaction:refined', (e) => events.push(e));
  await R.refineRedaction(box);
  assert.deepEqual(box.refineInfo.remnants, [{ text: 'S', side: 'left' }]);
  assert.equal(box.refineInfo.left.token, 'including');
  assert.equal(events.length, 1);
  assert.equal(events[0].boxId, box.id);
  assert.deepEqual(events[0].remnants, [{ text: 'S', side: 'left' }]);
  const includingEnd = left.x + left.baseCharPositions[leftText.indexOf('g')].x + widthPx('g', 12);
  near(box.x, includingEnd + SPACE, 0.01, 'left edge = including + space, i.e. where the S starts');
  near(box.x + box.w, right.x - SPACE, 0.01, 'right edge = and − space');
  // The browser case: OCR's "S" straddles the bar edge, 6 of its 9 px inside.
  reset();
  const box3 = redaction(sEnd - 6, sEnd + 118); box3.lineId = 'L';
  utbState.boxes.push(left, right, box3);
  await R.refineRedaction(box3);
  assert.deepEqual(box3.refineInfo.remnants, [{ text: 'S', side: 'left' }]);
  near(box3.x, includingEnd + SPACE, 0.01, 'straddling sliver: same left edge');
  // A lone capital buried deep inside the bar is under-bar text, not a sliver.
  reset();
  const box4 = redaction(sEnd - 30, sEnd + 118); box4.lineId = 'L';
  utbState.boxes.push(left, right, box4);
  await R.refineRedaction(box4);
  assert.deepEqual(box4.refineInfo.remnants, []);
  // "A" and "I" are words: an article/pronoun touching the bar stays a neighbour.
  reset();
  const art = span({ text: 'A', x: 100, w: widthPx('A', 12), baseCharPositions: charsFor('A'), lineId: 'L' });
  const box2 = redaction(inkEnd(art) + 1, inkEnd(art) + 100); box2.lineId = 'L';
  utbState.boxes.push(art, box2);
  await R.refineRedaction(box2);
  assert.deepEqual(box2.refineInfo.remnants, []);
  assert.equal(box2.refineInfo.left.token, 'A');
});

test('a sliver showing past the ink moves the ink bound with it (EFTA00018586 item 2)', async () => {
  reset();
  // The reader's pens on the page: "including" ends at 228.5, the S of SARAH
  // shows at 232.5 (a space on), the bar's black ink runs 235–357, "and" at 357.
  const inc = 'EPSTEIN, including';
  const incChars = charsFor(inc);
  const incW = incChars[incChars.length - 1].x + incChars[incChars.length - 1].w;
  const left = span({ type: 'ocr', text: inc, x: 228.5 - incW, w: incW, baseCharPositions: incChars, lineId: 'L', ocr: { trusted: true } });
  const s = span({ type: 'ocr', text: 'S', x: 232.5, w: 8.9, baseCharPositions: [{ c: 'S', x: 0, w: 8.9 }], lineId: 'L', ocr: { trusted: true } });
  const right = span({ type: 'ocr', text: 'and GHISLAINE', x: 357, w: widthPx('and GHISLAINE', 12), baseCharPositions: charsFor('and GHISLAINE'), lineId: 'L', ocr: { trusted: true } });
  const box = redaction(235, 357); box.lineId = 'L'; box.ink = { x0: 235, x1: 357 };
  utbState.boxes.push(left, s, right, box);
  await R.refineRedaction(box);
  assert.deepEqual(box.refineInfo.remnants, [{ text: 'S', side: 'left' }]);
  assert.equal(box.refineInfo.left.kind, 'word', 'the S, not the ink, says where the name starts');
  near(box.x, 232.5, 0.01, 'left edge = including + space = the S');
  near(box.x + box.w, 353, 0.01, 'right edge = and − space');
  assert.equal(box.refineInfo.exact, true, 'both edges from reader pens');
  near(box.w, NAME_W, 0.5, 'SARAH KELLEN fits');
});

test('a capitalised token touching the bar is a proper noun, not a fragment', async () => {
  reset();
  const left = span({ text: 'including', x: 100, w: widthPx('including', 12), baseCharPositions: charsFor('including'), lineId: 'L' });
  const right = span({ text: 'Wexner', x: 251, w: widthPx('Wexner', 12), baseCharPositions: charsFor('Wexner'), lineId: 'L' });
  const box = redaction(160, 250); box.lineId = 'L';
  utbState.boxes.push(left, right, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.right.kind, 'word');
  assert.equal(box.refineInfo.right.reason, 'proper-noun');
  near(box.x + box.w, 251 - SPACE, 0.01, 'one space in');
});

test('a whole word a space away is never read as a fragment (FORD → afford)', async () => {
  reset();
  R.setDictionary(['the', 'afford', 'including']);   // "ford" itself absent
  const left = span({ text: 'including', x: 100, w: widthPx('including', 12), baseCharPositions: charsFor('including'), lineId: 'L' });
  const right = span({ text: 'FORD', x: 254, w: widthPx('FORD', 12), baseCharPositions: charsFor('FORD'), lineId: 'L' });
  const box = redaction(160, 250); box.lineId = 'L';   // gap 4 = a space, not ~0 and not w("AF")
  utbState.boxes.push(left, right, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.right.kind, 'word');
  assert.equal(box.refineInfo.right.reason, 'acronym');               // capitals on a mixed row: a word outright

  // On a row set in capitals the capital token is a fragment candidate, and
  // the geometry still turns "afFORD" down: the gap is a space, not "AF".
  reset();
  const capsLeft = span({ text: 'INCLUDING', x: 100, w: widthPx('INCLUDING', 12), baseCharPositions: charsFor('INCLUDING'), lineId: 'L' });
  const capsRight = span({ text: 'FORD', x: 254, w: widthPx('FORD', 12), baseCharPositions: charsFor('FORD'), lineId: 'L' });
  const capsBox = redaction(capsLeft.x + capsLeft.w + 6, 250); capsBox.lineId = 'L';
  utbState.boxes.push(capsLeft, capsRight, capsBox);
  await R.refineRedaction(capsBox);
  assert.equal(capsBox.refineInfo.right.kind, 'word');
  assert.equal(capsBox.refineInfo.right.reason, 'no-fitting-completion');
  await R.loadDictionary();
});

test('left-side fragment: the missing tail sits under the bar', async () => {
  reset();
  await R.setDictionary(fs.readFileSync(path.join(root, 'words.txt'), 'utf8').split('\n'));
  const left = span({ text: 'inclu', x: 100, w: widthPx('inclu', 12), baseCharPositions: charsFor('inclu'), lineId: 'L' });
  const right = span({ text: 'and', x: 400, w: widthPx('and', 12), baseCharPositions: charsFor('and'), lineId: 'L' });
  const box = redaction(inkEnd(left) + 1, 396); box.lineId = 'L';
  utbState.boxes.push(left, right, box);
  await R.refineRedaction(box);
  const L = box.refineInfo.left;
  assert.equal(L.kind, 'fragment');
  assert.equal(L.placement, 'under-bar');
  assert.equal(L.word, R.completions('inclu', 'left')[0]);
  near(box.x, inkEnd(left) + widthPx(L.hidden, 12) + SPACE, 0.01, 'left = fragment + hidden tail + space');
});

test('a fragment reading that would collapse the bar falls back to the word reading', async () => {
  reset();
  const left = span({ text: 'including', x: 100, w: widthPx('including', 12), baseCharPositions: charsFor('including'), lineId: 'L' });
  const x1 = inkEnd(left);
  const box = redaction(x1 - 3, x1 + 13); box.lineId = 'L';       // 16 px bar, left word runs 3 px into it
  const right = span({ text: 'nd', x: x1 + 15, w: widthPx('nd', 12), baseCharPositions: charsFor('nd'), lineId: 'L' });
  utbState.boxes.push(left, right, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.right.kind, 'word');
  assert.equal(box.refineInfo.right.reason, 'collapsed');
  assert.ok(box.w >= 4);
});

test('an unread OCR marker is not a neighbour', async () => {
  reset();
  const left = span({ text: 'including', x: 100, w: widthPx('including', 12), baseCharPositions: charsFor('including'), lineId: 'L' });
  const marker = span({ type: 'ocr', text: '□', x: 260, w: 40, lineId: 'L', ocr: { clean: false, unread: true } });
  const box = redaction(160, 250); box.lineId = 'L';
  utbState.boxes.push(left, marker, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.right, null);
  near(box.x + box.w, 250, 0.01, 'right edge untouched');
});

// one span of 7 px one-glyph words with a gap of each width between them
const row = (ws, adv = 7) => {
  const cps = [];
  let x = 0;
  for (const w of [...ws, null]) {
    cps.push({ c: 'x', x, w: adv });
    x += adv;
    if (w == null) break;
    cps.push({ c: ' ', x, w });
    x += w;
  }
  return [{ baseCharPositions: cps }];
};

test('row space width: natural unless the row is clearly justified', () => {
  assert.equal(R.rowSpaceWidth(row([3.9, 4.1, 2.7]), 4), 4);      // 2.7 = space under the bar, ignored
  near(R.rowSpaceWidth(row([6, 6.2, 5.9]), 4), 6.0333, 0.001, 'justified → the mean of the measured');
  assert.equal(R.rowSpaceWidth([{ baseCharPositions: [] }], 4), 4);
  // one gap alone after a mark: twice or three times the natural space is that many spaces (`Name:  R…`), anything else a stretch
  const after = (mark, w) => { const [s] = row([w]), k = s.baseCharPositions.findIndex((cp) => cp.c === ' '); s.baseCharPositions[k - 1].c = mark; return [s]; };
  assert.equal(R.rowSpaceWidth(after(':', 8.1), 4), 4);
  assert.equal(R.rowSpaceWidth(after('.', 12), 4), 4);
  near(R.rowSpaceWidth(after(':', 6), 4), 6, 0.001);
  near(R.rowSpaceWidth(row([8, 8.1]), 4), 8.05, 0.001, 'two such gaps are a line stretched that far');
  // after a word it is a stretch too: a line of a narrow column, `with [Karen Vance] and` (found by Carbon)
  near(R.rowSpaceWidth(row([8.1]), 4), 8.1, 0.001);
  // a gap of more than four spaces is a tab or the next column: of 27.6 px one put the name 24 px off its place
  assert.equal(R.rowSpaceWidth(row([27.6]), 4), 4); near(R.rowSpaceWidth(row([6, 27.6, 6.2, 30]), 4), 6.1, 0.001, 'the others say how far the row is stretched');
  assert.equal(R.rowSpaceWidth(row([27.6, 40]), 4), 4, 'two columns'); near(R.rowSpaceWidth(row([6, 27.6, 27.7]), 4), 6, 0.001);
  // where all of them are as wide, the line is stretched that far: `Met with (Karen Vance) on` in a very narrow column (found by Carbon)
  near(R.rowSpaceWidth(row([16.8, 16.9, 16.7]), 4), 16.8, 0.001);
  near(R.rowSpaceWidth(row([19.6, 36.3, 19.5]), 4), 19.55, 0.001, 'two agree, and the third ends at a letter the bar left standing');
});

test('row space: how far off it can be', () => {
  // nothing measured, or gaps that say the font's own space: known. A stretched row: the snaps over its gaps. Between the two: what the gaps say
  assert.deepEqual({ ...R.rowSpace([{ baseCharPositions: [] }], 4) }, { width: 4, err: 0 });
  near(R.rowSpace(row([4, 4, 4, 4]), 4).err, 0, 0.001);
  near(R.rowSpace(row([6, 6.2, 5.9]), 4).err, 0.25 / 3, 0.001);
  const between = R.rowSpace(row([4.05, 4.1]), 4); assert.equal(between.width, 4); near(between.err, 0.075, 0.001, 'a stretch too small to be sure of');
  assert.deepEqual({ ...R.rowSpace(row([4, 8]), 4) }, { width: 4, err: 0.25 }, 'two gaps far apart say nothing');
});

test('row space width: a letter in doubt whose place is known still opens a gap that counts', () => {
  // `From: J` with three pixels of the J open: it may be another letter, but nothing else begins there
  const doubt = (more) => { const [s] = row([4.8, 5.2, 5]), cps = s.baseCharPositions, k = cps.findIndex((cp) => cp.c === ' ') + 1; cps[k] = { ...cps[k], unproven: true, ...more }; return [s]; };
  near(R.rowSpaceWidth(row([4.8, 5.2, 5]), 4), 5, 0.001);
  near(R.rowSpaceWidth(doubt({}), 4), 5, 0.001, 'only the last gap: those round the letter do not count');
  const place = R.rowSpace(doubt({ stands: true }), 4), none = R.rowSpace(doubt({}), 4); near(place.width, 4.9, 0.001, 'the gap before it and the last'); assert.ok(place.err < none.err, 'and so the space is better known');
});

test('row space width: gaps measured start to start, so the pens\' ¼-px snaps cancel', () => {
  // a line of 7.416 px monospace cells, every pen snapped to the ¼-px lattice: end to
  // start the gaps read 7.33 or 7.58 (their mean 0.1 px wide); start to start they are the cells
  const pitch = 7.416, snap = (x) => Math.round(x * 4) / 4;
  const cells = 'xx xxxx xxxx xx xxxxx x xxx xxx xxxx';
  const mono = [{ baseCharPositions: [...cells].map((c, k) => ({ c, x: snap(k * pitch), w: pitch })) }];
  assert.equal(R.rowSpaceWidth(mono, pitch), pitch, 'a monospace line is not stretched');
  // a Times line stretched 0.3 px a space: 4.3 px gaps, pens snapped
  let x = 0;
  const cps = [];
  for (let k = 0; k < 12; k++) {
    for (let g = 0; g < 4; g++) { cps.push({ c: 'e', x: snap(x), w: 7.1 }); x += 7.1; }
    if (k < 11) { cps.push({ c: ' ', x: snap(x), w: 4.3 }); x += 4.3; }
  }
  near(R.rowSpaceWidth([{ baseCharPositions: cps }], 4), 4.3, 0.03, 'a 0.3 px stretch is a stretch');
  // one gap read as nine spaces (a tab) is one gap among the row's
  const tab = [{ baseCharPositions: [{ c: 'x', x: 0, w: 7 }, ...Array.from({ length: 9 }, (_, k) => ({ c: ' ', x: 7 + k * 4.4, w: 4.4 })), { c: 'y', x: 46.6, w: 7 }] }];
  assert.equal(R.rowSpaceWidth([...row([4, 4, 4.25, 3.75]), ...tab], 4), 4);
});

test('row space width: the hole under a bar is no word gap', () => {
  // Astra's case of 31 December 2026: `m` under the bar, nine spaces, and the line goes on
  const word = (c, x, n) => Array.from({ length: n }, (_, k) => ({ c, x: x + 7 * k, w: 7 })), blanks = (x, n, w) => Array.from({ length: n }, (_, k) => ({ c: ' ', x: x + k * w, w }));
  const span = { type: 'ocr', page: 1, x: 129.5, y: 270, w: 220, h: 18, baseCharPositions: [...word('m', 0, 1), ...blanks(7, 9, 4.23), ...word('a', 45.07, 4), ...blanks(73.07, 1, 4.1), ...word('b', 77.17, 4), ...blanks(105.17, 1, 4), ...word('c', 109.17, 3)] };
  const bar = { type: 'redaction', page: 1, x: 129.5, y: 271, w: 46.5, h: 20, ink: { x0: 129, x1: 174 } }, had = utbState.boxes;
  try {
    utbState.boxes = [bar, span];
    assert.equal(R.rowSpaceWidth([span], 4), 4);
    // a bar that leaves the tops of the letters open, or their feet, covers the hole as well
    for (const part of [{ y: 280, h: 12 }, { y: 268, h: 9 }]) { utbState.boxes = [{ ...bar, ...part }, span]; assert.equal(R.rowSpaceWidth([span], 4), 4, JSON.stringify(part)); }
    // on another page, or on the next line, which it reaches over by a pixel or two, the same bar says nothing about this gap
    utbState.boxes = [{ ...bar, page: 2 }, { ...bar, y: 286 }, span];
    near(R.rowSpaceWidth([span], 4), 4.11, 0.01, 'a gap like any other');
  } finally { utbState.boxes = had; }
});

test('refineAllRedactions skips the selected box and re-measures once', async () => {
  reset();
  const mkRow = (y, lineId) => {
    const left = span({ text: 'including', x: 100, y, w: widthPx('including', 12), baseCharPositions: charsFor('including'), lineId });
    const right = span({ text: 'and', x: 260, y, w: widthPx('and', 12), baseCharPositions: charsFor('and'), lineId });
    const box = redaction(150, 258, y); box.lineId = lineId;
    utbState.boxes.push(left, right, box);
    return box;
  };
  const a = mkRow(0, 'A');
  const b = mkRow(100, 'B');
  utbState.selectedId = b.id;
  const before = widthsRecalcs;
  await R.refineAllRedactions();
  assert.ok(a.refined, 'unselected box refined');
  assert.ok(!b.refined, 'selected box untouched');
  assert.equal(widthsRecalcs, before + 1);
  await R.refineAllRedactions();
  assert.equal(widthsRecalcs, before + 1, 'no change → no re-measure');
});

// ── Run ────────────────────────────────────────────────────
let failed = 0;
// ── The ink bounds the hidden text ──────────────────────────
test('a neighbour a tab stop away does not pull the bar off its ink', async () => {
  // "From:<tab>[box]" — the colon is spaced, but nothing was written across
  // the tab: the black ink says where the hidden name starts (EFTA00173953,
  // where the stretched bar let a 24-letter name fit a 95 px box)
  reset();
  const label = span({ text: 'From:', x: 95, w: widthPx('From:', 12), baseCharPositions: charsFor('From:'), lineId: 'L' });
  const box = redaction(201, 296); box.lineId = 'L'; box.ink = { x0: 201, x1: 296 };
  utbState.boxes.push(label, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.left.kind, 'ink');
  assert.equal(box.refineInfo.left.reason, 'gap');
  assert.ok(box.refineInfo.left.gap > 50, 'the gap to the colon is the tab');
  near(box.x, 201, 0.01, 'the bar starts at its ink');
  near(box.x + box.w, 296, 0.01, 'and ends there');
  assert.equal(box.refineInfo.exact, false);
});

test('a neighbour a space away still places the edge, within the ink\'s rim', async () => {
  reset();
  const label = span({ text: 'From:', x: 95, w: widthPx('From:', 12), baseCharPositions: charsFor('From:'), lineId: 'L' });
  const x1 = inkEnd(label);
  // the detector's edge sits 1.5 px inside the true box edge (its rim)
  const box = redaction(x1 + SPACE + 1.5, x1 + 120); box.lineId = 'L'; box.ink = { x0: x1 + SPACE + 1.5, x1: x1 + 120 };
  utbState.boxes.push(label, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.left.kind, 'punct');
  near(box.x, x1 + SPACE, 0.05, 'the colon plus a space places the edge');
});

test('a bar drawn by hand has no ink to hold it: the neighbour places the edge as before', async () => {
  reset();
  const label = span({ text: 'From:', x: 95, w: widthPx('From:', 12), baseCharPositions: charsFor('From:'), lineId: 'L' });
  const box = redaction(201, 296); box.lineId = 'L';
  utbState.boxes.push(label, box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.left.kind, 'punct');
  near(box.x, inkEnd(label) + SPACE, 0.05);
});

test('a bar whose ink reaches the text column\'s edge is noted as running to the margin', async () => {
  reset();
  const above = span({ text: 'a line that runs to the column edge', x: 96, w: widthPx('a line that runs to the column edge', 12), baseCharPositions: charsFor('a line that runs to the column edge'), lineId: 'A', y: 60 });
  const before = span({ text: 'Name:', x: 96, w: widthPx('Name:', 12), baseCharPositions: charsFor('Name:'), lineId: 'L' });
  utbState.boxes.push(above, before);
  const col = R.columnEdges(before.page);                            // where the longer line ends
  const x0 = inkEnd(before) + SPACE;
  const box = redaction(x0, col.x1); box.lineId = 'L'; box.ink = { x0, x1: col.x1 };
  utbState.boxes.push(box);
  await R.refineRedaction(box);
  assert.deepEqual(box.refineInfo.margin, { left: false, right: true });
  assert.equal(box.refineInfo.right, null);
  assert.equal(box.refineInfo.exact, false);
});

test('the text column is where lines agree, not where a stamp in the margin reaches', () => {
  reset();
  const line = (text, x, y) => span({ text, x, w: widthPx(text, 12), baseCharPositions: charsFor(text), lineId: `L${y}`, y });
  // a ragged column: no two lines end together, and the stamp's end stands alone a word past the longest
  const body = ['one line of the body text here', 'another line of the body text', 'a third line of the body text', 'a fourth'];
  const rows = body.map((t, i) => line(t, 96, 60 + 18 * i));
  const stamp = line('EFTA00173953', 700, 1000);                       // the Bates number, past the column
  utbState.boxes.push(...rows, stamp);
  const col = R.columnEdges(rows[0].page);
  const ends = rows.map((r) => inkEnd(r));
  assert.ok(col.x1 <= Math.max(...ends) + 0.01 && col.x1 >= Math.min(...ends) - 0.01, `column edge ${col.x1} is where the body lines end, not the stamp at ${inkEnd(stamp)}`);
  near(col.x0, 96, 0.01);
});


test('a bar that left the model while its edges were measured is neither moved nor drawn', async () => {
  // another document opened during the pass (the core reset the boxes): the
  // old document's bar was moved and drawn onto the new document's page 1
  reset();
  const left = span({ text: 'Dr', x: 100, w: widthPx('Dr', 12), baseCharPositions: charsFor('Dr'), lineId: 'L' });
  const x0 = 100 + widthPx('Dr', 12) + 1;
  const right = span({ text: 'said', x: x0 + 80 + SPACE, w: widthPx('said', 12), baseCharPositions: charsFor('said'), lineId: 'L' });
  const box = redaction(x0, x0 + 80); box.lineId = 'L';
  utbState.boxes.push(left, right, box);
  const before = { x: box.x, w: box.w };
  rendered.length = 0;
  const pass = R.refineRedaction(box);
  utbState.boxes = [];                   // the next document
  assert.equal(await pass, false);
  assert.deepEqual({ x: box.x, w: box.w }, before);
  assert.deepEqual(rendered, []);
  assert.equal(box.refineInfo, undefined);
});

test('multilingual quotes and language hooks: both English “word” and German „Wort“ / «Wort» / ‹Wort› bind cleanly', () => {
  // English curly quotes: “NAME” flush when opening/closing the bar, spaced when glued to a neighbor word
  assert.equal(R.punctBindsToward('“', 'left'), true);
  assert.equal(R.punctBindsToward('”', 'right'), true);
  assert.equal(R.punctBindsToward('“example”', 'left'), false);
  assert.equal(R.punctBindsToward('“and', 'right'), false);

  // German low-9 + high-6 quotes: „NAME“ flush around the bar, „Beispiel“ NAME spaced!
  assert.equal(R.punctBindsToward('„', 'left'), true);
  assert.equal(R.punctBindsToward('“', 'right'), true);
  assert.equal(R.punctBindsToward('“,', 'right'), true);
  assert.equal(R.punctBindsToward('„Beispiel“', 'left'), false);

  // Swiss/French guillemets «…» and ‹…›
  assert.equal(R.punctBindsToward('«', 'left'), true);
  assert.equal(R.punctBindsToward('»', 'right'), true);
  assert.equal(R.punctBindsToward('‹', 'left'), true);
  assert.equal(R.punctBindsToward('›', 'right'), true);

  // Language hooks: addWords and addAbbreviations
  R.addWords(['bundesamt', 'verfügung']);
  assert.equal(R.isWord('Bundesamt'), true);
  assert.equal(R.isWord('Verfügung'), true);

  assert.equal(R.isSentenceEnd('z.Hd.'), true);
  R.addAbbreviations(['z.Hd.', 'lic.', 'iur.']);
  assert.equal(R.isSentenceEnd('z.Hd.'), false);
  assert.equal(R.isSentenceEnd('lic.'), false);
  assert.equal(R.isSentenceEnd('iur.'), false);
});

// ── The black counts the spaces beside it ───────────────────
test('a mark the black stops well short of has a space before it', () => {
  const at = (edge, ink, over = {}) => R.spacesByInk({ ink }, { kind: 'punct', reason: 'abuts', edge, space: 0, rowSpace: SPACE, ...over }, 'right');
  // "thanks, [Lesley] :)": the colon binds left, yet the black ends 1.75 px before it
  const e = at(200, { x0: 100, x1: 198.25 });
  assert.deepEqual([e.edge, e.space, e.spaces, e.reason, e.unsure], [200 - SPACE, SPACE, 1, 'one-more-space', false]);
  // "[Name], and": the detector's edge may sit a pixel and a half inside the box
  assert.equal(at(200, { x0: 100, x1: 198.5 }).edge, 200);
  // further off than a space there is a tab stop, not a space: inkBounds decides
  assert.equal(at(200, { x0: 100, x1: 190 }).edge, 200);
  // a sliver of the name past the black, a bar drawn by hand, a fragment: no say
  const abuts = { kind: 'punct', edge: 200, space: 0, rowSpace: SPACE };
  assert.equal(R.spacesByInk({ ink: { x0: 100, x1: 198 } }, abuts, 'right', { left: null, right: 199 }), abuts);
  assert.equal(R.spacesByInk({}, abuts, 'right'), abuts);
  const fragment = { ...abuts, kind: 'fragment' };
  assert.equal(R.spacesByInk({ ink: { x0: 100, x1: 198 } }, fragment, 'right'), fragment);
});

test('a second space between words is a guess (a swallowed comma is as wide); two after a sentence give way to the black', () => {
  const word = { kind: 'word', edge: 100, space: SPACE };
  const two = R.spacesByInk({ ink: { x0: 102, x1: 180 } }, word, 'left');
  assert.deepEqual([two.edge, two.spaces, two.unsure], [100 + SPACE, 2, true]);
  // "addressee.  [It is]" by the page's rule, but the black covers the second space
  const sentence = { kind: 'punct', reason: 'spaced', edge: 108, space: SPACE, spaces: 2 };
  const one = R.spacesByInk({ ink: { x0: 103.2, x1: 180 } }, sentence, 'left');
  assert.deepEqual([one.edge, one.spaces, one.unsure], [108 - SPACE, 1, false]);
  assert.equal(R.spacesByInk({ ink: { x0: 107.4, x1: 180 } }, sentence, 'left'), sentence);
});

test('a guessed second space is never exact; a space before a mark is', async () => {
  const row = async (rightText, gap, inkGap) => {
    reset();
    const ocr = { clean: true, trusted: true, font: 'times16' };
    const left = span({ type: 'ocr', ocr, text: 'with', x: 100, w: widthPx('with', 12), baseCharPositions: charsFor('with'), lineId: 'L' });
    const x0 = inkEnd(left) + SPACE, x1 = x0 + 60;
    const right = span({ type: 'ocr', ocr, text: rightText, x: x1 + gap, w: widthPx(rightText, 12), baseCharPositions: charsFor(rightText), lineId: 'L' });
    const box = redaction(x0, x1 + inkGap); box.lineId = 'L'; box.ink = { x0, x1: x1 + inkGap };
    utbState.boxes.push(left, right, box);
    await R.refineRedaction(box);
    near(box.x + box.w, x1, 0.01, 'the edge is the text\'s');
    return box.refineInfo.exact;
  };
  assert.equal(await row('equipment', 2 * SPACE, 2), false);
  assert.equal(await row(':)', SPACE, 2), true);
});

// ── A reader's solved anchors ───────────────────────────────
test('the neighbours\' solved ends are the anchors, once their producer\'s law is learned', async () => {
  reset();
  const ocr = { clean: true, trusted: true, font: 'times16' };
  const mk = (text, x, page = 1) => span({ type: 'ocr', ocr, page, text, x, w: widthPx(text, 12), baseCharPositions: charsFor(text), lineId: 'L' });
  const left = mk('with', 100), right = mk('today', 220), other = mk('with', 100, 2);
  const box = redaction(133, 214), far = { ...redaction(133, 214), page: 2 };
  box.lineId = far.lineId = 'L';
  utbState.boxes.push(left, right, box, other, far);
  await R.refineRedaction(box); await R.refineRedaction(far);
  const x = box.x, w = box.w;
  assert.equal(box.refineInfo.slack, undefined);
  const measured = [];
  globalThis.calculateWidthsForRedaction = async (id) => measured.push(id);
  globalThis.ocrWordPens = (s, x0, x1) => ({ x0: x0 + 0.1, x1: x1 + 0.1, slack: 0.05 });
  try {
    PDFHooks.emit('producer:learned', { page: 1 });
    await new Promise((r) => setTimeout(r, 400));
    near(box.x, x + 0.1, 1e-6, 'left anchor'); near(box.x + box.w, x + w + 0.1, 1e-6, 'right anchor');
    near(box.refineInfo.slack, 0.1, 1e-9, 'what the two leave open');
    assert.deepEqual(measured, [box.id], 'only that page\'s bars are measured again');
  } finally { delete globalThis.ocrWordPens; delete globalThis.calculateWidthsForRedaction; }
});

test('a bar that opens its line starts where the page\'s lines start, when a reader knows that place', async () => {
  reset();
  const ocr = { clean: true, trusted: true, font: 'times16' };
  const right = span({ type: 'ocr', ocr, text: 'today', x: 220, w: widthPx('today', 12), baseCharPositions: charsFor('today'), lineId: 'L' });
  const mk = () => { const b = redaction(131, 218); b.lineId = 'L'; b.ink = { x0: 131, x1: 218 }; b.sizePt = 12; return b; };   // the black reaches the space before "today"

  let box = mk();
  utbState.boxes.push(right, box);
  // no reader that knows it: the left edge is the black's, and the bar is not exact
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.left, null); assert.equal(box.refineInfo.exact, false); assert.equal(box.x, 131);
  const asked = [];
  globalThis.ocrStartColumn = (b, reach) => { asked.push(reach); return { x: 133.4, slack: 0.004, lines: 7 }; };
  globalThis.ocrWordPens = (s, x0, x1) => ({ x0, x1, slack: 0.05 });
  try {
    reset(); box = mk(); utbState.boxes.push(right, box);
    await R.refineRedaction(box);
    const i = box.refineInfo;
    assert.equal(i.left.kind, 'column'); assert.equal(i.left.lines, 7); assert.equal(i.exact, true);
    near(box.x, 133.4, 1e-9, 'the text starts at the lines\' start'); near(i.slack, 0.054, 1e-9, 'what the lines and the word after it leave open');
    assert.equal(i.margin.left, false, 'it does not run to the margin: it starts at it');
    near(asked[0], 4, 1e-9, 'how far inside the black the text may start, while no padding has been seen');
    // … and what the document's bars between two pens show of it, once six sides have: the widest and a pixel and a half
    const seen = (l, r) => { const b = redaction(300, 360, 40); b.ink = { x0: 300 - l, x1: 360 + r };
      b.refineInfo = { exact: true, x: b.x, w: b.w, left: { kind: 'word', space: 4 }, right: { kind: 'word', space: 4 } }; return b; };
    reset(); box = mk(); utbState.boxes.push(right, box, seen(1, 2.2), seen(0.5, 1.1), seen(2.9, 0.2));
    await R.refineRedaction(box);
    near(asked[asked.length - 1], 2.9 + 1.5, 1e-9, 'the reach is the padding seen');
    // no such place in reach: as before
    globalThis.ocrStartColumn = () => null;
    reset(); box = mk(); utbState.boxes.push(right, box);
    await R.refineRedaction(box);
    assert.equal(box.refineInfo.left, null); assert.equal(box.refineInfo.exact, false);
    // a bar behind another bar is not at the line's start
    globalThis.ocrStartColumn = () => ({ x: 133.4, slack: 0.004, lines: 7 });
    reset(); box = mk(); const sib = redaction(60, 120); sib.lineId = 'L';
    utbState.boxes.push(right, sib, box);
    await R.refineRedaction(box);
    assert.equal(box.refineInfo.left, null, 'its left side is the other bar\'s');
  } finally { delete globalThis.ocrStartColumn; delete globalThis.ocrWordPens; }
});

test('a letter that shows past the black and was not told: the bar reaches out to it, or has no edge there', async () => {
  // EFTA00892666: `only O███ again`, an arc of the O left of the black. The reader names no letter from it (`tips`)
  const mk = (text, x, tips) => span({ type: 'ocr', ocr: { clean: true, trusted: true, ...(tips ? { tips } : {}) }, text, x, w: widthPx(text, 12), baseCharPositions: charsFor(text), lineId: 'L' });
  const run = async (tips, x0 = 135, x1 = 200) => {
    reset();
    const box = { ...redaction(x0, x1), ink: { x0, x1 }, lineId: 'L' };
    utbState.boxes.push(mk('only', 100, tips), mk('again', 203, tips), box);
    await R.refineRedaction(box);
    return { i: box.refineInfo, x: box.x, x1: box.x + box.w };
  };
  const end = 100 + widthPx('only', 12), bare = await run(null);
  assert.deepEqual([bare.i.left.reason, bare.i.exact], ['one-more-space', false], 'nothing says that ink shows there');
  // the ink stands where the text begins a space after the word: the space is that one, and the edge a pen
  const told = await run([[end + SPACE + 0.4, 135]]);
  assert.deepEqual([told.i.left.kind, told.i.left.spaces ?? 1, told.i.exact], ['word', 1, true]);
  near(told.x, end + SPACE, 0.01, 'one space after the word');
  // ink further out than that: whose it is and where it ends is not known
  const far = await run([[199, 205]], 131);
  assert.deepEqual([far.i.right.kind, far.i.right.reason, far.i.exact], ['ink', 'tip', false]);
  near(far.x1, 205, 0.01, 'the edge is where that ink ends');
  // ink elsewhere on the line is another bar's
  assert.deepEqual((await run([[300, 302]])).i.left.reason, 'one-more-space');
});

test('between two bars, `[A], [B]`, what shows of B is not the end of A', async () => {
  // half a comma is in doubt, so the bar ends where its black does, or where its own text shows past it
  const run = async (tips) => {
    reset();
    const box = { ...redaction(130, 180), ink: { x0: 130, x1: 180 }, lineId: 'L' }, next = { ...redaction(189, 240), ink: { x0: 189, x1: 240 }, lineId: 'L' }, at = 178.5;
    const comma = span({ type: 'ocr', ocr: { clean: true, trusted: true, ...(tips ? { tips } : {}) }, text: ',', x: at, w: widthPx(',', 12), baseCharPositions: charsFor(',').map((c) => ({ ...c, unproven: true })), lineId: 'L' });
    utbState.boxes.push(span({ type: 'ocr', ocr: { clean: true, trusted: true }, text: 'with', x: 130 - SPACE - widthPx('with', 12), w: widthPx('with', 12), baseCharPositions: charsFor('with'), lineId: 'L' }), comma, next, box);
    await R.refineRedaction(box);
    return box.x + box.w;
  };
  const alone = await run(null);
  near(alone, 180, 0.01, 'the end of the black');
  near(await run([[186, 189]]), alone, 0.01, 'the first letter of B shows left of its black');
  near(await run([[180, 183]]), 183, 0.01, 'the last letter of A shows right of its own');
});

test('between two bars, `[A], [B]`, a comma that A covers by more than half is still what stands before B', async () => {
  const run = async (unproven, end = 181) => {
    reset();
    const one = { ...redaction(130, end), ink: { x0: 130, x1: end }, lineId: 'L' }, box = { ...redaction(187, 240), ink: { x0: 187, x1: 240 }, lineId: 'L' }, at = 178.5;
    const comma = span({ type: 'ocr', ocr: { clean: true, trusted: true }, text: ',', x: at, w: widthPx(',', 12), baseCharPositions: charsFor(',').map((c) => ({ ...c, ...(unproven ? { unproven } : {}) })), lineId: 'L' });
    utbState.boxes.push(comma, one, box);
    await R.refineRedaction(box);
    return box.refineInfo.left && `${box.refineInfo.left.kind}/${box.refineInfo.left.reason}`;
  };
  assert.equal(await run(false), 'punct/spaced');
  assert.equal(await run(true), 'ink/unproven', 'in doubt it gives no edge, but it is there');
  assert.equal(await run(false, 185), null, 'covered whole it is A\'s');
});

test('words in two faces beside the bar: the width is never exact; after a label it is', async () => {
  const mk = (text, x, more = {}, tol = 0) => span({ type: 'ocr', ocr: { clean: true, trusted: true, tol }, text, x, w: widthPx(text, 12), baseCharPositions: charsFor(text), lineId: 'L', ...more });
  const run = async (left, more, tol) => {
    reset();
    const x0 = 100 + widthPx(left, 12) + SPACE, box = { ...redaction(x0, 200), ink: { x0, x1: 200 }, lineId: 'L' };
    utbState.boxes.push(mk(left, 100, more, tol), mk('to', 204), box);
    await R.refineRedaction(box);
    return box.refineInfo;
  };
  assert.deepEqual([(await run('from')).exact, (await run('from')).twoFaces], [true, undefined]);
  for (const more of [{ bold: true }, { italic: true }, { fontFamily: 'Calibri' }, { sizePt: 11 }]) {
    const i = await run('from', more);
    assert.deepEqual([i.exact, i.twoFaces], [false, true], JSON.stringify(more));
  }
  const label = await run('From:', { bold: true });
  assert.deepEqual([label.exact, label.twoFaces], [true, undefined]);
  // and the tolerance its letters were read at is handed on
  assert.deepEqual([(await run('from', {}, 2)).readTol, (await run('from')).readTol], [2, undefined]);
});

test('an exact line beside tolerant ones: the bar is measured from its letters, as on a page of exact lines', async () => {
  const mk = (text, x, y, lineId, tol) => span({ type: 'ocr', ocr: { clean: true, trusted: true, font: 'times16', tol }, text, x, y, w: widthPx(text, 12), baseCharPositions: charsFor(text), lineId });
  const run = async (own, other) => {
    reset();
    const box = redaction(133, 214); box.lineId = 'L';
    utbState.boxes.push(mk('with', 100, 0, 'L', own), mk('today', 220, 0, 'L', own), box, mk('elsewhere', 100, 400, 'M', other));
    await R.refineRedaction(box);
    const { source, exact, x, w } = box.refineInfo;
    return { source, exact, x, w };
  };
  const plain = await run(0, 0);
  assert.equal(plain.source, 'ocr');
  assert.deepEqual(await run(0, 2), plain);
  // a certified line at ±2 gives its pens as it did when the whole page was read so: they are on the lattice, whatever the bytes are
  assert.deepEqual(await run(2, 0), plain);
});

test('a line read in part: a bar goes by the stretches that touch it, and behind a bullet by the lines\' start', async () => {
  // `▪  [bar] today [bar] g□i`: the reader could not name the bullet, nor a letter behind the second bar
  const seg = (text, x, ocr) => span({ type: 'ocr', ocr: { clean: false, font: 'times16', ...ocr }, text, x, w: widthPx(text, 12), baseCharPositions: charsFor(text), lineId: 'L' });
  const parts = (bullet = true) => [seg('□', 100, { trusted: false, ...(bullet ? { bullet: true } : {}) }), seg('today', 220, { trusted: true }), seg('g□i', 340, { trusted: false })];
  const bar = (x0, x1) => { const b = redaction(x0, x1); b.lineId = 'L'; b.ink = { x0, x1 }; b.sizePt = 12; return b; };
  globalThis.ocrStartColumn = () => ({ x: 133.4, slack: 0.004, lines: 7 });
  globalThis.ocrWordPens = (s, x0, x1) => ({ x0, x1, slack: 0.05 });
  try {
    reset(); let first = bar(131, 218), second = bar(256, 337);
    utbState.boxes.push(...parts(), first, second);
    await R.refineRedaction(first);
    assert.equal(first.refineInfo.source, 'ocr', 'the bullet and what is behind the other bar say nothing against it');
    assert.equal(first.refineInfo.left.kind, 'column'); assert.equal(first.refineInfo.exact, true);
    near(first.x, 133.4, 1e-9, 'the text starts at the lines\' start');
    await R.refineRedaction(second);
    assert.notEqual(second.refineInfo.source, 'ocr', 'the stretch beside this one is in doubt');
    assert.notEqual(second.refineInfo.exact, true);
    // an unread mark that is no bullet is a neighbour in doubt
    reset(); first = bar(131, 218);
    utbState.boxes.push(...parts(false), first);
    await R.refineRedaction(first);
    assert.notEqual(first.refineInfo.source, 'ocr');
  } finally { delete globalThis.ocrStartColumn; delete globalThis.ocrWordPens; }
});

test('a bar alone on its line that opens the page\'s column: its left edge is the lines\' start, the right one stays the black\'s', async () => {
  reset();
  const mk = () => { const b = redaction(131, 218); b.ink = { x0: 131, x1: 218 }; b.sizePt = 12; return b; };
  let box = mk();
  utbState.boxes.push(box);
  await R.refineRedaction(box);
  assert.equal(box.refineInfo.left, null); assert.equal(box.x, 131);
  globalThis.ocrStartColumn = () => ({ x: 133.4, slack: 0.004, lines: 7 });
  try {
    reset(); box = mk(); utbState.boxes.push(box);
    assert.equal(await R.refineRedaction(box), true);
    const i = box.refineInfo;
    assert.equal(i.left.kind, 'column'); assert.equal(i.right, null); assert.equal(i.lone, true);
    assert.equal(i.exact, false, 'one point is no width'); assert.equal(i.slack, undefined);
    near(box.x, 133.4, 1e-9); near(box.x + box.w, 218, 1e-9, 'the right edge is where the black ends');
    assert.equal(i.margin.left, false);
    // again: nothing moves; a bar the user moved since is left alone
    assert.equal(await R.refineRedaction(box), false);
    box.x = 140; box.w = 70;
    await R.refineRedaction(box);
    assert.equal(box.x, 140);
    // another bar before it on the row: it does not open the line
    reset(); box = mk(); const before = redaction(60, 120); utbState.boxes.push(before, box);
    await R.refineRedaction(box);
    assert.equal(box.refineInfo.left, null);
  } finally { delete globalThis.ocrStartColumn; }
});

for (const t of tests) {
  try {
    await t.fn();
    console.log(`  ok   ${t.name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${t.name}\n       ${e.message.split('\n').join('\n       ')}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
