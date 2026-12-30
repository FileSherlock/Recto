// matching.test.mjs — the matcher under Node with the viewer's globals
// stubbed: which names fit a bar (pixel tolerance vs the pen-exact lattice a
// refiner can vouch for), the loose fallback, how page-pixel verdicts from an
// optional hypothesis tester rank the list, two bars read as one name, the
// formats (their parts, optional groups and choices, and what the pill
// editor does to them), the lists and filters the names come from, and what
// the ℹ card says of the entries behind a name. Run directly
// (`node tests/plugins/redaction_matching/matching.test.mjs`) or with the
// whole suite (`node --test "tests/**/*.test.mjs"`).
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..', 'web', 'plugins', 'redaction_matching');   // the plugin's folder
// Skipped when the plugin is not installed (its folder dragged out of Recto), like every plugin's suite.
if (!fs.existsSync(path.join(root, 'api.js'))) { console.log('# skip: redaction_matching is not installed'); process.exit(0); }

// ── Viewer globals (api.js touches these at load) ──────────
globalThis.window = globalThis;
const listeners = {};                  // what the page's own events reach, by type
globalThis.document = {
  getElementById: () => null,          // no panel: every render bails out
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
  fonts: { ready: Promise.resolve() },
};
globalThis.state = {};
globalThis.els = {};
globalThis.utbState = {
  boxes: [], selectedId: null, editingId: null,
  getBox(id) { return this.boxes.find((b) => b.id === id); },
};
// the bus records its handlers, so a test can announce another document
const hooks = {};
globalThis.PDFHooks = { on(ev, fn) { (hooks[ev] ||= []).push(fn); }, emit(ev, d) { for (const fn of hooks[ev] || []) fn(d); } };
globalThis.GEO = { docScale: () => 100 * 96 / 72, docPxPerPt: () => 96 / 72, docPtToPx: (pt) => pt * 96 / 72 };
// The shaper (text_tool's Shaping.widths): a fixed width per string.
const HB = { Ada: 30.0, Bob: 40.0, 'Cy Dee': 50.0 };
globalThis.assetURL = (p) => p;
globalThis.Shaping = { widths: async (body) => ({ results: body.strings.map((s) => ({ width: HB[s] ?? 0 })) }) };
// The engine (engine.wasm, beside api.js) is fetched as the page fetches it; no list is.
globalThis.fetch = async (url) => (/\.wasm$/.test(url)
  ? { ok: true, arrayBuffer: async () => fs.readFileSync(path.join(root, path.basename(String(url)))) }
  : { ok: false, status: 404 });

vm.runInThisContext(fs.readFileSync(path.join(root, 'api.js'), 'utf8'));
assert.ok(await rmEngineReady, 'the matching engine loads');
for (const fn of ['getBoxMatchInfo', 'getBoxMatches', 'effectiveTolerance', 'scoreMatches', 'shownMatch', 'matchesLetterFilter',
                  'linkFor', 'halfStrings', 'setBoxMatch', 'cycleBoxMatch', 'fitRange', 'seenPadding', 'rmGrade', 'rmEdgeText', 'rmMeasureText', 'rmHowHtml', 'parseNamePattern', 'nameFromPattern',
                  'namesOfPattern', 'patternOfNameTree', 'makeNames', 'setNameList', 'calculateWidthsForRedaction']) {
  assert.equal(typeof globalThis[fn], 'function', `${fn} is a global`);
}

const person = (first, last, extra = {}) => ({
  first: [first].flat().filter(Boolean), last: [last].flat().filter(Boolean),
  prefix: null, nickname: null, suffix: null, ...extra,
});
// Fill the lists with no bar on the page, so nothing is measured behind a test's back.
function useNames(people, yours = []) {
  utbState.boxes = [];
  state.hiddenEntries.clear();
  state.customCandidates = [...yours];
  setNameList('people', people);
  setNameList('yours');
}

// A bar whose measured width is 120.5 px, with a candidate pool measured by
// the shaper: two names tie to the font unit, one is 0.8 px off, one is far.
const WIDTHS = { 'Sarah Kellen': 120.4375, 'Justin Nelson': 120.4453, 'Nicki Haskell': 121.32, 'Woody Allen': 117.0 };
const WIDTH_PEOPLE = Object.keys(WIDTHS).map(n => person(...n.split(' ')));
let n = 0;
const bar = (over = {}) => ({
  id: `r${++n}`, type: 'redaction', page: 1, x: 319.5, w: 120.5, y: 0, h: 20, tolerance: 3,
  widths: { ...WIDTHS }, ...over,
});
const exactInfo = (box) => ({ exact: true, source: 'ocr', x: box.x, w: box.w, left: {}, right: {}, remnants: [] });

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('pixel tolerance: everything within the field, closest first', () => {
  useNames(WIDTH_PEOPLE);
  const box = bar();
  box.refineInfo = { ...exactInfo(box), exact: false, source: 'embedded', left: { kind: 'word' }, right: { kind: 'word' } };
  const info = getBoxMatchInfo(box);
  assert.deepEqual(info.matches, ['Justin Nelson', 'Sarah Kellen', 'Nicki Haskell']);
  assert.equal(info.tol, 3);
  assert.equal(info.loose, false);
  assert.equal(effectiveTolerance(bar({ tolerance: undefined })), 3, 'default field');
  // With no refiner every edge is the detector's: a name up to the redactor's
  // padding narrower than the bar fits too (Woody Allen, 3.5 px under).
  assert.deepEqual(getBoxMatches(bar()), ['Justin Nelson', 'Sarah Kellen', 'Nicki Haskell', 'Woody Allen']);
});

test('pen-exact bar: the lattice decides, the 0.8 px name is out', () => {
  const box = bar();
  box.refineInfo = exactInfo(box);
  const info = getBoxMatchInfo(box);
  assert.deepEqual(info.matches, ['Justin Nelson', 'Sarah Kellen']);
  assert.equal(info.tol, 0.3);
  assert.equal(info.loose, false);
});

test('solved anchors: what they leave open is the tolerance, for names in the page\'s own face', () => {
  const at = (slack, over = {}) => { const box = bar({ widthFace: 'times16', ...over }); box.refineInfo = { ...exactInfo(box), slack }; return box; };
  // 120.4375 and 120.4453 on a 120.5 px bar: 0.0625 and 0.0547 short
  assert.deepEqual(getBoxMatches(at(0.05)), ['Justin Nelson', 'Sarah Kellen']);
  assert.deepEqual(getBoxMatches(at(0.01)), ['Justin Nelson']);
  assert.ok(Math.abs(effectiveTolerance(at(0.05)) - 0.1) < 1e-9);
  // names the reader laid into the bar's line are held to the same (a smaller allowance let no fewer wrong names in)
  assert.ok(Math.abs(effectiveTolerance(at(0.05, { widthRule: 'links' })) - 0.1) < 1e-9);
  assert.ok(Math.abs(getBoxMatchInfo(at(0)).tol - 3) < 1e-9, 'nothing fits: the near misses, flagged loose');
  // never wider than the lattice; a tighter field still wins
  assert.equal(effectiveTolerance(at(0.4)), 0.3);
  assert.equal(effectiveTolerance(at(0.2, { tolerance: 0.1 })), 0.1);
  // names measured in an installed font, not the page's: the lattice's
  assert.equal(effectiveTolerance(at(0.05, { widthFace: null })), 0.3);
});

test('a tighter user field still wins over the lattice', () => {
  const box = bar({ tolerance: 0.055 });
  box.refineInfo = exactInfo(box);
  assert.deepEqual(getBoxMatches(box), ['Justin Nelson']);
  assert.equal(effectiveTolerance(box), 0.055);
});

test('a bar moved after refinement is no longer exact', () => {
  const box = bar();
  box.refineInfo = exactInfo(box);
  box.x += 1;
  assert.equal(effectiveTolerance(box), 3);
  assert.equal(getBoxMatches(box).length, 3);
});

test('embedded-derived edges are not exact', () => {
  const box = bar();
  box.refineInfo = { ...exactInfo(box), exact: false, source: 'embedded' };
  assert.equal(effectiveTolerance(box), 3);
});

test('nothing fits the exact width → nearest names within the field, flagged loose', () => {
  const box = bar({ w: 122.0 });
  box.refineInfo = exactInfo(box);
  const info = getBoxMatchInfo(box);
  assert.equal(info.loose, true);
  assert.equal(info.tol, 3);
  assert.deepEqual(info.matches, ['Nicki Haskell', 'Justin Nelson', 'Sarah Kellen']);
});

test('without a hypothesis tester, verdicts stay empty and order is by width', async () => {
  const box = bar();
  await scoreMatches(box);
  assert.equal(box.verdicts, null);
  assert.equal(getBoxMatches(box)[0], 'Justin Nelson');
});

test('page-pixel verdicts rank the list: consistent, no-evidence, contradicted', async () => {
  const box = bar();
  box.refineInfo = exactInfo(box);
  const calls = [];
  globalThis.ocrTestHypothesis = async (b, name) => {
    calls.push(name);
    if (name === 'Sarah Kellen') return { verdict: 'consistent', open: { ink: 40, match: 40, differ: 0 }, unexplained: 0 };
    if (name === 'Justin Nelson') return { verdict: 'contradicted', open: { ink: 40, match: 12, differ: 28 }, unexplained: 3 };
    return null;
  };
  await scoreMatches(box);
  assert.deepEqual(calls.sort(), ['Justin Nelson', 'Nicki Haskell', 'Sarah Kellen'], 'the fits and the near misses are tested, not the far ones');
  assert.deepEqual(getBoxMatches(box), ['Sarah Kellen', 'Justin Nelson'], 'a near miss without a consistent verdict stays out');
  assert.equal(shownMatch(box, getBoxMatches(box)).name, 'Sarah Kellen');
  // The user's own pick still wins while it fits.
  box.matchPick = 'Justin Nelson';
  assert.equal(shownMatch(box, getBoxMatches(box)).name, 'Justin Nelson');
  // A provider that throws is a null verdict, not a broken list.
  globalThis.ocrTestHypothesis = async () => { throw new Error('boom'); };
  await scoreMatches(box);
  assert.deepEqual(box.verdicts, { 'Justin Nelson': null, 'Nicki Haskell': null, 'Sarah Kellen': null });
  assert.equal(getBoxMatches(box).length, 2);
  delete globalThis.ocrTestHypothesis;
});

test('a near miss the page vouches for joins a pen-exact list', async () => {
  const box = bar();
  box.refineInfo = exactInfo(box);
  globalThis.ocrTestHypothesis = async (b, name) => ({ verdict: name === 'Nicki Haskell' ? 'consistent' : name === 'Justin Nelson' ? 'contradicted' : 'no-evidence' });
  await scoreMatches(box);
  const { entries, near, loose } = getBoxMatchInfo(box);
  assert.deepEqual(entries.map(e => e.name), ['Nicki Haskell', 'Sarah Kellen', 'Justin Nelson']);
  assert.equal(entries[0].near, true);
  assert.equal(loose, false);
  assert.deepEqual(near.map(e => e.name), ['Nicki Haskell']);
  // Between two consistent names the pen-exact one leads.
  globalThis.ocrTestHypothesis = async () => ({ verdict: 'consistent' });
  await scoreMatches(box);
  assert.deepEqual(getBoxMatches(box), ['Justin Nelson', 'Sarah Kellen', 'Nicki Haskell']);
  // … not where the names were laid into the bar's line: what misses there misses.
  Object.assign(box.refineInfo, { left: { kind: 'word' }, right: { kind: 'word' } });
  box.widthRule = 'links';
  assert.deepEqual(getBoxMatches(box), ['Justin Nelson', 'Sarah Kellen']);
  assert.deepEqual(getBoxMatchInfo(box).near.map(e => e.name), ['Nicki Haskell'], 'still told as a near miss');
  delete globalThis.ocrTestHypothesis;
});

test('a folded near miss can be pinned without changing a contradicted fit or its tolerance', () => {
  useNames(WIDTH_PEOPLE);
  const box = bar({ widthFace: 'times16', widthRule: 'links', widths: { 'Justin Nelson': 120.45, 'Nicki Haskell': 121.32 } });
  box.refineInfo = { ...exactInfo(box), slack: 0.05 };
  box.verdicts = { 'Justin Nelson': { verdict: 'contradicted' }, 'Nicki Haskell': { verdict: 'no-evidence' } };
  utbState.boxes = [box];
  utbState.selectedId = box.id;
  _measuredKey.set(box, barNames(box).key);
  const host = {}, get = document.getElementById;
  document.getElementById = id => id === 'rm-bar' ? host : null;
  try {
    labelBar(box);
    rmRenderBar();
    assert.equal(box.labelText, '');
    assert.match(host.innerHTML, /rm-near[^]*is-pickable[^>]*data-key="Nicki Haskell"/);
    setBoxMatch(box.id, 'Nicki Haskell');
    assert.equal(box.labelText, 'Nicki Haskell');
    assert.equal(box.labelColor, VERDICT_COLOR['no-evidence']);
    assert.match(host.innerHTML, /rm-near[^]*is-shown is-pinned[^>]*data-key="Nicki Haskell"/);
    assert.deepEqual(getBoxMatches(box), ['Justin Nelson']);
    assert.deepEqual(rmFitCount(box), { n: 1, left: 0, open: false });
    assert.equal(getBoxMatchInfo(box).tol, 0.1);
    assert.equal(getBoxMatchInfo(box).loose, false);
    cycleBoxMatch(-1, box.id);
    assert.equal(box.matchPick, 'Justin Nelson', 'cycling from the folded pin returns to the fits');
    setBoxMatch(box.id, 'Nicki Haskell');
    setBoxMatch(box.id, null);
    assert.equal(box.labelText, '');
    setBoxMatch(box.id, 'Nicki Haskell');
    box.tolerance = 0.5;
    labelBar(box);
    assert.equal(box.labelText, '', 'the pin no longer lies within the field');
  } finally {
    document.getElementById = get;
    utbState.selectedId = null;
    utbState.boxes = [];
  }
});

test('a detector edge admits names narrower than the bar by the redactor\'s padding', () => {
  // "[Bledsoe] [is a]": the right edge is the black box's, 4.4 px past the name.
  useNames([person(null, 'Bledsoe'), person(null, 'Wide'), person(null, 'Far')]);
  const box = bar({ w: 55.84, widths: { Bledsoe: 51.4, Wide: 59.5, Far: 48.0 } });
  box.refineInfo = { ...exactInfo(box), exact: false, left: { kind: 'punct' }, right: null };
  const r = fitRange(box);
  assert.equal(r.over, 2, 'a pen on one side, the black on the other: the black covers the name');
  assert.ok(Math.abs(r.under - 0.4 * 16) < 1e-9, `under = 0.4 em: ${r.under}`);
  assert.equal(fitRange({ ...box, sizePt: 72 }).under, 10, 'the padding is capped — a 72 pt bar does not get 38 px');
  assert.deepEqual(getBoxMatches(box), ['Bledsoe']);
  // With reader pens on both sides the range is the tolerance both ways.
  box.refineInfo.right = { kind: 'word' };
  assert.deepEqual(fitRange(box), { over: 3, under: 3 });
  assert.deepEqual(getBoxMatches(box), []);
  // No refiner at all: every edge is the detector's.
  delete box.refineInfo;
  assert.deepEqual(fitRange(box), { over: 3, under: 0.4 * 16 });
  assert.deepEqual(getBoxMatches(box), ['Bledsoe']);
});

test('the redactor\'s padding is measured on the document\'s bars between two pens, once a few are seen', () => {
  useNames([person(null, 'Bledsoe')]);
  const box = bar({ w: 55.84, widths: { Bledsoe: 51.4 } });
  box.refineInfo = { ...exactInfo(box), exact: false, left: { kind: 'word', space: 4 }, right: null };
  // a bar between two words: its black starts `l` px before the text and ends `r` px after it
  const seen = (l, r, over = {}) => { const b = bar({ id: `seen${Math.random()}`, x: 300, w: 60, ...over }); b.ink = { x0: b.x - l, x1: b.x + b.w + r };
    b.refineInfo = { ...exactInfo(b), left: { kind: 'word', space: 4 }, right: { kind: 'word', space: 4 } }; return b; };
  utbState.boxes = [box, seen(1.2, 2.1), seen(0.9, 1.4)];
  assert.equal(seenPadding(), null, 'four sides say too little');
  assert.ok(Math.abs(fitRange(box).under - 6.4) < 1e-9);
  utbState.boxes = [box, seen(1.2, 2.1), seen(0.4, 1.7), seen(0.9, 1.4)];
  assert.ok(Math.abs(seenPadding() - 2.1) < 1e-9);
  assert.ok(Math.abs(fitRange(box).under - 3.6) < 1e-9, 'the widest seen and a pixel and a half');
  // a mark that touches the name is where the redactor stopped: no padding to learn from; nor from a bar moved since
  const touching = seen(0.1, 5, {}); touching.refineInfo.right = { kind: 'punct', space: 0 };
  const moved = seen(9, 9); moved.x += 1;
  utbState.boxes = [box, seen(1.2, 2.1), seen(0.9, 1.4), touching, moved];
  assert.equal(seenPadding(), null, 'five sides');
  // a redactor who leaves a lot of room: never more than the cap the guess has
  utbState.boxes = [box, seen(8, 9), seen(7, 9.5), seen(7.5, 8)];
  assert.ok(Math.abs(fitRange(box).under - 6.4) < 1e-9);
  // a bar that opens its line, placed by the lines' shared start, speaks for its left side
  const opens = seen(2.6, 0.3); opens.refineInfo.left = { kind: 'column', space: 0 };
  utbState.boxes = [box, seen(1.2, 2.1), seen(0.9, 1.4), opens];
  assert.ok(Math.abs(seenPadding() - 2.6) < 1e-9);
});

test('a document that writes last names alone: a bar in running text hides one', () => {
  const open = (texts, people = [person('Ada', 'Quinn'), person('Bo', 'Park'), person('Cy', 'Dee')]) => {
    useNames(people);
    const [line, b] = lineWithBars('other than ■ and others');
    utbState.boxes = [line, b, ...texts.map((text, k) => ({ id: `t${k}`, type: 'ocr', page: 1, x: 0, w: 1, y: 900 + 30 * k, h: 1, text }))];
    settleField(b);
    return b.nameSettings.field ?? null;
  };
  const said = ['concern Quinn’s conduct, Quinn', 'is required, Quinn asserts'];
  assert.equal(open(said), 'surname');
  assert.equal(open(said.slice(0, 1)), null, 'twice is not yet a habit');
  assert.equal(open([...said, 'met Ada Quinn and Bo Park, Cy Dee, A. Quinn']), null, 'as many full names');
  assert.equal(open(['the Park, the Park, in Park Lane', 'a park']), null, 'a word written small as well');
  assert.equal(open(['Quinn', '. Quinn', 'end. Quinn']), null, 'what opens a sentence says nothing');
  // a place on the line still says more
  useNames([person('Ada', 'Quinn')]);
  const [line, b] = lineWithBars('Dear ■, Quinn and Quinn and Quinn');
  utbState.boxes = [line, b]; settleField(b);
  assert.equal(b.nameSettings.field, 'greeted');
  const [text, narrow] = lineWithBars('ask Quinn, Quinn and Quinn about ■');
  narrow.w = 45;
  narrow.refineInfo = exactInfo(narrow);
  utbState.boxes = [text, narrow];
  settleField(narrow);
  assert.equal(narrow.nameSettings.field, 'surname');
  assert.deepEqual(getBoxCandidates(narrow), ['Quinn', 'Ada Quinn']);
});

test('document surname patterns count only visible letters, even when the layer carries hidden text', () => {
  useNames([person('Ada', 'Quinn')]);
  for (const type of ['embedded', 'ocr']) {
    for (const [text, word, habit] of [['saw Quinn', 'Quinn', 'alone'], ['Ada QUINN', 'QUINN', 'capitals']]) {
      const [line] = lineWithBars([text, text, text].join(' and '), { type });
      const masks = [...line.text.matchAll(new RegExp(word, 'g'))].map(m =>
        bar({ x: line.baseCharPositions[m.index].x, y: line.y, w: word.length * 6 }));
      const target = bar({ y: 300 });
      utbState.boxes = [line, target, ...masks];
      settleField(target);
      assert.equal(target.nameSettings.field, null);
      assert.equal(target.nameSettings.capitals, false);
      for (const mask of masks) mask.x += 600;
      assert.equal(surnameHabit()[habit], true, 'moving the bars reveals the same text');
      masks[0].x -= 600;
      assert.equal(surnameHabit()[habit], false, 'two visible occurrences do not suffice');
      line.baseCharPositions = null;
      assert.equal(surnameHabit()[habit], false, 'an overlapping span with no positions is omitted');
    }
  }
  utbState.boxes = [];
});

test('a document that writes last names in capitals has its bars written so', () => {
  const formats = (texts, own = false) => {
    useNames([person('Ada', 'Quinn'), person('Bo', 'Park')]);
    const [line, b] = lineWithBars('other than ■ and others');
    utbState.boxes = [line, b, ...texts.map((text, k) => ({ id: `t${k}`, type: 'ocr', page: 1, x: 0, w: 1, y: 900 + 30 * k, h: 1, text }))];
    if (own) ownFormats(ensureBoxNameSettings(b));
    settleField(b);
    const on = b.nameSettings.formats.filter(f => f.on).map(f => f.pattern);
    assert.equal(settleField(b), false, 'settled once');
    return on;
  };
  const said = ['report on Ada QUINN and Bo PARK', 'when Ada QUINN left'];
  assert.deepEqual(formats(said), ['{First} {LAST}']);
  assert.deepEqual(formats(['Ada E. QUINN and Bo J PARK', 'when Ada E. QUINN left']), ['{First} {LAST}']);
  assert.deepEqual(formats(['E. QUINN, J. PARK, E. QUINN']), ['{First} {Last}'], 'initials alone do not show mixed case');
  assert.deepEqual(formats(['ADA E. QUINN, BO J. PARK, ADA E. QUINN']), ['{First} {Last}']);
  assert.deepEqual(formats(said.slice(0, 1)), ['{First} {Last}'], 'twice is not yet a habit');
  assert.deepEqual(formats([...said, 'Ada Quinn, Bo Park']), ['{First} {Last}'], 'both ways');
  assert.deepEqual(formats(['ADA QUINN', 'BO PARK', 'ADA QUINN']), ['{First} {Last}'], 'a title in capitals says nothing');
  assert.deepEqual(formats(said, true), ['{First} {Last}'], 'what somebody set stays');
});

test('a bar in a heading of capitals is tried in capitals too', () => {
  const field = text => {
    useNames([person('Ada', 'Quinn')]);
    const [line, b] = lineWithBars(text);
    utbState.boxes = [line, b]; settleField(b);
    return b.nameSettings.field ?? null;
  };
  assert.equal(field('TARGET 5 – ■'), 'heading');
  assert.equal(field('■ SECTION'), 'heading');
  assert.equal(field('PART I – ■'), 'heading');
  assert.equal(field('ITEM 3 – ■'), 'heading');
  assert.equal(field('CASE 4 – ■ ROLE'), 'heading');
  assert.equal(field('NEW ■ YORK'), 'heading', 'count letters on both sides of the bar');
  assert.equal(field('CASE NO: ■'), null);
  assert.equal(field('USPS ■'), null);
  assert.equal(field('SUBJECT: ■'), null, 'what a label asks for is written as ever');
  assert.equal(field('FBI ■'), null, 'initials are no heading');
  assert.equal(field('SECTION on ■'), null);
});

test('a heading in capitals has one displayed reading, with all its origins and one pixel check', async () => {
  useNames([person('Ada', 'Quinn')], ['ADA QUINN']);
  const [line, b] = lineWithBars('PART I – ■');
  b.uppercase = true;
  b.refineInfo = exactInfo(b);
  utbState.boxes = [line, b];
  const tested = [];
  globalThis.ocrMeasureWidths = async (box, names) => ({
    widths: names.map(() => box.w), face: 'Test', rule: 'Word', lineLimit: 0.135,
  });
  globalThis.ocrTestHypothesis = async (box, name) => { tested.push(name); return { verdict: 'consistent' }; };
  try {
    await calculateWidthsForRedaction(b.id);
    assert.equal(b.nameSettings.field, 'heading');
    assert.deepEqual(tested, ['ADA QUINN']);
    assert.deepEqual(rmFitCount(b), { n: 1, left: 1, open: false });
    assert.equal(b.labelText, 'ADA QUINN');
    assert.equal(b.labelColor, VERDICT_COLOR.consistent);
    const [entry] = getBoxMatchInfo(b).entries;
    assert.deepEqual(readingOrigins(b, entry).map(o => o.list), ['people', 'yours']);
    b.uppercase = false;
    await calculateWidthsForRedaction(b.id);
    assert.deepEqual(getBoxMatches(b), ['ADA QUINN', 'Ada Quinn']);
    assert.equal(b.labelText, '', 'in mixed case the two readings really are distinct');
  } finally {
    delete globalThis.ocrMeasureWidths;
    delete globalThis.ocrTestHypothesis;
    utbState.boxes = [];
  }
});

test('a bar too narrow for a first and a last name takes a single one', () => {
  useNames([person('Ada', 'Quinn'), person('Bo', 'Park')]);
  const field = (over = {}, info = {}) => {
    const [line, b] = lineWithBars('met with ■ and others');
    Object.assign(b, { sizePt: 12, w: 45, ...over });
    b.refineInfo = { ...exactInfo(b), ...info };
    utbState.boxes = [line, b];
    settleField(b);
    return b.nameSettings.field ?? null;
  };
  assert.equal(field(), 'narrow');                                            // 2.8 em
  assert.equal(field({ w: 60 }), null, '3.75 em: a short full name fits');
  assert.equal(field({ w: 60, uppercase: true }), 'narrow', 'capitals are wider');
  assert.equal(field({}, { exact: false }), null, 'the black alone is no width');
  // three such bars, half of the measured ones: a wider bar may hide a long last name
  const among = (narrow, wide) => {
    const [line, b] = lineWithBars('met with ■ and others');
    Object.assign(b, { sizePt: 12, w: 77 }); b.refineInfo = exactInfo(b);
    const more = [...Array(narrow).fill(45), ...Array(wide).fill(90)].map((w, k) => { const o = bar({ id: `o${k}`, x: 300, y: 900 + 40 * k, w, sizePt: 12 }); o.refineInfo = exactInfo(o); return o; });
    utbState.boxes = [line, b, ...more]; settleField(b);
    return b.nameSettings.field ?? null;
  };
  assert.equal(among(3, 2), 'narrowBars');
  const short = utbState.boxes.find(b => b.w === 45);
  settleField(short);
  assert.equal(short.nameSettings.field, 'narrowBars');
  assert.ok(!getBoxCandidates(short).includes('Ada'), 'the habit applies to the narrow bars themselves');
  assert.equal(among(2, 0), null, 'twice is not yet a habit');
  assert.equal(among(3, 3), null, 'fewer than half');
});

test('only unlinked bars in running text count toward the narrow-bar habit', () => {
  useNames([person('Ada', 'Quinn')]);
  const measured = (y, w = 45) => {
    const b = bar({ x: 100, y, w, sizePt: 12 });
    b.refineInfo = exactInfo(b);
    return b;
  };
  const contextual = (text, y, w = 45) => {
    const [line, b] = lineWithBars(text, { y });
    b.w = w;
    b.refineInfo = exactInfo(b);
    return [line, b];
  };
  const running = [measured(100), measured(200), measured(300, 90)];
  utbState.boxes = [...running, ...contextual('Dear ■,', 400), ...contextual('Mr. ■', 500)];
  assert.equal(narrowHabit(), false, 'a title or greeting cannot supply the third narrow bar');
  const end = bar({ x: 300, y: 600 });
  end.refineInfo = info({ left: word('before') });
  const start = measured(621);
  start.refineInfo.left = { kind: 'column' };
  utbState.boxes = [...running, end, start];
  assert.equal(linkFor(start)?.other, end);
  assert.equal(narrowHabit(), false, 'an exact column edge can still belong to a pair');
  utbState.boxes = [...running, measured(400), measured(500, 90), measured(600, 90), ...contextual('Dear ■,', 700, 90)];
  assert.equal(narrowHabit(), true, 'three of six eligible bars, excluding the wide greeting');
});

test('a new measurement pass revisits the document pattern when a greeting is read', async () => {
  useNames([person('Ada', 'Quinn')]);
  const [greeting, first] = lineWithBars('Dear ■,');
  const bars = [first, bar({ y: 200 }), bar({ y: 300 }), bar({ y: 400 })];
  for (const b of bars) {
    b.w = b.y === 400 ? 90 : 45;
    b.refineInfo = exactInfo(b);
  }
  utbState.boxes = bars;
  const fields = () => bars.map(b => b.nameSettings.field);
  await calculateAllWidths();
  assert.deepEqual(fields(), Array(4).fill('narrowBars'));
  utbState.boxes = [greeting, ...bars];
  await calculateAllWidths();
  assert.deepEqual(fields(), ['greeted', 'narrow', 'narrow', null]);
});

test('a bar the PDF itself measures: its edges, its letters, its tolerance; a stranger is not written into it', async () => {
  useNames([person(null, 'Ada'), person(null, 'Bob'), person('Cy', 'Dee')], ['Eve']);
  const box = bar({ w: 31, widths: {} });
  utbState.boxes = [box];
  const says = { kind: 'given', says: 'The bar is cut to the letters <it> removed.' };
  box.refineInfo = { ...exactInfo(box), source: 'pdf', left: says, right: says, tolerance: 0.4 };
  // HarfBuzz would say Ada 30.0: the file's own letters win, and a name with a letter the font lacks is not compared
  const own = { Ada: 31.2, Bob: 31.1, Eve: 31.3, Cy: 14, Dee: 19 };   // (a bar this narrow takes single names)
  globalThis.pdfMeasureWidths = (b, strings) => ({ widths: strings.map(s => own[s] ?? null), face: 'Frutiger-Light', lacking: strings.filter(s => !own[s]).length });
  try {
    await calculateWidthsForRedaction(box.id);
    assert.deepEqual(box.widths, own);
    assert.equal(box.widthFace, 'Frutiger-Light');
    assert.equal(box.unshaped, 1);
    assert.equal(effectiveTolerance(box), 0.4);
    assert.equal(rmGrade(box), 'exact');
    assert.ok(rmHowHtml(box).includes('&lt;it&gt;'), 'the reason is shown as text');
    // the user's own name comes first and is written; without it nobody is, though two fit
    assert.deepEqual(getBoxMatches(box), ['Eve', 'Bob', 'Ada']);
    assert.equal(box.labelText, 'Eve');
    useNames([person(null, 'Ada'), person(null, 'Bob')]);
    utbState.boxes = [box];
    await calculateWidthsForRedaction(box.id);
    assert.deepEqual(getBoxMatches(box), ['Bob', 'Ada']);
    assert.equal(box.labelText, '');
    box.matchPick = 'Ada'; labelBar(box);
    assert.equal(box.labelText, 'Ada', 'a name the user picks is written');
  } finally { delete globalThis.pdfMeasureWidths; }
});

test('a justified line without a line limit excludes names the reader cannot lay out', async () => {
  useNames([person(null, 'Ada'), person(null, 'Bob')]);
  const box = bar({ w: HB.Bob });   // Bob's font advance happens to match the black rectangle
  box.refineInfo = { ...exactInfo(box), exact: false, left: { kind: 'word' }, right: null };
  utbState.boxes = [box];
  globalThis.ocrMeasureWidths = async (b, strings) => ({
    face: 'times16', rule: 'Word, printed through Adobe Distiller', justified: true, far: 'right',
    widths: strings.map(s => s === 'Ada' ? b.w + .04 : null),
  });
  try {
    await calculateWidthsForRedaction(box.id);
    assert.equal(rmGrade(box), 'exact');
    assert.deepEqual(fitRange(box), { under: .05, over: .05 });
    assert.deepEqual(getBoxMatches(box), ['Ada']);
    assert.equal(box.widths.Bob, undefined);
  } finally { delete globalThis.ocrMeasureWidths; }
});

test('letter spacing applies to font advances but leaves whole-line offsets unchanged', async () => {
  const box = bar({ w: 40, sizePt: 12, letterSpacing: .01 });
  const names = ['Ada', 'Bob'];
  const widths = [box.w - .04, null];
  globalThis.ocrMeasureWidths = async () => ({ face: 'calibri102', rule: 'links', widths });
  try {
    assert.deepEqual((await measureNames(box, names)).widths, { Ada: widths[0] });
    globalThis.ocrMeasureWidths = async () => ({ face: 'calibri102', widths });
    const spacing = 2 * box.letterSpacing * GEO.docPtToPx(box.sizePt);
    assert.deepEqual((await measureNames(box, names)).widths, { Ada: widths[0] + spacing, Bob: HB.Bob + spacing });
  } finally { delete globalThis.ocrMeasureWidths; }
});

test('the Word grid limit is final for both directions, missing glyphs and typed names', async () => {
  useNames([person(null, 'Ada'), person(null, 'Bob'), person('Cy', 'Dee')]);
  const box = bar({ w: 40, letterSpacing: .01, sizePt: 12 });
  box.refineInfo = { ...exactInfo(box), slack: .2, margin: { left: true } };
  utbState.boxes = [box];
  // Bob's fallback font width is exactly the bar width but Word could not
  // lay it. Cy Dee is inside the former extra .05 px of panel rounding.
  const errors = { Ada: .135, Bob: null, 'Cy Dee': -.145 };
  globalThis.ocrMeasureWidths = async (b, strings) => ({
    face: 'times16', rule: 'Word', lineLimit: .135,
    widths: strings.map(s => errors[s] == null ? null : b.w + errors[s]),
  });
  try {
    await calculateWidthsForRedaction(box.id);
    assert.deepEqual(fitRange(box), { under: .135, over: .135 });
    assert.equal(box.widths.Bob, undefined);
    assert.deepEqual(getBoxMatches(box), ['Ada']);
    assert.equal(box.labelText, '', 'a solitary width is insufficient');
    assert.deepEqual(getBoxMatchInfo(box).near.map(e => e.name), ['Cy Dee']);
    const single = await measureNames(box, ['Cy Dee']);
    assert.equal(single.widths['Cy Dee'], box.widths['Cy Dee']);
    assert.equal(single.how.lineLimit, .135);
    assert.equal(single.how.loose, undefined);
    box.verdicts = { Ada: { verdict: 'consistent' } };
    labelBar(box);
    assert.equal(box.labelText, 'Ada');
    box.widths['Cy Dee'] = box.w;
    labelBar(box);
    assert.equal(box.labelText, '', 'a second viable name prevents an automatic label');
    box.matchPick = 'Cy Dee';
    labelBar(box);
    assert.equal(box.labelText, 'Cy Dee', 'manual selection remains available');
    box.matchPick = null;
    box.verdicts['Cy Dee'] = { verdict: 'contradicted' };
    labelBar(box);
    assert.equal(box.labelText, 'Ada');
    errors.Ada = -.135;
    errors['Cy Dee'] = .135001;
    await calculateWidthsForRedaction(box.id);
    assert.deepEqual(getBoxMatches(box), ['Ada']);
    box.tolerance = .12;
    assert.equal(getBoxMatchInfo(box).loose, false);
    assert.deepEqual(getBoxMatches(box), []);
    box.tolerance = 3;
    errors.Ada = .18;
    await calculateWidthsForRedaction(box.id);
    assert.equal(getBoxMatchInfo(box).loose, true);
    assert.equal(box.labelText, '');
  } finally { delete globalThis.ocrMeasureWidths; }
});

test('a printer line without a layout cannot label a bar by width alone', async () => {
  useNames([person(null, 'Ada'), person(null, 'Bob')]);
  const box = bar({ w: 40 });
  box.refineInfo = { ...exactInfo(box), source: 'ocr' };
  utbState.boxes = [box];
  globalThis.ocrMeasureWidths = async (b, strings) => ({
    face: 'times16', loosePens: true, widths: strings.map(s => HB[s]),
  });
  try {
    await calculateWidthsForRedaction(box.id);
    assert.deepEqual(getBoxMatches(box), ['Bob']);
    assert.equal(box.labelText, '', 'even a single exact width needs supporting pixels');
    assert.match(rmUnwritten(box, getBoxMatchInfo(box).entries), /printer.*pixels/);
    box.matchPick = 'Bob';
    labelBar(box);
    assert.equal(box.labelText, 'Bob', 'manual choice');
    box.matchPick = null;
    box.verdicts = { Bob: { verdict: 'consistent' } };
    labelBar(box);
    assert.equal(box.labelText, 'Bob');
    box.widths.Ada = box.w + .25;
    labelBar(box);
    assert.equal(box.labelText, '', 'a second viable width blocks the label');
    box.verdicts.Ada = { verdict: 'contradicted' };
    labelBar(box);
    assert.equal(box.labelText, 'Bob');
    box.verdicts = null;
    box.widthLoosePens = false;
    labelBar(box);
    assert.equal(box.labelText, 'Bob', 'ordinary widths retain their policy');
  } finally { delete globalThis.ocrMeasureWidths; }
});

test('widths come from the page\'s own face when a reader offers them, else from HarfBuzz', async () => {
  useNames([person(null, 'Ada'), person(null, 'Bob'), person('Cy', 'Dee')]);
  const mk = () => {
    const box = bar({ widths: {} });
    utbState.boxes = [box];
    return box;
  };
  let box = mk();
  await calculateWidthsForRedaction(box.id);
  assert.deepEqual(box.widths, { Ada: 30.0, Bob: 40.0, 'Cy Dee': 50.0 }, 'HarfBuzz alone');
  assert.equal(box.widthFace, null);
  // A reader's set measures the row's face: it wins where it can draw the
  // string; a string with a glyph the set lacks keeps the HarfBuzz width.
  const asked = [];
  globalThis.ocrMeasureWidths = async (b, strings) => { asked.push(strings); return { widths: strings.map(s => s === 'Bob' ? null : HB[s] + 0.5), face: 'calibri102' }; };
  box = mk();
  await calculateWidthsForRedaction(box.id);
  assert.deepEqual(asked, [['Ada', 'Bob', 'Cy Dee']]);
  assert.deepEqual(box.widths, { Ada: 30.5, Bob: 40.0, 'Cy Dee': 50.5 });
  assert.equal(box.widthFace, 'calibri102');
  assert.equal(box.widthRule, null);
  // … and says so where it laid the names into the bar's line
  globalThis.ocrMeasureWidths = async (b, strings) => ({ widths: strings.map(s => HB[s]), face: 'calibri102', rule: 'links' });
  box = mk();
  await calculateWidthsForRedaction(box.id);
  assert.equal(box.widthRule, 'links');
  assert.deepEqual(box.widthHow, { justified: false, readings: [], reads: {} });
  // … and how: the line justified, what it tried beside each name, and by which reading a name fits
  const spaced = { spaces: [1, 1], before: '', after: '', why: ['spaced-mark'] };
  globalThis.ocrMeasureWidths = async (b, strings) => ({ widths: strings.map(s => HB[s]), face: 'calibri102', rule: 'exact', justified: true,
    readings: [{ spaces: [1, 0], before: '', after: '', why: [] }, spaced], reads: strings.map(s => (s === 'Bob' ? spaced : null)) });
  box = mk();
  await calculateWidthsForRedaction(box.id);
  assert.equal(box.widthHow.justified, true);
  assert.deepEqual(box.widthHow.reads, { Bob: spaced });
  assert.match(rmMeasureText(box), /justified/);
  assert.match(rmMeasureText(box), /also tried with a space between the name and the mark/);
  // … and that the page's letters stand off the font's own widths: said where the names are explained
  globalThis.ocrMeasureWidths = async (b, strings) => ({ widths: strings.map(s => HB[s]), face: 'times16', loosePens: true });
  box = mk();
  await calculateWidthsForRedaction(box.id);
  assert.equal(box.widthLoosePens, true); assert.equal(box.widthRule, null);
  assert.match(rmMeasureText(box), /a printer's grid has moved it/);
  // … and a name is given the half pixel its plain width may be off there, not the pens' three tenths
  box.refineInfo = { exact: true, x: box.x, w: box.w, slack: 0.1, left: { kind: 'word' }, right: { kind: 'word' } };
  assert.equal(fitRange(box).over, 0.5);
  box.widthLoosePens = false; assert.ok(fitRange(box).over < 0.2);
  // laid into a printed line, whose edges have no slack to tell: only the rounding
  box.widthRule = 'Word, printed at 600 dpi'; delete box.refineInfo.slack; box.refineInfo.exact = false;
  assert.equal(fitRange(box).over, 0.05); box.widthRule = null;
  // a page a word processor laid: the reader names the writer, and that is what is said
  globalThis.ocrMeasureWidths = async (b, strings) => ({ widths: strings.map(() => b.w), face: 'times16', rule: 'Word, printed through Adobe Distiller', offsets: strings.map(() => 0), slacks: strings.map(() => 0.2), readings: [], reads: strings.map(() => null) });
  box = mk();
  await calculateWidthsForRedaction(box.id);
  assert.equal(box.widthLoosePens, false); assert.match(rmMeasureText(box), /laid into the line .*\(Word, printed through Adobe Distiller\)/);
  // No reader row → null → HarfBuzz stands. A throwing provider too.
  globalThis.ocrMeasureWidths = async () => null;
  box = mk();
  await calculateWidthsForRedaction(box.id);
  assert.deepEqual(box.widths, { Ada: 30.0, Bob: 40.0, 'Cy Dee': 50.0 });
  globalThis.ocrMeasureWidths = async () => { throw new Error('boom'); };
  box = mk();
  await calculateWidthsForRedaction(box.id);
  assert.equal(box.widths.Ada, 30.0);
  delete globalThis.ocrMeasureWidths;
  utbState.boxes = [];
});

// ── Two bars, one name ─────────────────────────────────────
// Bars carry a refiner's verdict (refineInfo): what stood on each side and
// whether a sibling bar bounded the search there. Widths are set directly,
// as a measurement would leave them.
const PERSONS = [
  person(['Nadia', 'Nada'], 'Marcinkova'),
  person('Sarah', 'Kellen'),
  person('Gregory', 'Bledsoe', { prefix: 'Dr.' }),
];
const info = (over) => ({ source: 'ocr', left: null, right: null, blocked: { left: false, right: false }, remnants: [], exact: false, ...over });
const word = (token) => ({ kind: 'word', token });
const firstOnly = { first: false, last: false };
function pairFixture(kind = 'row') {
  useNames(PERSONS);
  // "[Nadia] [Marcinkova]" a space apart, or "[Nadia]" ending a row and
  // "[Marcinkova]" opening the next.
  const A = bar({ id: 'A', x: 100, w: 40, y: 0, h: 20, widths: { Nadia: 40.1, Sarah: 36.0, Gregory: 52.0, Marcinkova: 76.2 } });
  const B = bar({ id: 'B', widths: { Marcinkova: 76.2, Kellen: 45.0, Bledsoe: 50.0, Nadia: 40.1 } });
  if (kind === 'row') {
    Object.assign(B, { x: 144, w: 76, y: 0, h: 20 });
    A.refineInfo = info({ left: word(','), right: null, blocked: { left: false, right: true } });
    B.refineInfo = info({ left: null, right: word(','), blocked: { left: true, right: false } });
  } else {
    Object.assign(B, { x: 120, w: 76, y: 21, h: 20 });
    A.refineInfo = info({ left: word(','), right: null });
    B.refineInfo = info({ left: null, right: word(',') });
  }
  A.refineInfo.x = A.x; A.refineInfo.w = A.w;
  B.refineInfo.x = B.x; B.refineInfo.w = B.w;
  // The fixture's halves are first[0] / last[0]; the aliases test turns them on.
  A.nameSettings = { ...defaultNameSettings(), aliases: { ...firstOnly } };
  B.nameSettings = { ...defaultNameSettings(), aliases: { ...firstOnly } };
  utbState.boxes.push(A, B);
  return { A, B };
}
const pairKeys = (box) => getBoxMatchInfo(box).entries.filter(e => e.kind === 'pair').map(e => e.key);

test('two bars a space apart are one person: first name on the left bar, last name on the right', () => {
  const { A, B } = pairFixture('row');
  assert.deepEqual(linkFor(A) && { other: linkFor(A).other.id, role: linkFor(A).role, kind: linkFor(A).kind }, { other: 'B', role: 'first', kind: 'row' });
  assert.deepEqual(linkFor(B) && { other: linkFor(B).other.id, role: linkFor(B).role, kind: linkFor(B).kind }, { other: 'A', role: 'last', kind: 'row' });
  // Nadia fits A and Marcinkova fits B — the same person. Sarah fits A too
  // (36.0 vs 40, within 3 px) but no Kellen fits B, and Bledsoe fits B but no
  // Gregory fits A: those never become readings.
  assert.deepEqual(pairKeys(A), ['pair:Nadia|Marcinkova']);
  assert.deepEqual(pairKeys(B), ['pair:Nadia|Marcinkova']);
  const a = getBoxMatchInfo(A).entries[0], b = getBoxMatchInfo(B).entries[0];
  assert.equal(a.name, 'Nadia'); assert.equal(a.partnerName, 'Marcinkova'); assert.equal(a.full, 'Nadia Marcinkova');
  assert.equal(b.name, 'Marcinkova'); assert.equal(b.partnerName, 'Nadia');
  assert.deepEqual(getBoxMatches(A), ['Nadia']);
  assert.deepEqual(getBoxMatches(B), ['Marcinkova']);
  // A single reading that fits B alone ranks after the pair: the pair
  // explains both bars with one person.
  const keep = utbState.boxes; utbState.boxes = [];
  setNameList('people', [...PERSONS, person('Clare', 'Hazell')]);
  utbState.boxes = keep;
  B.widths['Clare Hazell'] = 76.22;
  assert.deepEqual(getBoxMatches(B), ['Marcinkova', 'Clare Hazell']);
  assert.equal(getBoxMatchInfo(B).entries[0].kind, 'pair');
  // The bar's own strings to measure: its half of every person.
  assert.deepEqual(halfStrings(A, linkFor(A)).sort(), ['Clare', 'Gregory', 'Nadia', 'Sarah']);
  assert.deepEqual(halfStrings(B, linkFor(B)).sort(), ['Bledsoe', 'Hazell', 'Kellen', 'Marcinkova']);
});

test('a word between two bars keeps them apart; so does a wide gap', () => {
  const { A, B } = pairFixture('row');
  A.refineInfo.right = word('and');
  assert.equal(linkFor(A), null);
  assert.equal(linkFor(B), null, 'B sees no partner either — A has a word on its side');
  const f = pairFixture('row');
  f.B.x = 100 + 40 + 20;             // 20 px apart at 12 pt — more than a space
  assert.equal(linkFor(f.A), null);
});

test('a name split over a line break: last bar of one row, first bar of the next', () => {
  const { A, B } = pairFixture('line');
  assert.equal(linkFor(A).kind, 'line'); assert.equal(linkFor(A).role, 'first'); assert.equal(linkFor(A).other.id, 'B');
  assert.equal(linkFor(B).kind, 'line'); assert.equal(linkFor(B).role, 'last');
  assert.deepEqual(pairKeys(A), ['pair:Nadia|Marcinkova']);
  assert.equal(getBoxMatchInfo(B).entries[0].name, 'Marcinkova');
  // Not the next row → not linked; a word before B → not linked.
  B.y = 60; assert.equal(linkFor(A), null); B.y = 21;
  B.refineInfo.left = word('the'); assert.equal(linkFor(A), null);
});

test('settings shape the halves: spellings, letter filters, a title, typed names', () => {
  const { A, B } = pairFixture('row');
  A.widths.Nada = 40.0;
  A.nameSettings.aliases.first = true;
  assert.deepEqual(pairKeys(A).sort(), ['pair:Nada|Marcinkova', 'pair:Nadia|Marcinkova']);
  A.nameSettings.aliases.first = false;
  A.nameSettings.startsWith = 'S';   // a remnant on A says the first name starts with S
  assert.deepEqual(pairKeys(A), [], 'Nadia is filtered out; Sarah fits A but Kellen does not fit B');
  A.nameSettings.startsWith = '';
  A.nameSettings.formats = [{ id: 'f1', pattern: '{Title} {First} {Last}', on: true }];
  B.nameSettings.formats = [{ id: 'f1', pattern: '{Title} {First} {Last}', on: true }];
  A.widths['Dr. Gregory'] = 40.0; B.widths.Bledsoe = 76.0;
  assert.deepEqual(pairKeys(A), ['pair:Dr. Gregory|Bledsoe'], 'a title goes with the first half, and only people with one');
  A.nameSettings.formats = [{ id: 'f1', pattern: '{First} {Last}', on: true }];
  B.nameSettings.formats = [{ id: 'f1', pattern: '{First} {Last}', on: true }];
  const keep = utbState.boxes; utbState.boxes = [];
  addCustomNames(['Lex Wexner']);
  utbState.boxes = keep;
  A.widths.Lex = 40.2; B.widths.Wexner = 76.3;
  assert.ok(pairKeys(B).includes('pair:Lex|Wexner'), 'a typed name splits at its last space');
});

test('a typed pair ranks first and labels both digital bars, even when People also lists it', () => {
  for (const source of ['pdf', 'embedded']) {
    const { A, B } = pairFixture();
    const people = [person('Ann', 'Lee')];
    if (source === 'embedded') people.push(person('Jane', 'Doe'));
    useNames(people, ['Jane Doe']);
    utbState.boxes = [A, B];
    A.widths = { Ann: A.w, Jane: A.w + .1 };
    B.widths = { Lee: B.w, Doe: B.w + .1 };
    for (const b of [A, B]) Object.assign(b.refineInfo, { source, exact: true });
    for (const b of [A, B]) {
      assert.deepEqual(pairKeys(b), ['pair:Jane|Doe', 'pair:Ann|Lee']);
      labelBar(b);
    }
    assert.deepEqual([A.labelText, B.labelText], ['Jane', 'Doe']);
  }
});

test('typing one half does not make a shipped pair the user’s own', () => {
  const { A, B } = pairFixture();
  useNames([person('Jane', 'Doe')], ['Jane']);
  utbState.boxes = [A, B];
  A.widths = { Jane: A.w };
  B.widths = { Doe: B.w };
  for (const b of [A, B]) Object.assign(b.refineInfo, { source: 'pdf', exact: true });
  const { entries } = getBoxMatchInfo(A);
  assert.deepEqual(entries.map(e => e.key), ['Jane', 'pair:Jane|Doe']);
  assert.equal(isOwnName(A, entries[1]), false);
  labelBar(B);
  assert.equal(B.labelText, '');
});

test('the halves follow the format: order and case; a comma between the names makes none', () => {
  const { A, B } = pairFixture('row');
  for (const box of [A, B]) box.nameSettings.formats = [{ id: 'f1', pattern: '{LAST} {First}', on: true }];
  A.widths.MARCINKOVA = 40.0; B.widths.Nadia = 76.0;
  assert.deepEqual(pairKeys(A), ['pair:MARCINKOVA|Nadia'], 'the last name in capitals on the first bar');
  assert.deepEqual(halfStrings(A, linkFor(A)).sort(), ['BLEDSOE', 'KELLEN', 'MARCINKOVA']);
  for (const box of [A, B]) box.nameSettings.formats = [{ id: 'f1', pattern: '{Last}, {First}', on: true }];
  assert.deepEqual(pairKeys(A), [], 'the comma would stand on the page between the bars');
  for (const box of [A, B]) box.nameSettings.formats = [{ id: 'f1', pattern: '{First}', on: true }];
  assert.deepEqual(pairKeys(A), [], 'a pair is a whole name');
});

test('picking a pair reading labels both bars; the partner follows a pair pick', () => {
  const { A, B } = pairFixture('row');
  A.widths.Sarah = 40.0; B.widths.Kellen = 76.1;      // a second person fits both bars
  assert.deepEqual(pairKeys(A).sort(), ['pair:Nadia|Marcinkova', 'pair:Sarah|Kellen']);
  setBoxMatch('B', 'pair:Sarah|Kellen');
  assert.equal(B.matchPick, 'pair:Sarah|Kellen');
  assert.equal(A.matchPick, 'pair:Sarah|Kellen', 'one person, both halves');
  assert.equal(shownMatch(A, getBoxMatchInfo(A).entries).name, 'Sarah');
  assert.equal(shownMatch(B, getBoxMatchInfo(B).entries).name, 'Kellen');
  assert.equal(A.labelText, 'Sarah', 'both bars are labelled');
  // Unpinning one bar unpins the pair.
  setBoxMatch('A', null);
  assert.equal(A.matchPick, null); assert.equal(B.matchPick, null);
  // A pick on one bar alone (no pick on the other) still couples them.
  B.matchPick = 'pair:Nadia|Marcinkova';
  assert.equal(shownMatch(A, getBoxMatchInfo(A).entries).name, 'Nadia');
  // Cycling steps through the readings by key, from the best where the bar shows none.
  A.matchPick = null; B.matchPick = null;
  labelBar(A);
  assert.equal(A.labelText, '');
  const [first, second] = getBoxMatches(A);
  cycleBoxMatch(1, 'A');
  assert.equal(A.labelText, first);
  cycleBoxMatch(1, 'A');
  assert.equal(A.labelText, second);
  assert.equal(A.matchPick, B.matchPick);
  A.widths['Sarah Kellen'] = A.w + 2.5;
  assert.ok(getBoxMatchInfo(A).near.some(e => e.key === 'Sarah Kellen'));
  setBoxMatch('A', 'Sarah Kellen');
  assert.equal(A.labelText, 'Sarah Kellen');
  assert.equal(B.matchPick, null, 'a folded single replaces both halves of a pair pin');
});

test('a single edit measures newly admitted halves on both sides, including an empty partner', async () => {
  const { A, B } = pairFixture();
  const shape = Shaping.widths;
  const widths = { Nadia: A.w, Marcinkova: B.w, MARCINKOVA: B.w };
  Shaping.widths = async ({ strings }) => ({ results: strings.map(s => ({ width: widths[s] || 150 })) });
  globalThis.ocrTestHypothesis = async () => ({ verdict: 'consistent' });
  try {
    A.nameSettings.startsWith = 'Z';
    await calculateAllWidths();
    assert.deepEqual(pairKeys(A), []);
    assert.equal(B.widths.Marcinkova, undefined);
    A.nameSettings.startsWith = '';
    await calculateWidthsForRedaction(A.id);
    assert.equal(B.widths.Marcinkova, B.w);
    assert.equal(B.verdicts.Marcinkova.verdict, 'consistent');
    assert.deepEqual(pairKeys(A), ['pair:Nadia|Marcinkova']);
    assert.deepEqual(pairKeys(B), pairKeys(A));
    A.nameSettings.formats[0].pattern = '{First} {LAST}';
    ownFormats(A.nameSettings);
    await calculateWidthsForRedaction(A.id);
    assert.deepEqual(pairKeys(B), ['pair:Nadia|MARCINKOVA', 'pair:Nadia|Marcinkova']);
    B.uppercase = true;
    await calculateWidthsForRedaction(B.id);
    assert.deepEqual(pairKeys(A), ['pair:Nadia|MARCINKOVA'], 'the partner now writes both spellings identically');
    assert.deepEqual(pairKeys(B), pairKeys(A));
    assert.deepEqual([A.labelText, B.labelText], ['Nadia', 'MARCINKOVA']);
  } finally {
    Shaping.widths = shape;
    delete globalThis.ocrTestHypothesis;
    utbState.boxes = [];
  }
});

test('moving a pinned half out of range releases and relabels the former partner', async () => {
  const shape = Shaping.widths;
  try {
    for (const kind of ['row', 'line']) {
      const { A, B } = pairFixture(kind);
      const widths = { Nadia: A.w, Marcinkova: B.w };
      Shaping.widths = async ({ strings }) => ({ results: strings.map(s => ({ width: widths[s] || 150 })) });
      await calculateAllWidths();
      setBoxMatch(A.id, 'pair:Nadia|Marcinkova');
      assert.deepEqual([A.labelText, B.labelText], ['Nadia', 'Marcinkova']);
      if (kind === 'row') A.x -= 50;
      else B.y += 80;
      rmRefreshMovedBars();
      assert.deepEqual([A.labelText, B.labelText], ['', ''], 'cleared before measuring');
      await tick();
      for (const b of [A, B]) {
        assert.equal(linkFor(b), null);
        assert.equal(b.matchPick, null);
        assert.equal(b.labelText, '');
        assert.deepEqual(pairKeys(b), []);
      }
    }
  } finally {
    Shaping.widths = shape;
    utbState.boxes = [];
  }
});

test('a pair is judged on both bars: contradicted anywhere is contradicted', async () => {
  const { A, B } = pairFixture('row');
  A.widths.Sarah = 40.0; B.widths.Kellen = 76.1;
  const tested = [];
  globalThis.ocrTestHypothesis = async (box, name) => {
    tested.push(`${box.id}:${name}`);
    if (box.id === 'A') return { verdict: 'consistent' };
    return { verdict: name === 'Kellen' ? 'contradicted' : 'consistent' };
  };
  await scoreMatches(A);
  await scoreMatches(B);
  assert.deepEqual(tested.sort(), ['A:Nadia', 'A:Sarah', 'B:Kellen', 'B:Marcinkova'], 'each half on its own bar, never the summed name');
  const entries = getBoxMatchInfo(A).entries;
  assert.deepEqual(entries.map(e => e.key), ['pair:Nadia|Marcinkova', 'pair:Sarah|Kellen'], 'the contradicted pair ranks last');
  assert.equal(getBoxMatchInfo(B).entries[0].name, 'Marcinkova');
  delete globalThis.ocrTestHypothesis;
});

test('without a refiner verdict no bar is linked', () => {
  const { A, B } = pairFixture('row');
  delete A.refineInfo;
  assert.equal(linkFor(A), null);
  assert.equal(linkFor(B), null);
  assert.deepEqual(getBoxMatchInfo(B).entries, []);
});

// ── Formats and lists ──────────────────────────────────────

// One spelling of an entry, as nameSpellings makes them.
const spelling = (v) => ({ first: null, middle: null, last: null, prefix: null, suffix: null, nickname: null, email: null, gender: null, ...v });
// What a pattern writes for one spelling: its variants' names, ' / ' between them.
const write = (pattern, v) => namesOfPattern(parseNamePattern(pattern), spelling(v)).join(' / ') || null;
const sarah = { first: 'Sarah', last: 'Kellen' };
const jeffrey = { first: 'Jeffrey', middle: 'E', last: 'Epstein' };

test('a format writes each part as its token is written; a missing name drops out with its separator', () => {
  assert.equal(write('{First} {Last}', sarah), 'Sarah Kellen');
  assert.equal(write('{LAST}, {First}', sarah), 'KELLEN, Sarah');
  assert.equal(write('{F}. {Last}', sarah), 'S. Kellen');
  assert.equal(write('{first}.{last}', sarah), 'sarah.kellen');
  assert.equal(write('{f}{last}', sarah), 'skellen');
  // one name of two (a business, a mononym): the same under every format, never a lone initial
  const club = { last: 'Aspen Club' };
  assert.equal(write('{First} {Last}', club), 'Aspen Club');
  assert.equal(write('{LAST}, {First}', club), 'ASPEN CLUB');
  assert.equal(write('{Last}, {F}.', club), 'Aspen Club');
  assert.equal(write('{First}', club), null);
  assert.equal(write('{F}. {Last}', { first: 'Abby' }), null);
  // a title, suffix or nickname is only written for an entry that has one
  assert.equal(write('{Title} {Last}', sarah), null);
  assert.equal(write('{Title} {Last}', { ...sarah, prefix: 'Ms.' }), 'Ms. Kellen');
  assert.match(parseNamePattern('{First} {Muddle}').error, /Muddle/);
  assert.ok(parseNamePattern('Kellen').error, 'a pattern needs a part');
  assert.equal(nameFormatLabel('{LAST}, {First}'), 'LAST, First');
});

test('the new parts: a middle name, an address and its halves, Mr or Ms by a recorded gender', () => {
  assert.equal(write('{First} {Middle} {Last}', { ...jeffrey, middle: 'Edward' }), 'Jeffrey Edward Epstein');
  assert.equal(write('{F}. {M}. {Last}', jeffrey), 'J. E. Epstein');
  assert.equal(write('{First} {M}. {Last}', sarah), null, 'no middle name, nothing written');
  const mail = { ...jeffrey, email: 'jeevacation@gmail.com' };
  assert.equal(write('{Email}', mail), 'jeevacation@gmail.com');
  assert.equal(write('{User}', mail), 'jeevacation');
  assert.equal(write('{first}.{last}@{Domain}', mail), 'jeffrey.epstein@gmail.com');
  assert.equal(write('{EMAIL}', mail), 'JEEVACATION@GMAIL.COM');
  assert.equal(write('{Email}', jeffrey), null);
  assert.equal(write('{Mr|Ms}. {Last}', { ...jeffrey, gender: 'm' }), 'Mr. Epstein');
  assert.equal(write('{Mr|Ms}. {Last}', { ...sarah, gender: 'f' }), 'Ms. Kellen');
  assert.equal(write('{Mr|Ms}. {Last}', sarah), null, 'no gender recorded, no Mr or Ms');
  assert.equal(write('{MRS} {LAST}', { ...sarah, gender: 'f' }), 'MRS KELLEN');
});

test('optional groups and choices spell one pattern out into several', () => {
  assert.equal(parseNamePattern('{First}[ {M}.] {Last}').variants.length, 2);
  assert.equal(write('{First}[ {M}.] {Last}', jeffrey), 'Jeffrey Epstein / Jeffrey E. Epstein');
  assert.equal(write('{First}[ {M}.] {Last}', sarah), 'Sarah Kellen', 'the variant without the middle name writes everyone else');
  assert.equal(write('[{Title} ]{First} {Last}', { ...sarah, prefix: 'Ms.' }), 'Sarah Kellen / Ms. Sarah Kellen');
  assert.equal(write('{First|Nick} {Last}', { ...sarah, nickname: 'Sissy' }), 'Sarah Kellen / Sissy Kellen');
  assert.equal(write('{First|F.} {Last}', sarah), 'Sarah Kellen / S. Kellen', 'a choice carries its own text');
  assert.equal(write('{F}[.] {Last}', sarah), 'S Kellen / S. Kellen', 'text alone can be optional');
  assert.equal(parseNamePattern('{First}[ {M}.[ ({Nick})]] {Last}').variants.length, 3, 'groups nest');
  assert.equal(parseNamePattern('{First|First} {Last}').variants.length, 1, 'the same variant twice is one');
  assert.equal(write('{Last} \\[{First}\\]', sarah), 'Kellen [Sarah]', 'a \\ writes a sign as it stands');
  for (const [pattern, error] of [
    ['{First} [{Last}', /\[/], ['{First}] {Last}', /\]/], ['{First {Last}', /\{/], ['{First} {Last}}', /\}/],
    ['{First|}', /no part/], ['{First}|{Last}', /\|/], ['{Frist} {Last}', /Frist/], ['{Last}\\', /\\/],
    ['{First|Nick|F}{Last|L}[a][b][c][d]', /96 variants/],
  ]) assert.match(parseNamePattern(pattern).error || '', error, pattern);
  assert.ok(parseNamePattern('{First|Nick|F}{Last|L}[a][b][c][d]').tree, 'too many variants is still a tree the pills can show');
});

test('the pills write a pattern back as it was', () => {
  for (const p of [...NAME_FORMAT_PRESETS, '{Last} \\[{First}\\]', '{First}[ {M}.[ ({Nick})]] {Last}', '{(Nick)|F.} {Last}']) {
    assert.equal(patternOfNameTree(parseNamePattern(p).tree), p);
  }
  assert.equal(patternOfNameTree(parseNamePattern('{ Last }').tree), '{Last}', 'spaces in braces are not kept');
});

test('an empty text input can restore a separator inside an optional group until blur', () => {
  const s = state.nameSettings, f = s.formats[0];
  const row = { dataset: { fid: f.id }, querySelector: () => null };
  const pop = { dataset: { path: '1.0' } };
  const input = { dataset: { act: 'text-input' }, closest: sel => sel === '.rm-pop' ? pop : row };
  const type = value => { input.value = value; rmOnInput({ target: input }); return f.pattern; };
  const saved = structuredClone(s);
  try {
    f.pattern = '{First}[, {M}.] {Last}';
    assert.equal(type(','), '{First}[,{M}.] {Last}');
    assert.equal(type(''), '{First}[{M}.] {Last}');
    assert.equal(type(' '), '{First}[ {M}.] {Last}');
    assert.equal(type(''), '{First}[{M}.] {Last}');
    rmOnChange({ target: input });
    assert.equal(f.pattern, '{First}[{M}.] {Last}', 'blur leaves the adjacent part alone');
  } finally {
    cancelSettingsChange(null);
    rmUi.pill = null;
    state.nameSettings = saved;
  }
});

test('what the pills do to a tree: optional, required, remove, move, add', () => {
  const edit = (pattern, fn) => {
    const tree = structuredClone(parseNamePattern(pattern).tree);
    const out = fn(tree);
    return [patternOfNameTree(tree), out];
  };
  // optional: a part with the text before it and the full stop clinging to it — first in its run, the text after it
  assert.deepEqual(edit('{First} {M}. {Last}', t => nameTreeWrap(t, [2])), ['{First}[ {M}.] {Last}', [1, 1]]);
  assert.deepEqual(edit('{Title} {First} {Last}', t => nameTreeWrap(t, [0])), ['[{Title} ]{First} {Last}', [0, 0]]);
  assert.deepEqual(edit('{First} {Last}, {Suffix}', t => nameTreeWrap(t, [4]))[0], '{First} {Last}[, {Suffix}]');
  assert.deepEqual(edit('{F}. {Last}', t => nameTreeWrap(t, [1]))[0], '{F}[. ]{Last}', 'text alone');
  assert.deepEqual(edit('{First}[ {M}.] {Last}', t => nameTreeUnwrap(t, [1]))[0], '{First} {M}. {Last}');
  // remove: a part goes with the text after it, or — last — the text before it; an emptied group goes
  assert.equal(edit('{First} {M}. {Last}', t => nameTreeRemove(t, [2]))[0], '{First} {Last}');
  assert.equal(edit('{Last}, {First}', t => nameTreeRemove(t, [2]))[0], '{Last}');
  assert.equal(edit('{Title} {First} {Last}', t => nameTreeRemove(t, [0]))[0], '{First} {Last}');
  assert.equal(edit('{First}[ {M}.] {Last}', t => nameTreeRemove(t, [1, 1]))[0], '{First} {Last}');
  // Steps and caret drops leave the separators in place unless moving text itself.
  assert.deepEqual(edit('{Last}, {First}', t => nameTreeStep(t, [2], -1)), ['{First}, {Last}', [0]]);
  assert.deepEqual(edit('{First} {Last}', t => nameTreeStep(t, [1], 1)), ['{First}{Last} ', [2]]);
  assert.deepEqual(edit('{First} {Last}', t => nameTreeStep(t, [0], -1)), ['{First} {Last}', [0]], 'nowhere to go');
  assert.deepEqual(edit('{First} {Last}', t => nameTreeMove(t, 2, 0)), ['{Last} {First}', 0]);
  assert.deepEqual(edit('{Last}, {First}', t => nameTreeMove(t, 0, 3)), ['{First}, {Last}', 2]);
  assert.deepEqual(edit('{First} {Middle}-{Last}', t => nameTreeMove(t, 4, 0)), ['{Last} {First}-{Middle}', 0]);
  assert.deepEqual(edit('{First} {Middle}-{Last}', t => nameTreeMove(t, 0, 4)), ['{Middle} {First}-{Last}', 2]);
  assert.deepEqual(edit('{First}{Last}', t => nameTreeMove(t, 0, 2)), ['{Last}{First}', 1]);
  assert.deepEqual(edit('{First} {Last}', t => nameTreeMove(t, 1, 3)), ['{First}{Last} ', 2]);
  // the palette: where a part usually goes, optional when only some entries have it
  assert.deepEqual(edit('{First} {Last}', t => nameTreeAdd(t, 'middleInitial')), ['{First}[ {M.}] {Last}', [1, 1]]);
  assert.equal(edit('{First} {Last}', t => nameTreeAdd(t, 'prefix'))[0], '[{Title} ]{First} {Last}');
  assert.equal(edit('{First} {Last}', t => nameTreeAdd(t, 'mr|ms'))[0], '[{Mr|Ms} ]{First} {Last}');
  assert.equal(edit('{First} {Last}', t => nameTreeAdd(t, 'suffix'))[0], '{First} {Last}[ {Suffix}]');
  assert.equal(edit('', t => nameTreeAdd(t, 'email'))[0], '{Email}', 'alone, nothing to be optional beside');
  assert.equal(edit('{First} {Last}', t => nameTreeAdd(t, 'last', 0))[0], '{Last} {First} {Last}', 'dropped where it was dropped');
  assert.deepEqual(edit('{First}', t => nameTreeAdd(t, 'text')), ['{First} ', [1]]);
  // a choice's word, and what "or" offers next
  assert.equal(nameAltOf('firstInitial', 'lower').word, 'f');
  assert.equal(nameAltOf('last', 'upper').word, 'LAST');
  assert.equal(nameAltKase(nameAltOf('firstInitial', 'upper')), 'as', 'a capital initial is as written');
  assert.equal(nameAltNext({ alts: [nameAltOf('first')] }), 'nickname');
  assert.equal(nameAltNext({ alts: [nameAltOf('mr'), nameAltOf('ms')] }), 'mrs');
});

test('the default format makes the same names from names.json as the old Full name did', () => {
  const people = JSON.parse(fs.readFileSync(path.join(root, 'names.json'), 'utf8'));
  useNames(people);
  const old = new Set();
  for (const p of people) {
    if (p.first.length && p.last.length) for (const f of p.first) for (const l of p.last) old.add(`${f} ${l}`);
    else for (const s of p.first.length ? p.first : p.last) old.add(s);
  }
  const made = new Set(makeNames(defaultNameSettings()).keys());
  assert.equal(made.size, old.size);
  assert.deepEqual([...made].filter(s => !old.has(s)), []);
});

test('lists: businesses are off until switched on; headings and plain strings; typed names; the hidden', () => {
  assert.equal(nameList('businesses').on, false);
  assert.equal(nameEntry({ first: [], last: ['BRAZIL'], note: 'section heading' }), null);
  assert.deepEqual(nameEntry('jeevacation@gmail.com'), { text: 'jeevacation@gmail.com' }, 'a plain string is written as it stands');
  assert.deepEqual(typedNameEntry('Ghislaine de Rothschild').last, ['Rothschild']);
  assert.deepEqual(typedNameEntry('Ghislaine').last, ['Ghislaine']);
  assert.equal(typedNameEntry('a@b.org').text, 'a@b.org');
  useNames([person('Sarah', 'Kellen'), 'x@y.org']);
  const s = { ...defaultNameSettings(), formats: [{ id: 'f1', pattern: '{LAST}, {First}', on: true }] };
  assert.deepEqual([...makeNames(s).keys()], ['KELLEN, Sarah', 'x@y.org']);
  state.hiddenEntries.add('people:0');
  assert.deepEqual([...makeNames(s).keys()], ['x@y.org']);
});

test('entries: a middle name, addresses and a gender are read; a spelling that writes the middle name is not given it again', () => {
  const e = nameEntry({ first: ['Jeffrey', 'Jeffrey E.'], middle: 'E', last: ['Epstein'], gender: 'M', email: 'jeevacation@gmail.com' });
  assert.deepEqual([e.middle, e.gender, e.email], [['E'], 'm', ['jeevacation@gmail.com']]);
  assert.deepEqual(['female', 'Woman', 'male', 'nonbinary', '', null].map(nameGender), ['f', 'f', 'm', 'x', null, null]);
  assert.ok(nameEntry({ first: [], last: [], email: ['a@b.org'] }), 'an address alone is an entry');
  useNames([person(['Jeffrey', 'Jeffrey E.'], 'Epstein', { middle: 'E' })]);
  const names = (...patterns) => [...makeNames({ ...defaultNameSettings(), formats: patterns.map((pattern, i) => ({ id: `f${i}`, pattern, on: true })) }).keys()].sort();
  assert.deepEqual(names('{First} {M}. {Last}'), ['Jeffrey E. Epstein'], 'not "Jeffrey E. E. Epstein"');
  assert.deepEqual(names('{First}[ {M}.] {Last}'), ['Jeffrey E. Epstein', 'Jeffrey Epstein']);
  assert.deepEqual(names('{F}. {M}. {Last}'), ['J. E. Epstein']);
});

test('the gender filter: women, men, and those with none recorded', () => {
  useNames([person('Sarah', 'Kellen', { gender: 'f' }), person('Jeffrey', 'Epstein', { gender: 'm' }), person('Lex', 'Wexner')], ['Ghislaine Maxwell']);
  const names = (gender) => [...makeNames({ ...defaultNameSettings(), gender }).keys()].sort();
  assert.deepEqual(names({ f: true, m: true, x: true }), ['Ghislaine Maxwell', 'Jeffrey Epstein', 'Lex Wexner', 'Sarah Kellen']);
  assert.deepEqual(names({ f: true, m: false, x: false }), ['Sarah Kellen']);
  assert.deepEqual(names({ f: false, m: true, x: true }), ['Ghislaine Maxwell', 'Jeffrey Epstein', 'Lex Wexner'], 'a typed name has no gender recorded');
  assert.equal(matchesGenderFilter({ text: 'a@b.org' }, { gender: { f: true, m: true, x: false } }), false);
  assert.deepEqual(completeNameSettings({ formats: [] }).gender, { f: true, m: true, x: true }, 'old settings let everyone through');
});

test('names.json: every person has the new fields, filled only where the list says', () => {
  const people = JSON.parse(fs.readFileSync(path.join(root, 'names.json'), 'utf8'));
  for (const p of people) assert.ok('middle' in p && 'gender' in p && Array.isArray(p.email), `${p.first[0]} ${p.last[0]}`);
  // a gender from a title that gives one (Mr, Lady, Prince …) on an entry of one person
  const MEN = /^(mr|sir|lord|prince|sultan|sheikh|senor|viscount|baron|earl|duke|marquess)\.?$/i;
  const WOMEN = /^(ms|mrs|miss|lady|princess|viscountess|duchess|baroness)\.?$/i;
  for (const p of people.filter(x => x.gender)) assert.ok((p.gender === 'm' ? MEN : WOMEN).test(p.prefix || ''), `${p.last[0]}: ${p.gender} beside ${p.prefix}`);
  assert.equal(people.find(p => p.last[0] === 'Bamford').gender, null, 'Sir Anthony and Carole Bamford are two people');
  // a middle initial where a spelling of the first name writes it
  for (const p of people.filter(x => x.middle)) assert.ok(p.first.includes(`${p.first[0]} ${p.middle}.`), `${p.first[0]} ${p.last[0]}`);
});

test('the ℹ card: an entry\'s full name, its other spellings, its links', () => {
  const jeffrey = nameEntry({ first: ['Jeffrey', 'Jeffrey E.'], middle: 'E', last: ['Epstein'], links: { 'adress-book': 'p64' } });
  assert.equal(nameEntryFull(jeffrey), 'Jeffrey E. Epstein');
  assert.deepEqual(nameEntryAlso(jeffrey), [], '"Jeffrey E. Epstein" is the full name already');
  assert.equal(nameEntryFull(nameEntry({ first: ['Abdul'], last: ['Alianizi'], prefix: 'Dr' })), 'Dr Abdul Alianizi');
  assert.equal(nameEntryFull(nameEntry({ first: [], last: ['Aspen Club'] })), 'Aspen Club');
  assert.deepEqual(nameEntryAlso(nameEntry({ first: ['David'], last: ['Howell', 'Evans'], nickname: 'The Edge' })), ['David Evans', '“The Edge”']);
  assert.deepEqual(nameEntryAlso(nameEntry({ first: ['Elizabeth', 'Libit'], last: ['Johnson'], nickname: 'Libit' })), ['Libit Johnson'], 'a nickname that is a spelling already');
  assert.deepEqual(nameEntryLinks(jeffrey), [{ kind: 'book', text: 'Address book, page 64', href: `${NAME_ADDRESS_BOOK}#page=64` }]);
  assert.deepEqual(nameEntryLinks(nameEntry({ last: ['X'], links: { 'adress-book': 'back cover' } })), [{ kind: 'book', text: 'Address book, back cover' }], 'no page: no link');
  // Wikipedia: the link's fragment, or the last name when it is empty; an anchor has no spaces
  const wiki = (last, fragment) => nameEntryLinks(nameEntry({ first: ['A'], last: [last], links: { wiki: fragment } }))[0].href;
  assert.equal(wiki('Dubin', ''), `${NAME_WIKI_LIST}#Dubin`);
  assert.equal(wiki('Andersson', 'Andersson-Dubin'), `${NAME_WIKI_LIST}#Andersson-Dubin`);
  assert.equal(wiki('Perry Lang', ''), `${NAME_WIKI_LIST}#Perry_Lang`);
  // another key: an http(s) address is a link, anything else text — never a script
  assert.deepEqual(nameEntryLinks(nameEntry({ last: ['X'], links: { site: 'https://example.org/x', bad: 'javascript:alert(1)', 'adress-book': '' } })),
    [{ kind: 'web', text: 'site', href: 'https://example.org/x' }, { kind: 'text', text: 'bad: javascript:alert(1)' }]);
  assert.deepEqual(nameEntry({ last: ['X'], links: ['p1'] }).links, {}, 'links are an object or nothing');
});

test('the ℹ card shows each entry that writes a name, a pair\'s one, and what a list holds as text', () => {
  useNames([
    person(['Abraham', 'Abe'], 'Gosman', { links: { 'adress-book': 'p15' } }),
    person('Abe', 'Gosman', { prefix: 'Mr', gender: 'm', email: ['abe@<b>.org'], links: { 'adress-book': 'p70', wiki: '' } }),
  ]);
  const box = bar({ widths: { 'Abe Gosman': 120.5 } });
  const abe = getBoxMatchInfo(box).entries.find(e => e.name === 'Abe Gosman');
  assert.deepEqual(rmInfoEntries(box, abe).map(x => nameEntryFull(x.entry)), ['Abraham Gosman', 'Mr Abe Gosman']);
  const html = rmInfoHtml(box, abe);
  for (const s of ['Abraham Gosman', 'also Abe Gosman', 'Mr Abe Gosman', '>Man<', '>People<', 'abe@&lt;b&gt;.org',
                   'Address book, page 15', 'Address book, page 70', `href="${NAME_WIKI_LIST}#Gosman" target="_blank" rel="noopener noreferrer"`]) {
    assert.ok(html.includes(s), s);
  }
  assert.ok(!html.includes('abe@<b>'), 'a list\'s text is never markup');
  // more than three entries: the rest are counted
  useNames(Array.from({ length: 5 }, () => person('Abe', 'Gosman')));
  assert.match(rmInfoHtml(box, abe), /and 2 more entries write this name/);
  // a pair reading: the one person whose halves fit the two bars
  const { A } = pairFixture('row');
  const pair = getBoxMatchInfo(A).entries[0];
  assert.deepEqual(rmInfoEntries(A, pair).map(x => nameEntryFull(x.entry)), ['Nadia Marcinkova']);
  assert.match(rmInfoHtml(A, pair), /also Nada Marcinkova/);
});

test('a cut-off e-mail address is written by no format, and the ℹ card marks it', () => {
  const e = nameEntry({ first: ['James'], last: ['Cayne'], email: ['jcayne@', 'jc@bear.com', 'katie@fordmanagement.', 'm@bostonproperti'] });
  assert.deepEqual([e.email, e.emailCut], [['jc@bear.com'], ['jcayne@', 'katie@fordmanagement.', 'm@bostonproperti']]);
  useNames([person('James', 'Cayne', { email: ['jcayne@', 'jc@bear.com'] })]);
  const names = (pattern) => [...makeNames({ ...defaultNameSettings(), formats: [{ id: 'f', pattern, on: true }] }).keys()];
  assert.deepEqual(names('{Email}'), ['jc@bear.com']);
  assert.deepEqual(names('{Domain}'), ['bear.com']);
  const box = bar({ widths: { 'James Cayne': 120.5 } });
  const html = rmInfoHtml(box, getBoxMatchInfo(box).entries[0]);
  assert.match(html, /jcayne@ <span class="rm-info-cut"[^>]*>cut off</);
  assert.ok(!/jc@bear\.com <span class="rm-info-cut"/.test(html));
  const people = JSON.parse(fs.readFileSync(path.join(root, 'names.json'), 'utf8')).map(nameEntry).filter(Boolean);
  assert.ok(people.every(p => p.email.every(a => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(a))), 'names.json: only whole addresses are written');
});

test('the ℹ card says how a reading fits: width against the bar, the page, a near miss, a pair\'s other bar', () => {
  useNames(WIDTH_PEOPLE);
  const box = bar();
  box.verdicts = { 'Sarah Kellen': { verdict: 'consistent' } };
  const info = getBoxMatchInfo(box);
  const sarah = info.entries.find(e => e.name === 'Sarah Kellen');
  const html = rmInfoHtml(box, sarah, info.loose);
  assert.match(html, /120\.44 px, <b>−0\.06<\/b> against the bar/);
  assert.match(html, /Page: consistent/);
  assert.match(rmInfoHtml(box, { ...sarah, near: true }), /Outside the pen lattice/);
  assert.doesNotMatch(rmInfoHtml(box, { ...sarah, near: true }, true), /Outside the pen lattice/, 'not on a loose list: there all are near');
  const { A } = pairFixture('row');
  assert.match(rmInfoHtml(A, getBoxMatchInfo(A).entries[0]), /One name over two bars: Nadia Marcinkova<\/div><div>The bar to the right holds Marcinkova/);
  box.verdicts = null;
});

test('the lists\' links: an address-book page is a page, a Wikipedia link a section of the list', () => {
  const read = f => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')).map(nameEntry).filter(Boolean);
  const links = [...read('names.json'), ...read('contacts-businesses.json')].flatMap(nameEntryLinks);
  assert.ok(links.some(l => l.kind === 'book') && links.some(l => l.kind === 'wiki'));
  for (const l of links) {
    if (l.kind === 'book') assert.match(`${l.text} ${l.href}`, /^Address book, page (\d+) https:\/\/\S+\.pdf#page=\1$/);
    if (l.kind === 'wiki') assert.match(l.href, /^https:\/\/en\.wikipedia\.org\/wiki\/List_of_people_named_in_the_Epstein_files#[^#\s]+$/);
  }
});

test('two bars: the halves of a middle initial, a choice of parts; a pair needs both bars\' gender filters', () => {
  const { A, B } = pairFixture('row');
  const keep = utbState.boxes; utbState.boxes = [];
  setNameList('people', [...PERSONS, person('Jeffrey', 'Epstein', { middle: 'E', gender: 'm', nickname: 'Jeff' })]);
  utbState.boxes = keep;
  for (const box of [A, B]) box.nameSettings.formats = [{ id: 'f1', pattern: '{First|Nick}[ {M}.] {Last}', on: true }];
  A.widths['Jeffrey E.'] = 40.0; A.widths.Jeff = 39.0; B.widths.Epstein = 76.0;
  // "Jeffrey E." (the middle initial goes with the first half) and "Jeff" (the nickname) fit A
  assert.deepEqual(pairKeys(A).sort(), ['pair:Jeffrey E.|Epstein', 'pair:Jeff|Epstein', 'pair:Nadia|Marcinkova']);
  A.nameSettings.gender = { f: true, m: false, x: true };
  assert.deepEqual(pairKeys(A), ['pair:Nadia|Marcinkova'], 'a man on one bar\'s filter is no pair, whatever the other bar lets through');
  const halves = p => nameVariantHalves(parseNamePattern(p).variants[0])?.map(h => nameFromPattern(h, spelling(sarah)));
  assert.deepEqual(halves('{F}. {Last}'), ['S.', 'Kellen'], 'an initial\'s full stop goes with it');
  assert.equal(halves('{Title}. {Last}'), undefined, 'a title is no name of its own');
});

test('each bar has its own settings, copied from the defaults; Apply to all bars copies one bar\'s', () => {
  useNames(WIDTH_PEOPLE);
  const A = bar({ id: 'pA' }), B = bar({ id: 'pB' });
  utbState.boxes.push(A, B);
  ensureBoxNameSettings(A).formats[0].pattern = '{LAST}, {First}';
  assert.equal(ensureBoxNameSettings(B).formats[0].pattern, '{First} {Last}', 'B keeps its own');
  assert.ok(getBoxCandidates(A).includes('KELLEN, Sarah'));
  for (const s of [A.nameSettings, B.nameSettings]) Object.assign(s, { field: 'surname', capitals: true });
  try {
    utbState.selectedId = 'pA';
    applyNameFormatToAll();
    assert.equal(B.nameSettings.formats[0].pattern, '{LAST}, {First}');
    assert.equal(state.nameSettings.formats[0].pattern, '{LAST}, {First}', 'and new bars');
    for (const s of [A.nameSettings, B.nameSettings, state.nameSettings]) {
      assert.equal(s.own, true);
      assert.equal(s.field, null);
      assert.equal(s.capitals, false, 'no inferred capitals left after Apply to all bars');
    }
  } finally {
    utbState.selectedId = null;
    state.nameSettings = defaultNameSettings();
    utbState.boxes = [];
  }
});

test('every spelling counts by default', () => {
  assert.deepEqual(defaultNameSettings().aliases, { first: true, last: true });
});

test('starts-with / ends-with filter takes several letters, case-insensitive', () => {
  assert.equal(matchesLetterFilter('Sarah Kellen', { startsWith: 'sa', endsWith: 'LLEN' }), true);
  assert.equal(matchesLetterFilter('Sarah Kellen', { startsWith: 'j' }), false);
  assert.equal(matchesLetterFilter('Sarah Kellen', {}), true);
  assert.equal(matchesLetterFilter('', { startsWith: 's' }), false);
});

let failed = 0;
test('a font name from the page cannot leave its CSS string (control characters go)', () => {
  // a PDF's font name /A#0a;background:url(//a.co/x); — a newline ended the
  // quoted family, and the rest became a declaration that fetched a.co
  const css = rmFamily({ fontFamily: 'A\n;background:url(//a.co/x);' });
  assert.ok(!/[\u0000-\u001f\u007f]/.test(css), JSON.stringify(css));
  assert.match(css, /^font-family:&quot;[^"]*&quot;$/);
  assert.equal(css.split('&quot;').length, 3, 'one quoted family, nothing after it');
  assert.equal(rmFamily({ fontFamily: 'Times New Roman' }), 'font-family:&quot;Times New Roman&quot;');
});

test('hiding a two-bar reading hides every entry that writes it (a list may hold a person twice)', () => {
  const { A, B } = pairFixture('row');
  const keep = utbState.boxes; utbState.boxes = [];
  setNameList('people', [...PERSONS, person('Nadia', 'Marcinkova')]);   // names.json holds Nadia Marcinkova three times
  utbState.boxes = keep;
  assert.deepEqual(pairKeys(A), ['pair:Nadia|Marcinkova']);
  assert.equal(getBoxMatchInfo(A).entries[0].origins.length, 2, 'both entries write the reading');
  hideMatch(A.id, 'pair:Nadia|Marcinkova');
  assert.deepEqual(pairKeys(A), [], 'no other entry brings it back');
  assert.deepEqual(pairKeys(B), []);
});

const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

test('fast edits on two bars and the defaults each measure their own settings after deselection', async () => {
  useNames([person(null, 'Bob'), person(null, 'Ada')]);
  const a = bar({ x: 20, w: 40 }), b = bar({ x: 140, w: 30 });
  utbState.boxes = [a, b];
  const saved = state.nameSettings;
  try {
    await calculateAllWidths();
    assert.deepEqual([a.labelText, b.labelText], ['Bob', 'Ada']);
    utbState.selectedId = null;
    state.nameSettings = { ...defaultNameSettings(), startsWith: 'A' };
    nameSettingsChangedSoon();
    await selectRedaction(a.id);
    rmOnInput({ target: { id: 'ns-starts-with', value: 'A' } });
    await selectRedaction(b.id);
    rmOnInput({ target: { id: 'ns-ends-with', value: 'b' } });
    utbState.selectedId = null;
    await tick(300);
    assert.deepEqual([a.labelText, b.labelText], ['', '']);
    assert.deepEqual(Object.keys(a.widths), ['Ada']);
    assert.deepEqual(Object.keys(b.widths), ['Bob']);
    assert.deepEqual(state.candidates, ['Ada']);
    assert.equal(_settingsSoon.size, 0);
  } finally {
    state.nameSettings = saved;
    utbState.selectedId = null;
    utbState.boxes = [];
  }
});

test('new OCR letters replace or clear automatic filters and respect explicit edits on either side', async () => {
  useNames([person(null, 'Bob'), person(null, 'Ada')]);
  const b = bar({ w: 40 });
  utbState.boxes = [b];
  utbState.selectedId = b.id;
  const refine = async (left, right) => {
    const remnants = [{ side: 'left', text: left }, { side: 'right', text: right }].filter(r => r.text);
    PDFHooks.emit('redaction:refined', { boxId: b.id, remnants });
    await tick();
  };
  try {
    await refine('A', 'a');
    assert.deepEqual(getBoxCandidates(b), ['Ada']);
    await refine('B', 'b');
    assert.equal(b.labelText, 'Bob');
    assert.deepEqual(getBoxCandidates(b), ['Bob']);
    await refine('', '');
    assert.deepEqual(getBoxCandidates(b), ['Bob', 'Ada']);
    await refine('B', 'b');
    rmOnInput({ target: { id: 'ns-starts-with', value: '' } });
    await refine('B', 'a');
    assert.equal(b.nameSettings.startsWith, '', 'a deliberate clear stays clear');
    assert.equal(b.nameSettings.endsWith, 'a', 'the other side still follows the reader');
    rmOnInput({ target: { id: 'ns-ends-with', value: 'da' } });
    await refine('B', '');
    assert.equal(b.nameSettings.endsWith, 'da');
    assert.deepEqual(getBoxCandidates(b), ['Ada']);
  } finally {
    cancelSettingsChange(b);
    utbState.selectedId = null;
    utbState.boxes = [];
  }
});

test('Add Box measures with the selected line style and preserves a zero tolerance', async () => {
  useNames([person(null, 'Ada')]);
  const shape = Shaping.widths, tol = els.tol;
  globalThis.UnifiedTextBox = class {
    constructor(data) { Object.assign(this, data, { id: `manual${++n}` }); }
  };
  utbState.addBox = b => { utbState.boxes.push(b); return b; };
  const measured = [];
  Shaping.widths = async req => {
    measured.push([req.family, req.size, req.bold, req.italic]);
    return shape(req);
  };
  try {
    for (const [style, value, expected] of [
      [{ bold: true, italic: true }, null, 3],
      [{ bold: true }, '0', 0],
      [{ italic: true }, '0.7', .7],
      [undefined, '', 3],
    ]) {
      els.tol = value == null ? null : { value };
      createNewRedaction(1, 20, 40, 30, 20, 'L1', 'Verdana', 14, style);
      await tick();
      const b = utbState.getBox(utbState.selectedId);
      assert.equal(effectiveTolerance(b), expected);
      assert.deepEqual(measured.shift(), ['Verdana', 14, !!style?.bold, !!style?.italic]);
    }
  } finally {
    Shaping.widths = shape;
    els.tol = tol;
    utbState.selectedId = null;
    utbState.boxes = [];
    delete utbState.addBox;
    delete globalThis.UnifiedTextBox;
  }
});

test('a name the shaper gave no width fits no bar, and a shaper that fails says so', async () => {
  // the shaper's 0 for a name it could not measure fitted every bar under the redactor's padding
  useNames([person('Aaron', 'Kwok'), person(null, 'Ada')]);
  const box = bar({ w: 5.5, widths: {} });
  utbState.boxes = [box];
  await calculateWidthsForRedaction(box.id);
  assert.deepEqual(box.widths, { Ada: 30.0 }, 'Aaron Kwok has no width, not 0');
  assert.deepEqual(getBoxMatches(box), []);
  assert.equal(box.widthError, null);
  const real = Shaping.widths;
  Shaping.widths = async () => { throw new Error('fonts.json 404'); };
  try { await calculateWidthsForRedaction(box.id); } finally { Shaping.widths = real; }
  assert.deepEqual(box.widths, {});
  assert.equal(box.widthError, 'fonts.json 404', 'the panel says why nothing was compared');
});

test('pasting many names is linear, and a name pasted twice is one', () => {
  useNames([]);
  const names = Array.from({ length: 30000 }, (_, i) => `Name${i} Last${i}`);
  const t0 = performance.now();
  assert.equal(addCustomNames([...names, names[5]]), 30000);
  const ms = performance.now() - t0;
  assert.ok(ms < 3000, `${Math.round(ms)} ms`);   // the search per name took ~8 s here at this size
  assert.equal(addCustomNames(names.slice(0, 10)), 0);
  useNames([]);
});

test('only the newest scoring of a bar writes its verdicts', async () => {
  useNames(WIDTH_PEOPLE);
  const box = bar();
  utbState.boxes = [box];
  let slow = true;
  globalThis.ocrTestHypothesis = async () => { const was = slow; if (was) await tick(30); return { verdict: was ? 'consistent' : 'contradicted' }; };
  try {
    const older = scoreMatches(box);     // the old geometry's scoring, still running …
    await tick(5);
    slow = false;
    await scoreMatches(box);             // … when the bar was judged again
    await older;
  } finally { delete globalThis.ocrTestHypothesis; }
  const v = Object.values(box.verdicts).map(x => x.verdict);
  assert.ok(v.length && v.every(x => x === 'contradicted'), JSON.stringify(v));
});

test('undo and redo of a resize measure whole-line offsets against the restored width', async () => {
  useNames([person(null, 'Ada')]);
  const box = bar({ w: 120 });
  utbState.boxes = [box];
  const measured = [];
  globalThis.ocrMeasureWidths = async b => {
    measured.push(b.w);
    return { face: 'times16', rule: 'links', widths: [b.w + .04] };
  };
  try {
    await calculateWidthsForRedaction(box.id);
    for (const w of [100, 120]) {
      box.w = w;
      updateAllMatchesView(box.id);
      updateAllMatchesView();
      await tick();
      assert.equal(box.widths.Ada, w + .04);
      assert.deepEqual(getBoxMatches(box), ['Ada']);
      assert.equal(box.labelText, 'Ada');
    }
    assert.deepEqual(measured, [120, 100, 120]);
  } finally { delete globalThis.ocrMeasureWidths; }
});

test('live resize previews plain advances and waits for release to measure or score again', async () => {
  useNames([person(null, 'Bob')]);
  const box = bar({ w: 40 });
  utbState.boxes = [box];
  const measured = [], judged = [];
  globalThis.ocrMeasureWidths = async b => {
    measured.push(b.w);
    return { face: 'times16', widths: [HB.Bob] };
  };
  globalThis.ocrTestHypothesis = async b => {
    judged.push(b.w);
    return { verdict: 'consistent' };
  };
  try {
    await calculateWidthsForRedaction(box.id);
    rmResizing = box.id;
    for (const w of [35, 39]) {
      box.w = w;
      updateAllMatchesView(box.id);
      await tick();
      assert.equal(box.verdicts, null);
      assert.equal(box.labelText, w === 35 ? '' : 'Bob');
    }
    rmResizing = null;
    await calculateWidthsForRedaction(box.id);
    assert.deepEqual(measured, [40, 39]);
    assert.deepEqual(judged, [40, 39]);
  } finally {
    rmResizing = null;
    delete globalThis.ocrMeasureWidths;
    delete globalThis.ocrTestHypothesis;
  }
});

test('moving a bar drops its old pixel verdict before relabelling, including a grouped drag', async () => {
  useNames([person(null, 'Bob')]);
  const box = bar({ x: 20, w: 40 }), other = bar({ x: 100, w: 40 });
  utbState.boxes = [box, other];
  const judged = [];
  globalThis.ocrTestHypothesis = async b => {
    judged.push([b.x, b.y]);
    return { verdict: b.x === 30 && !b.y ? 'contradicted' : 'consistent' };
  };
  try {
    await calculateWidthsForRedaction(box.id);
    await calculateWidthsForRedaction(other.id);
    assert.equal(box.labelColor, VERDICT_COLOR.consistent);
    box.x = 30;
    updateAllMatchesView(box.id);
    assert.equal(box.verdicts, null);
    assert.notEqual(box.labelColor, VERDICT_COLOR.consistent);
    await tick();
    assert.equal(box.verdicts.Bob.verdict, 'contradicted');
    assert.equal(box.labelText, '');
    box.y = other.y = 12;
    rmRefreshMovedBars();   // text_tool commits a drag without calling updateAllMatchesView
    await tick();
    assert.equal(box.labelText, 'Bob');
    assert.equal(box.labelColor, VERDICT_COLOR.consistent);
    updateAllMatchesView();
    await tick();
    assert.deepEqual(judged, [[20, 0], [100, 0], [30, 0], [30, 12], [100, 12]]);
  } finally { delete globalThis.ocrTestHypothesis; }
});

test('widths and verdicts in flight cannot land on a moved bar', async () => {
  useNames([person(null, 'Ada')]);
  const box = bar({ w: 100, widths: {} });
  utbState.boxes = [box];
  let release;
  globalThis.ocrMeasureWidths = async b => {
    const w = b.w;
    if (w === 100) await new Promise(resolve => { release = resolve; });
    return { face: 'times16', rule: 'links', widths: [w] };
  };
  try {
    const first = calculateWidthsForRedaction(box.id);
    await tick();
    box.w = 120;
    updateAllMatchesView(box.id);
    release();
    await first;
    assert.equal(box.widths.Ada, undefined, 'the first result arrived before the next measurement started');
    await tick();
    assert.equal(box.widths.Ada, 120);
    globalThis.ocrTestHypothesis = async () => {
      await new Promise(resolve => { release = resolve; });
      return { verdict: 'consistent' };
    };
    const scoring = scoreMatches(box);
    box.x++;
    release();
    await scoring;
    assert.equal(box.verdicts, null);
  } finally {
    delete globalThis.ocrMeasureWidths;
    delete globalThis.ocrTestHypothesis;
  }
});

test('another document stops a measurement still running: the old bar gets no widths and no label', async () => {
  useNames(WIDTH_PEOPLE);
  const box = bar({ widths: undefined, text: 'untouched' });
  utbState.boxes = [box];
  const real = Shaping.widths;
  let release;
  const gate = new Promise(r => { release = r; });
  Shaping.widths = async body => { await gate; return real(body); };
  try {
    const run = calculateWidthsForRedaction(box.id);
    await tick();
    PDFHooks.emit('document:opening', {});
    utbState.boxes = [];                  // the core resets the boxes
    release();
    await run;
  } finally { Shaping.widths = real; }
  assert.equal(box.widths, undefined);
  assert.equal(box.text, 'untouched');
});

test('a bar whose ink runs to the text column\'s edge bounds no narrower name', () => {
  useNames(WIDTH_PEOPLE);
  const margin = right => ({ exact: false, source: 'ocr', x: 319.5, w: 140, left: { kind: 'word' }, right: null, margin: { left: false, right } });
  const box = bar({ w: 140, refineInfo: margin(true) });
  assert.equal(fitRange(box).under, Infinity);
  assert.equal(fitRange(box).over, 2, 'the black covers the name, at the margin as elsewhere');
  assert.equal(fitRange({ ...box, tolerance: 8 }).over, 2, 'whatever the field says');
  assert.equal(fitRange({ ...box, refineInfo: { ...margin(true), left: null } }).over, 3, 'no pen on either side: the field');
  assert.ok(getBoxMatches(box).includes('Woody Allen'), 'a name 23 px short may end anywhere before the margin');
  assert.ok(!getBoxMatches(bar({ w: 140, refineInfo: margin(false) })).includes('Woody Allen'));
});

test('a styled line and matching bar use that style for both natural and justified spaces', async () => {
  const style = { fontFamily: 'Tahoma', sizePt: 12, bold: true, italic: true, kerning: false };
  const natural = 4.6875;
  globalThis.getNaturalSpaceWidth = async q => q.bold && q.italic ? natural : 5;
  try {
    for (const stretch of [0, 3]) {
      const lineId = `styled-${stretch}`;
      const b = bar({ ...style, lineId });
      utbState.boxes = [b, { type: 'embedded', ...style, lineId, baseCharPositions: [{ c: ' ', w: natural + stretch }] }];
      await settleSpaceWidth(b);
      assert.equal(b.nativeSpaceWidth, natural);
      assert.equal(b.spaceWidth, natural + stretch);
    }
  } finally {
    delete globalThis.getNaturalSpaceWidth;
    utbState.boxes = [];
  }
});

test('the space is settled in the bar\'s own face, again when the bar changes, never over the user\'s', async () => {
  const span = { id: 's1', type: 'embedded', lineId: 'L1', fontFamily: 'Verdana', bold: false, italic: false, sizePt: 12,
    baseCharPositions: [{ c: 'a', w: 7 }, { c: ' ', w: 5.625 }, { c: 'b', w: 7 }, { c: ' ', w: 5.625 }] };
  const box = bar({ lineId: 'L1', fontFamily: 'Verdana', bold: true, italic: false, sizePt: 12, kerning: false });
  utbState.boxes = [span, box];
  globalThis.getNaturalSpaceWidth = async q => (q.bold ? 5.469 : 5.625) * q.sizePt / 12;
  try {
    await settleSpaceWidth(box);
    assert.equal(box.spaceWidth, 5.469, 'a bold bar on a regular line: the bold face\'s space');
    box.sizePt = 14;
    await settleSpaceWidth(box);
    assert.ok(Math.abs(box.spaceWidth - 5.469 * 14 / 12) < 1e-9, `${box.spaceWidth}`);
    box.spaceWidth = 9;                   // set by hand
    box.bold = false;
    await settleSpaceWidth(box);
    assert.equal(box.spaceWidth, 9);
    // a justified line: the bar's own space plus what justification added to the line's
    const wide = { ...span, id: 's2', lineId: 'L2', baseCharPositions: [{ c: ' ', w: 8.625 }, { c: ' ', w: 8.625 }] };
    const j = bar({ lineId: 'L2', fontFamily: 'Verdana', bold: true, sizePt: 12, kerning: false });
    utbState.boxes = [wide, j];
    await settleSpaceWidth(j);
    assert.ok(Math.abs(j.spaceWidth - (5.469 + 3)) < 1e-9, `${j.spaceWidth}`);
  } finally { delete globalThis.getNaturalSpaceWidth; }
});

test('all fitting names and addresses get pixel checks, including candidates after 400', async () => {
  const names = Array.from({ length: 405 }, (_, i) => i % 2 ? `item${i}@example.invalid` : `Test Label${i}`);
  useNames([], names);
  const box = bar({ widths: Object.fromEntries(names.map(name => [name, 120.5])) });
  utbState.boxes = [box];
  const calls = [];
  globalThis.ocrTestHypothesis = async (_, name) => {
    calls.push(name);
    return { verdict: name === names.at(-1) ? 'consistent' : 'no-evidence' };
  };
  try {
    await scoreMatches(box);
    assert.equal(calls.length, names.length);
    assert.deepEqual(new Set(calls), new Set(names));
    assert.equal(getBoxMatches(box)[0], names.at(-1));
    await scoreMatches(box, { keep: true });
    assert.equal(calls.length, names.length);
  } finally {
    delete globalThis.ocrTestHypothesis;
    useNames(WIDTH_PEOPLE);
  }
});

test('width fits on scanned pages are shown in grey or amber until confirmed, and loose matches require a pin', () => {
  useNames(WIDTH_PEOPLE);
  const box = bar({ w: 123 });                       // nothing within the lattice, three near misses within ±3 px
  box.refineInfo = exactInfo(box);
  utbState.boxes = [box];
  assert.equal(getBoxMatchInfo(box).loose, true);
  labelBar(box);
  assert.equal(box.text, '', 'a loose list writes nothing on the bar');
  box.matchPick = 'Nicki Haskell';
  labelBar(box);
  assert.equal(box.text, 'Nicki Haskell', 'the user pinned it');
  // with a tester on the page, a label it has not judged is grey
  const fit = bar();
  utbState.boxes = [fit];
  globalThis.ocrTestHypothesis = async () => ({ verdict: 'consistent' });
  try {
    const best = getBoxMatches(fit)[0];
    labelBar(fit);
    assert.deepEqual([fit.text, fit.labelColor], [best, UNJUDGED_COLOR]);
    fit.verdicts = Object.fromEntries(getBoxMatchInfo(fit).matches.map(n => [n, { verdict: 'no-evidence' }]));
    labelBar(fit);
    assert.deepEqual([fit.text, fit.labelColor], [best, VERDICT_COLOR['no-evidence']]);
    assert.deepEqual([rmFitCount(fit).n, rmFitWord({ n: 52, left: 52 }), rmFitWord({ n: 52, left: 1 }), rmFitWord({ n: 0, left: 0 })], [null, '52 fit', '1 of 52', 'no fit']);
    // the letters at the edge are this name's: written, in green
    // while another name stands beside it, it is one of several: amber
    fit.verdicts['Sarah Kellen'] = { verdict: 'consistent' };
    assert.ok(getBoxMatchInfo(fit).entries.length > 1);
    labelBar(fit);
    assert.deepEqual([fit.text, fit.labelColor], ['Sarah Kellen', VERDICT_COLOR['no-evidence']]);
    for (const n of getBoxMatchInfo(fit).matches) if (n !== 'Sarah Kellen') fit.verdicts[n] = { verdict: 'contradicted' };
    labelBar(fit);
    assert.deepEqual([fit.text, fit.labelColor], ['Sarah Kellen', VERDICT_COLOR.consistent]);
    // … two the page vouches for are a tie, not an answer
    fit.verdicts[getBoxMatchInfo(fit).matches.find(n => n !== 'Sarah Kellen')] = { verdict: 'consistent' };
    labelBar(fit);
    assert.equal(fit.labelColor, VERDICT_COLOR['no-evidence']);
    fit.verdicts = null; fit.matchPick = 'Justin Nelson';
    labelBar(fit);
    assert.deepEqual([fit.text, fit.labelColor], ['Justin Nelson', UNJUDGED_COLOR]);
    fit.matchPick = null;
    // one the page speaks against is not written either, until it is pinned
    const names = getBoxMatchInfo(fit).matches;
    fit.verdicts = Object.fromEntries(names.map(n => [n, { verdict: 'contradicted' }]));
    labelBar(fit);
    assert.equal(fit.text, '', 'no name the page contradicts');
    assert.ok(getBoxMatchInfo(fit).matches.length, '… but the panel lists it');
    fit.matchPick = names[0];
    labelBar(fit);
    assert.deepEqual([fit.text, fit.labelColor], [names[0], VERDICT_COLOR.contradicted], 'pinned: written, in red');
    fit.matchPick = null; fit.verdicts = null;
  } finally { delete globalThis.ocrTestHypothesis; }
  labelBar(fit);
  assert.equal(fit.labelColor, null, 'without a tester: the type\'s colour');
});

test('a bar is answered by the names that fit; near misses that can change nothing are judged after it', async () => {
  useNames(WIDTH_PEOPLE);
  const judged = [];
  globalThis.ocrTestHypothesis = async (b, name) => { judged.push(name); return { verdict: 'no-evidence' }; };
  try {
    for (const laid of [true, false]) {
      const box = bar(laid ? { widthRule: 'links' } : {});
      box.refineInfo = { ...exactInfo(box), slack: 0.1 };
      utbState.boxes = [box];
      const { entries, near } = getBoxMatchInfo(box), fits = entries.map(e => e.name), all = [...fits, ...near.map(e => e.name)];
      assert.ok(fits.length && near.length);
      judged.length = 0;
      await scoreMatches(box);
      assert.deepEqual([...judged].sort(), [...(laid ? fits : all)].sort(), laid ? 'laid into the line: the fits' : 'by width alone a near miss may join the list');
      await scoreMatches(box, { keep: true });
      assert.deepEqual([...judged].sort(), [...all].sort(), 'and in the end every one, once');
    }
  } finally { delete globalThis.ocrTestHypothesis; }
});

test('why no name is written: ruled out by the pixels, or never compared with any', () => {
  useNames(WIDTH_PEOPLE);
  const box = bar(), { entries } = getBoxMatchInfo(box);
  assert.ok(entries.length > 1);
  assert.match(rmUnwritten(box, entries), new RegExp(`^<p class="rm-note">${entries.length} names are as wide as the bar`), 'a digital page: no pixel was asked');
  assert.doesNotMatch(rmUnwritten(box, entries), /pixels/);
  box.verdicts = Object.fromEntries(entries.map(e => [e.name, { verdict: 'contradicted' }]));
  assert.match(rmUnwritten(box, entries), new RegExp(`speak against all ${entries.length} names`));
  assert.match(rmUnwritten(box, entries.slice(0, 1)), /speak against the one name/);
});

test('names a wider tolerance lets in are judged before the bar is labelled with them', async () => {
  useNames([person(null, 'Ada'), person(null, 'Bob'), person('Cy', 'Dee')]);
  const box = bar({ w: 40, tolerance: 0.5, widths: {} });
  utbState.boxes = [box];
  const judged = [];
  globalThis.ocrTestHypothesis = async (b, name) => { judged.push(name); return { verdict: 'consistent' }; };
  try {
    await calculateWidthsForRedaction(box.id);
    assert.deepEqual(judged, ['Bob']);
    box.tolerance = 10.5;                 // the Text panel's field: a relabel only
    updateAllMatchesView(box.id);
    await tick(); await tick();
    assert.deepEqual(judged.sort(), ['Ada', 'Bob', 'Cy Dee']);
    assert.equal(box.verdicts['Cy Dee'].verdict, 'consistent');
  } finally { delete globalThis.ocrTestHypothesis; }
});

test('a substitute face is said, and a name the face cannot draw is not compared', async () => {
  useNames([person(null, 'Ada'), person(null, 'Bob')], ['王小明']);
  const box = bar({ fontFamily: 'Garamond', widths: {} });
  utbState.boxes = [box];
  const real = Shaping.widths;
  Shaping.widths = async body => ({
    results: body.strings.map(s => ({ width: HB[s] ?? 37.34, missing: /[^\x00-\x7f]/.test(s) ? [...s] : [] })),
    face: body.report ? { file: 'times.ttf', family: 'Times New Roman', style: 'regular', substitute: true } : undefined,
  });
  try { await calculateWidthsForRedaction(box.id); } finally { Shaping.widths = real; }
  assert.ok(!('王小明' in box.widths), 'no width from the placeholder glyph');
  assert.equal(box.unshaped, 1);
  assert.equal(rmSubstitute(box), 'Garamond is not installed');
  assert.match(rmBarTitle(box), /measured with HarfBuzz in Times New Roman — Garamond is not installed/);
  box.bold = true; box.fontFamily = 'Times New Roman';
  box.shapedFace = { file: 'times.ttf', family: 'Times New Roman', style: 'regular', substitute: true };
  assert.equal(rmSubstitute(box), 'Times New Roman has no bold face installed');
  box.widthFace = 'times12';              // the page's own face measured: no substitute to speak of
  assert.equal(rmSubstitute(box), null);
});

// A line of text as a reader's box: 6 px a letter, a space 4; ■ is a bar (its box is returned too).
function lineWithBars(text, { y = 100, type = 'ocr', page = 1 } = {}) {
  const chars = [], bars = [];
  let x = 60;
  for (const c of text) {
    if (c === '■') { bars.push(bar({ x, y: y - 2, w: 90, h: 20, page, sizePt: 12 })); chars.push({ c: 'H', x: x + 10, w: 6 }); x += 90; continue; }   // (an H under the bar: the hidden text a layer may still carry)
    const w = c === ' ' ? 4 : 6;
    chars.push({ c, x, w });
    x += w;
  }
  return [{ id: `line${++n}`, type, page, x: 0, y, w: x, h: 16, sizePt: 12, text, baseCharPositions: chars }, ...bars];
}

test('a sibling bar starts at its left edge when measuring gaps beside punctuation', () => {
  const [line, name, address] = lineWithBars('To: "■" <■>');
  utbState.boxes = [line, name, address];
  assert.deepEqual(barLine(name), { before: 'To: "', after: '" <■>' });
  assert.deepEqual(barLine(address), { before: 'To: "■" <', after: '>' });
  utbState.boxes = [];
});

test('what stands beside a bar says what it hides, and sets its formats until somebody does', () => {
  const field = text => { const [line, ...bars] = lineWithBars(text); utbState.boxes = [line, ...bars]; return bars.map(b => barField(barLine(b))); };
  assert.deepEqual(field('From: "■"'), ['quoted']);
  assert.deepEqual(field('To: "■" <■>'), ['quoted', 'address']);
  assert.deepEqual(field('To: ■ <■>, ■ <a@b.org>'), ['correspondent', 'address', 'correspondent']);
  assert.deepEqual(field('Cc: ■; ■'), ['correspondents', 'correspondents']);
  assert.deepEqual(field('From: ■ [mailto:■]'), ['correspondent', 'address']);
  assert.deepEqual(field('Dear ■,'), ['greeted']);
  assert.deepEqual(field('We met Mr. ■ and ■ there.'), ['titled', null]);
  assert.deepEqual(field('■ said "■" twice'), [null, null], 'quotes in running text are no header\'s');
  assert.deepEqual(field('Subject: ■'), [null]);
  // the letters under a bar are not looked at; without a reader the PDF's own text does; a box over several lines stands in none
  const [line, b] = lineWithBars('To: <■>', { type: 'embedded' });
  utbState.boxes = [line, b];
  assert.deepEqual(barLine(b), { before: 'To: <', after: '>' });
  assert.equal(barField(barLine({ ...b, h: 60 })), null);

  useNames([person('Ada', 'Lind', { middle: ['Q'], email: ['ada.lind@example.org'] }), person('Bo', 'Marsh')]);
  const [to, name, address] = lineWithBars('To: "■" <■>');
  utbState.boxes.push(to, name, address);
  assert.ok(settleField(name) && settleField(address));
  assert.deepEqual(getBoxCandidates(name), ['Ada Lind', 'Lind, Ada', 'Lind, Ada Q.', 'Bo Marsh', 'Marsh, Bo']);
  assert.deepEqual(getBoxCandidates(address), ['ada.lind@example.org'], 'no person\'s name where an address stands');
  assert.equal(settleField(name), false, 'once is enough');
  // as wide as the address behind it, to a pen: the address itself, written twice — but only where both widths are the pens'
  name.refineInfo = exactInfo(name); address.refineInfo = exactInfo(address);
  assert.ok(settleField(name)); assert.equal(name.nameSettings.field, 'twin');
  assert.deepEqual(getBoxCandidates(name), ['ada.lind@example.org']);
  // a quoted bar on another line of that header: a name or an address; further down the page, or where To has a name, a name
  const [from, sender] = lineWithBars('From: "■"', { y: to.y - 20 }), [quote, later] = lineWithBars('From: "■"', { y: to.y + 400 });
  // (a wider bar than the address, its closing quote behind it)
  sender.w += 40; from.w += 40; from.baseCharPositions.filter(c => c.x > sender.x).forEach(c => { c.x += 40; }); utbState.boxes.push(from, sender, quote, later);
  assert.ok(settleField(sender) && settleField(later));
  assert.deepEqual([sender, later].map(b => b.nameSettings.field), ['either', 'quoted']);
  assert.deepEqual(getBoxCandidates(sender), ['Ada Lind', 'Lind, Ada', 'Lind, Ada Q.', 'ada.lind@example.org', 'Bo Marsh', 'Marsh, Bo']);
  address.w += 1; assert.ok(settleField(sender)); assert.equal(sender.nameSettings.field, 'quoted'); address.w -= 1;
  // … so a text has to fit both, whichever bar is asked
  name.widths = { 'ada.lind@example.org': name.w }; address.widths = { 'ada.lind@example.org': address.w + 0.05 };
  for (const b of [name, address]) assert.deepEqual([getBoxMatchInfo(b).loose, getBoxMatches(b)], [false, ['ada.lind@example.org']]);
  address.widths = { 'ada.lind@example.org': address.w + 0.9 };
  for (const b of [name, address]) assert.equal(getBoxMatchInfo(b).loose, true, 'a near miss on both');
  address.widths = {};
  assert.equal(getBoxMatchInfo(name).loose, false, 'the other bar not measured yet: this one alone');
  address.w += 1; address.refineInfo = exactInfo(address);
  assert.ok(settleField(name)); assert.equal(name.nameSettings.field, 'quoted');
  // the line read otherwise later: the bar follows; a format set by hand stays
  to.baseCharPositions.find(c => c.c === '<').c = '(';
  to.baseCharPositions.find(c => c.c === '>').c = ')';
  assert.ok(settleField(address));
  assert.equal(address.nameSettings.field, 'correspondents');
  utbState.selectedId = name.id;
  ensureBoxNameSettings(name).formats = [{ id: 'f1', pattern: '{F}. {Last}', on: true }];
  ownFormats();
  utbState.selectedId = null;
  to.baseCharPositions.filter(c => c.c === '"').forEach(c => { c.c = "'"; });
  assert.equal(settleField(name), false);
  assert.deepEqual(getBoxCandidates(name), ['A. Lind', 'B. Marsh']);
  // formats set for new bars, or given to all, go before the place's
  state.nameSettings.formats[0].pattern = '{LAST}';
  ownFormats(completeNameSettings(state.nameSettings));
  const [, , late] = lineWithBars('To: "■" <■>', { y: 200 });
  utbState.boxes.push(late);
  assert.equal(settleField(late), false);
  assert.deepEqual(getBoxCandidates(late), ['LIND', 'MARSH']);
  state.nameSettings = defaultNameSettings();
  utbState.boxes = [];
});

test('text on one side only: the paragraph is the second point where it can be, and the panel says why where not', async () => {
  const word = { kind: 'word', token: 'seen', space: 4 }, mk = over => { const box = bar({ widthFace: 'times16', ...over }); box.refineInfo = { source: 'ocr', exact: false, x: box.x, w: box.w, left: word, right: null, margin: { left: false, right: true }, blocked: {} }; return box; };
  // nothing known of the line's end: any narrower name may stand there
  const open = mk({ widthOpen: 'ragged' });
  assert.equal(rmGrade(open), 'side'); assert.equal(fitRange(open).under, Infinity);
  assert.match(rmEdgeText(open, 'right')[1], /may end anywhere before it\. Word laid this page, but the paragraph is not justified/);
  for (const [why, says] of [['page', /this page is not known to have one/], ['last', /last line, which is not filled/], ['unproven', /too few other filled lines/], ['layout', /do not stand the way Word would put them/]]) assert.match(rmEdgeText(mk({ widthOpen: why }), 'right')[1], says);
  assert.doesNotMatch(rmEdgeText(mk({ widthOpen: 'black' }), 'right')[1], /undefined/);
  // a filled line: judged to the pens, and nothing narrower gets in
  const filled = mk({ widthRule: 'Word, printed through Adobe Distiller', widthHow: { justified: true, readings: [], reads: {}, far: 'right' } });
  assert.equal(rmGrade(filled), 'exact');
  assert.deepEqual(fitRange(filled), { over: 0.05, under: 0.05 });
  assert.equal(rmEdgeText(filled, 'right')[0], 'line');
  assert.match(rmEdgeText(filled, 'right')[1], /paragraph is justified and goes on/);
  assert.match(rmHowHtml(filled), /the other from the paragraph the line belongs to/);
  // … on that side only, and not once the bar was moved
  const wrong = mk({ widthRule: 'w', widthHow: { readings: [], reads: {}, far: 'left' } });
  assert.equal(penExact(wrong), false);
  filled.w += 1;
  assert.equal(penExact(filled), false);
  // the reader's word arrives with the widths; a typewriter's width is a number of letters
  useNames([person('Ada', 'Lind')]);
  const box = bar({ widths: {}, sizePt: 12 });
  utbState.boxes.push(box);
  HB['Ada Lind'] = 52;
  globalThis.ocrMeasureWidths = async (b, strings) => ({ widths: strings.map(() => b.w), face: 'cour13', rule: 'Word', far: 'right', justified: true, readings: [], reads: [], pitch: 8 });
  await calculateWidthsForRedaction(box.id);
  assert.equal(box.widthHow.far, 'right'); assert.equal(box.widthPitch, 8); assert.equal(box.widthOpen, null);
  assert.match(rmMeasureText(box), /says how many letters the name has \(about 15\)/);
  globalThis.ocrMeasureWidths = async (b, strings) => ({ widths: strings.map(() => 52), face: 'times16', open: 'last' });
  await calculateWidthsForRedaction(box.id);
  assert.equal(box.widthHow, null); assert.equal(box.widthOpen, 'last'); assert.equal(box.widthPitch, 0);
  delete globalThis.ocrMeasureWidths; delete HB['Ada Lind'];
  utbState.boxes = [];
});

test('a width needs two fixed points: with one, or none, it is said to be unknown, and no name is written for it', async () => {
  useNames(WIDTH_PEOPLE);
  const word = { kind: 'word', token: 'and', space: 4 }, ink = { kind: 'ink', token: 'From', space: 4, gap: 61.7 }, column = { kind: 'column', lines: 7, slack: 0.004 };
  const mk = (ri, over = {}) => { const box = bar(over); box.refineInfo = ri && { source: 'ocr', exact: false, x: box.x, w: box.w, margin: { left: false, right: false }, blocked: {}, ...ri }; utbState.boxes = [box]; labelBar(box); return box; };
  // letters on both sides, a line's start, an end the paragraph gives, an edge nobody read or somebody set: written as ever
  const two = { 'two words': [{ exact: true, slack: 0.1, left: word, right: word }], 'a line\'s start': [{ exact: true, slack: 0.1, left: column, right: word }],
    'a filled line': [{ left: word, right: null }, { widthRule: 'Word', widthHow: { justified: true, readings: [], reads: {}, far: 'right' } }], 'a guess': [{ left: word, right: { ...word, unsure: true } }], 'no reader': [null] };
  for (const [what, [ri, over]] of Object.entries(two)) { const box = mk(ri, over); assert.ok(rmWidthKnown(box), what); assert.ok(box.labelText, `${what}: a name is written`); }
  // one: the black's own edge on the other side, whatever the reason; and none
  const one = { 'nothing behind it': { left: word, right: null }, 'the margin': { left: word, right: null, margin: { left: false, right: true } }, 'a tab before it': { left: ink, right: word }, 'nothing before it': { left: null, right: word }, 'the whole line': { left: null, right: null } };
  for (const [what, ri] of Object.entries(one)) {
    const box = mk(ri, { widthOpen: 'last' }), { entries } = getBoxMatchInfo(box);
    assert.equal(rmWidthKnown(box), false, what);
    assert.ok(entries.length > 1, what);
    assert.equal(box.labelText, '', `${what}: no name`);
    assert.match(rmHowHtml(box), />Width unknown</, what);
    assert.match(rmTolChip(box), />black \d+\.\d\d px/, what);
    assert.match(rmRangeText(box), /^No name can be told by its width here/, what);
    assert.match(rmUnwritten(box, entries), /Nobody can say how wide the hidden text is/, what);
    assert.equal(rmFitWord(rmFitCount(box)), 'open');
    // the user may write one all the same; so may the page, where letters at the edge are one name's and no other's
    box.matchPick = entries[1].key; labelBar(box);
    assert.equal(box.labelText, entries[1].name, what);
    box.matchPick = null;
    box.verdicts = Object.fromEntries(entries.map((e, k) => [e.name, { verdict: k ? 'contradicted' : 'consistent' }])); labelBar(box);
    assert.equal(box.labelText, entries[0].name, `${what}: the last one left`);
    box.verdicts[entries[1].name] = { verdict: 'no-evidence' }; labelBar(box);
    assert.equal(box.labelText, '', `${what}: one of two`);
  }
  // in the overview they stand together
  utbState.boxes = [mk(one['the margin']), mk(one['the whole line']), mk(two['two words'][0])];
  const over = rmOverviewHtml();
  assert.equal(over.split('Width unknown').length, 2);
  assert.match(over, /Width unknown<\/span>\s*<span class="rm-over-n">2</);
  assert.match(over, /Exact<\/span>\s*<span class="rm-over-n">1</);
  // a letter beside the bar of which too little shows: it is there, so it is not said to be far off
  const doubt = mk({ left: { kind: 'ink', reason: 'unproven', token: 'Jean', space: 4 }, right: word });
  assert.equal(rmWidthKnown(doubt), false);
  assert.match(rmEdgeText(doubt, 'left')[1], /covers nearly all of the letter before it, in “Jean”: too little of it shows/);
  assert.doesNotMatch(rmEdgeText(doubt, 'left')[1] + rmTolChip(doubt), /further off|undefined|NaN/);
  assert.match(rmTolChip(doubt), /covers nearly all of the letter there/);
  assert.match(rmTolChip(mk({ left: ink, right: word })), /further off than a space/);
  // … and one that shows and was not told
  const tip = mk({ left: { kind: 'ink', reason: 'tip', token: 'only', space: 4 }, right: word });
  assert.match(rmEdgeText(tip, 'left')[1], /hidden letter shows past the black/);
  assert.match(rmTolChip(tip), /hidden letter shows past the black/); assert.doesNotMatch(rmTolChip(tip), /further off|covers nearly all/);
  // letters read at a tolerance are said to be, whatever the grade
  const loose = mk({ ...two['two words'][0], readTol: 2 });
  assert.equal(rmGrade(loose), 'exact');
  assert.match(rmHowHtml(loose), /read within ±2 gray levels, not byte for byte/);
  assert.match(rmTolChip(loose), /read within ±2 gray levels/);
  assert.doesNotMatch(rmHowHtml(mk(two['two words'][0])) + rmTolChip(mk(two['two words'][0])), /gray levels/);
  // two more reasons the page's writer may give
  assert.match(rmEdgeText(mk(one['the margin'], { widthOpen: 'short' }), 'right')[1], /black ends before the line's edge/);
  assert.match(rmEdgeText(mk(one['nothing before it'], { widthOpen: 'tab' }), 'left')[1], /stands at a tab stop/);
  utbState.boxes = [];
});

test('a gap found by Word overrides an exact reading, also in the name field', async () => {
  useNames([person('Ada', 'Lind')]);
  const word = { kind: 'word', token: 'seen', space: 4 }, host = {}, out = {};
  const box = bar({ x: 100, w: 100, ink: { x0: 100, x1: 180 } });
  box.refineInfo = { ...exactInfo(box), left: word, right: word };
  utbState.boxes = [box];
  utbState.selectedId = box.id;
  const get = document.getElementById;
  document.getElementById = id => ({ 'rm-bar': host, 'rm-try': out })[id] || null;
  els.nameInput = { value: 'Ada Lind' };
  let result = { widths: [80], face: 'times16', open: 'tab', openSide: 'right' };
  globalThis.ocrMeasureWidths = async () => result;
  try {
    await rmRenderTry();
    assert.match(out.innerHTML, /not too wide/);
    assert.equal(box.widthOpen, undefined, 'a preview does not change the bar');
    await calculateWidthsForRedaction(box.id);
    assert.equal(penExact(box), false);
    assert.equal(rmGrade(box), 'side');
    assert.match(host.innerHTML, /Width unknown/);
    assert.match(host.innerHTML, /black 80\.00 px/);
    assert.match(rmEdgeText(box, 'right')[1], /tab stop/);
    assert.equal(rmEdgeText(box, 'left')[0], 'pen');
    assert.deepEqual(getBoxMatches(box), ['Ada Lind']);
    assert.equal(box.labelText, '');
    setBoxMatch(box.id, 'Ada Lind');
    assert.equal(box.labelText, 'Ada Lind');
    setBoxMatch(box.id, null);
    result.widths = [82.5];
    await calculateWidthsForRedaction(box.id);
    assert.match(host.innerHTML, /outside the estimated range/);
    assert.doesNotMatch(host.innerHTML, /pen-exact width/);
    box.refineInfo.left = { kind: 'column', lines: 5 };
    result.widths = [80];
    await calculateWidthsForRedaction(box.id);
    assert.equal(box.labelText, '', 'a shared start does not validate the word behind a tab');
    box.refineInfo.left = word;
    result = { ...result, widths: [100], openSide: 'left' };
    await calculateWidthsForRedaction(box.id);
    assert.equal(box.labelAlign, 'right');
    assert.match(rmEdgeText(box, 'left')[1], /gap before/);
    result.openSide = 'both';
    await calculateWidthsForRedaction(box.id);
    assert.equal(rmGrade(box), 'bound');
    box.w++;
    assert.equal(rmGrade(box), 'raster', 'a manual change supersedes the old geometry');
    box.w--;
    result = { widths: [100], face: 'times16', rule: 'Word' };
    await calculateWidthsForRedaction(box.id);
    assert.equal(box.widthOpenSide, null);
    assert.equal(rmGrade(box), 'exact');
    assert.equal(box.labelText, 'Ada Lind');
  } finally {
    document.getElementById = get;
    delete globalThis.ocrMeasureWidths;
    delete els.nameInput;
    utbState.selectedId = null;
    utbState.boxes = [];
  }
});

test('the kind of document is said where a reader knows it, with what it means for the bars', () => {
  assert.equal(rmDocumentText(), '');
  const says = d => { globalThis.ocrDocumentType = () => d; return rmDocumentText(); };
  assert.match(says({ kind: 'mail', by: null, browser: true }), /An e-mail<\/strong> Its lines are laid the way a web browser prints a page\. Its header says what a bar hides.*upper bound only/);
  assert.match(says({ kind: 'word', by: 'Word, printed at 600 dpi', browser: false }), /A Word document<\/strong> Its lines are laid by Word, printed at 600 dpi\. In a justified paragraph/);
  assert.match(says({ kind: 'typed', by: null, browser: false }), /how many letters/);
  assert.equal(says({ kind: null, by: null, browser: false }), '');
  assert.equal(says(null), '');
  delete globalThis.ocrDocumentType;
});

test('how a bar\'s width is found: the grade, each edge in words, and where it cannot be', () => {
  const mk = (ri, over = {}) => { const box = bar({ widthFace: 'times16', ...over }); box.refineInfo = ri && { source: 'ocr', x: box.x, w: box.w, margin: { left: false, right: false }, blocked: {}, ...ri }; return box; };
  const word = { kind: 'word', token: 'and', space: 4 }, ink = { kind: 'ink', token: 'From', space: 4, gap: 61.7 };
  // both edges from letters
  const exact = mk({ exact: true, slack: 0.04, left: word, right: { kind: 'punct', reason: 'abuts', token: ',', space: 0 } });
  assert.equal(rmGrade(exact), 'exact');
  assert.deepEqual(rmEdgeText(exact, 'left'), ['pen', 'The word “and”, then one space: the word\'s letters place the edge.']);
  assert.match(rmEdgeText(exact, 'right')[1], /The mark “,” touches the hidden text/);
  // a second space the refiner could not be sure of: not exact by its anchors — but judged to the pens once each name was laid into the line
  const unsure = { exact: false, slack: 0.04, left: word, right: { kind: 'word', token: 'said', space: 4, spaces: 2, unsure: true, reason: 'one-more-space' } };
  assert.equal(rmGrade(mk(unsure)), 'guess');
  assert.equal(rmGrade(mk(unsure, { widthRule: 'links' })), 'exact');
  assert.ok(Math.abs(effectiveTolerance(mk(unsure, { widthRule: 'links' })) - 0.09) < 1e-9);
  assert.equal(effectiveTolerance(mk(unsure)), 3);
  assert.match(rmEdgeText(mk(unsure), 'right')[1], /two spaces — one more than usual/);
  // … not with a verdict that has since lost a side (widths from before it are on their way out)
  assert.equal(rmGrade(mk({ ...unsure, right: null }, { widthRule: 'links' })), 'side');
  // … not once the bar was moved
  const moved = mk(unsure, { widthRule: 'links' }); moved.x += 1;
  assert.equal(rmGrade(moved), 'raster');
  assert.match(rmEdgeText(moved, 'left')[1], /moved or resized by hand/);
  // one edge the black's: a tab before the bar, nothing after it, another bar beside it
  const side = mk({ exact: false, left: ink, right: word });
  assert.equal(rmGrade(side), 'side');
  assert.deepEqual(rmEdgeText(side, 'left')[0], 'black');
  assert.match(rmEdgeText(side, 'left')[1], /“From”\) is 61\.7 px further off than a space/);
  assert.equal(rmGrade(mk({ exact: false, left: word, right: null })), 'side');
  assert.match(rmEdgeText(mk({ exact: false, left: word, right: null }), 'right')[1], /Nothing is read after the bar on its line/);
  assert.match(rmEdgeText(mk({ exact: false, left: word, right: null, blocked: { right: true } }), 'right')[1], /Another bar stands on this side/);
  // a bar that opens its line, and one whose line runs to the margin
  assert.match(rmEdgeText(mk({ exact: true, slack: 0.02, left: { kind: 'column', lines: 7, slack: 0.004 }, right: word }), 'left')[1], /starts where 7 other lines of the page start, known to ±0.004 px/);
  const margin = mk({ exact: false, left: word, right: null, margin: { left: false, right: true } });
  assert.equal(rmGrade(margin), 'side');
  assert.deepEqual(rmEdgeText(margin, 'right')[0], 'open');
  // nothing beside it at all: an upper bound; no refiner: the raster; nothing measured: said
  assert.equal(rmGrade(mk({ exact: false, left: null, right: null })), 'bound');
  assert.equal(rmGrade(mk(null)), 'raster');
  assert.equal(rmGrade(mk(null, { widthError: 'no shaper on the page', widths: {} })), 'none');
  // part of a word: the guess is said, and that each name is tried without it where the names are laid
  const part = { exact: false, slack: 0.05, left: { kind: 'fragment', token: 'cap', word: 'captain', hidden: 'tain', space: 4 }, right: word };
  assert.match(rmEdgeText(mk(part), 'left')[1], /“cap” is not a word on its own: read as part of “captain”.*A guess: not exact\./);
  assert.match(rmEdgeText(mk(part, { widthRule: 'pairs' }), 'left')[1], /Each name is also tried without them\./);
  // the block itself: the grade, both edges and the measuring, nothing from the page unescaped
  const html = rmHowHtml(mk({ exact: true, slack: 0.04, left: { kind: 'word', token: '<b>', space: 4 }, right: word }));
  assert.match(html, /class="rm-grade is-exact"[^>]*>Exact</);
  assert.ok(html.includes('Left edge') && html.includes('Right edge') && html.includes('Fits'));
  assert.ok(!html.includes('<b>') && html.includes('&lt;b&gt;'));
});

// ── What somebody does to a bar ────────────────────────────

test('a bar somebody moved or resized is as wide as they made it, whatever stood beside it before', () => {
  useNames(WIDTH_PEOPLE);
  const word = { kind: 'word', token: 'seen', space: 4 };
  for (const change of [b => { b.w += 0.5; }, b => { b.x += 1; }]) {
    for (const [what, ri] of Object.entries({
      'the margin': { left: word, right: null, margin: { left: false, right: true } },
      'its own black': { left: word, right: null, margin: {} },
      'a tab': { left: { ...word, kind: 'ink', gap: 40 }, right: word, margin: {} },
    })) {
      const box = bar();
      box.refineInfo = { source: 'ocr', exact: false, x: box.x, w: box.w, blocked: {}, ...ri };
      utbState.boxes = [box];
      labelBar(box);
      assert.equal(box.labelText, '', `${what}: no width, no name`);
      change(box);
      assert.deepEqual(fitRange(box), { over: 3, under: 3 }, what);
      assert.ok(!getBoxMatches(box).includes('Woody Allen'), `${what}: 3.5 px short is too narrow now`);
      assert.match(rmRangeText(box), /^A name fits within ±3 px/, what);
      assert.doesNotMatch(rmTolChip(box), /margin|ink/, what);
      assert.equal(rmGrade(box), 'raster');
    }
  }
  utbState.boxes = [];
});

test('a bar drawn by hand on a page nobody read takes no stranger\'s name', () => {
  const line = type => ({ id: `l${type}`, type, page: 1, x: 0, y: 300, w: 200, h: 16, text: 'a line' });
  const label = (lines, yours = []) => {
    useNames(WIDTH_PEOPLE, yours);
    const box = bar();
    utbState.boxes = [box, ...lines];
    labelBar(box);
    return box.labelText;
  };
  assert.equal(label([line('embedded')]), '', 'a digital page');
  assert.equal(label([line('embedded')], ['Nicki Haskell']), 'Nicki Haskell', 'the user\'s own name is written, and goes first');
  assert.equal(label([line('embedded'), { ...line('ocr'), page: 2 }]), '', 'a reader read another page');
  assert.equal(label([line('embedded'), line('ocr')]), 'Justin Nelson', 'a page a reader has read: as ever');
  assert.equal(label([]), 'Justin Nelson', 'a page without any text: as ever');
  utbState.boxes = [];
});

test('] writes the best name on a bar that shows none, [ the last, and one name alone can be reached', () => {
  const digital = widths => {
    useNames(WIDTH_PEOPLE);
    const box = bar({ widths });
    box.refineInfo = { ...exactInfo(box), source: 'embedded' };
    utbState.boxes = [box];
    labelBar(box);
    assert.equal(box.labelText, '');
    return box;
  };
  const step = (box, by) => { cycleBoxMatch(by, box.id); return box.labelText; };
  const three = digital({ 'Sarah Kellen': 120.5, 'Justin Nelson': 120.6, 'Nicki Haskell': 120.7 });
  assert.deepEqual([1, 1, 1, 1].map(by => step(three, by)), ['Sarah Kellen', 'Justin Nelson', 'Nicki Haskell', 'Sarah Kellen']);
  setBoxMatch(three.id, null);
  assert.equal(step(three, -1), 'Nicki Haskell');
  for (const by of [1, -1]) assert.equal(step(digital({ 'Sarah Kellen': 120.5 }), by), 'Sarah Kellen');
  // a bar that shows the best one goes on from there, as ever
  useNames(WIDTH_PEOPLE);
  const shown = bar();
  utbState.boxes = [shown];
  labelBar(shown);
  assert.equal(shown.labelText, 'Justin Nelson');
  assert.equal(step(shown, 1), 'Sarah Kellen');
  utbState.boxes = [];
});

test('deleting one half of a pinned pair releases the other; the deleted bar brings the pair back', () => {
  for (const kind of ['row', 'line']) for (const gone of ['A', 'B']) {
    const { A, B } = pairFixture(kind), all = [A, B], left = gone === 'A' ? B : A;
    setBoxMatch('A', 'pair:Nadia|Marcinkova');
    assert.deepEqual([A.labelText, B.labelText], ['Nadia', 'Marcinkova']);
    utbState.boxes = [left];             // text_tool's utbDeleteBox: the box goes, then the lists are drawn
    renderCandidates();
    assert.deepEqual([left.matchPick, left.labelText], [null, ''], `${kind}, ${gone} deleted`);
    utbState.boxes = all;                // … and its Undo
    renderCandidates();
    updateAllMatchesView();
    assert.deepEqual([A.labelText, B.labelText], ['Nadia', 'Marcinkova'], `${kind}, ${gone} back`);
    setBoxMatch(left.id, null);
    assert.deepEqual([A.labelText, B.labelText], ['', ''], 'and unpinned as one');
    utbState.boxes = [];
  }
});

test('names a reader cannot lay into the line are counted; those it can draw where the font file cannot are not', async () => {
  useNames([person(null, 'Ada'), person(null, 'Bob')], ['Zoë', '王小明']);
  const box = bar({ w: 40, widths: {} }), host = {}, get = document.getElementById, real = Shaping.widths;
  utbState.boxes = [box];
  utbState.selectedId = box.id;
  document.getElementById = id => (id === 'rm-bar' ? host : null);
  Shaping.widths = async body => ({ results: body.strings.map(s => ({ width: HB[s] ?? 35, missing: s === '王小明' ? [...s] : [] })) });
  const says = async r => { globalThis.ocrMeasureWidths = async (b, strings) => r && { face: 'times16', ...r, widths: strings.map(r.of) }; await calculateWidthsForRedaction(box.id); return box.unshaped; };
  try {
    assert.equal(await says(null), 1);
    assert.match(host.innerHTML, /1 name has characters the face cannot draw: not compared/);
    // laid into the line: the page's letters hold no ë and no 王
    assert.equal(await says({ rule: 'links', of: s => (/^[A-z]+$/.test(s) ? 40 : null) }), 2);
    assert.deepEqual(Object.keys(box.widths).sort(), ['Ada', 'Bob']);
    assert.match(host.innerHTML, /2 names could not be laid into this line with the page's own letters: not compared/);
    // plain advances: what the page's letters lack keeps the font file's width, and the other way round
    assert.equal(await says({ of: s => (s === 'Zoë' ? null : 40) }), 0);
    assert.equal(Object.keys(box.widths).length, 4);
    assert.doesNotMatch(host.innerHTML, /not compared/);
  } finally {
    document.getElementById = get;
    Shaping.widths = real;
    delete globalThis.ocrMeasureWidths;
    utbState.selectedId = null;
    utbState.boxes = [];
  }
});

test('the font\'s own space, once somebody chose it, is not settled again', async () => {
  const span = { id: 's1', type: 'embedded', lineId: 'L1', fontFamily: 'Verdana', sizePt: 12, baseCharPositions: [{ c: ' ', w: 8.625 }] };
  const box = bar({ lineId: 'L1', fontFamily: 'Verdana', sizePt: 12, kerning: false, defaultSpaceWidth: true, spaceWidth: null });
  utbState.boxes = [span, box];
  globalThis.getNaturalSpaceWidth = async () => 5.625;
  const now = () => [box.defaultSpaceWidth, box.spaceWidth];
  try {
    await settleSpaceWidth(box);
    assert.deepEqual(now(), [false, 8.625], 'a justified line: its own space, to begin with');
    Object.assign(box, { defaultSpaceWidth: true, spaceWidth: null });     // the Text panel's "Font's"
    await settleSpaceWidth(box);
    assert.deepEqual(now(), [true, null]);
    box.bold = true;
    await settleSpaceWidth(box);
    assert.deepEqual(now(), [true, null], 'in another face too');
    Object.assign(box, { bold: false, defaultSpaceWidth: false, spaceWidth: 8.625 });     // its Undo
    await settleSpaceWidth(box);
    assert.deepEqual(now(), [false, 8.625]);
    box.sizePt = 14;
    await settleSpaceWidth(box);
    assert.notEqual(box.spaceWidth, null, 'the line\'s space follows the bar again');
  } finally {
    delete globalThis.getNaturalSpaceWidth;
    utbState.boxes = [];
  }
});

test('the document\'s text is read for its surnames once, and again when anything it says so by changes', () => {
  useNames([person('Ada', 'Quinn')]);
  const [line, ...bars] = lineWithBars('saw Quinn and Quinn with ■, ask Quinn too');
  utbState.boxes = [line, ...bars, bar({ y: 400 })];
  const real = globalThis.readSurnames;
  let reads = 0;
  globalThis.readSurnames = () => { reads++; return real(); };
  const read = change => { const was = reads; change?.(); surnameHabit(); surnameHabit(); return reads - was; };
  try {
    read();
    assert.equal(read(), 0, 'nothing changed');
    assert.equal(surnameHabit().alone, true);
    assert.equal(read(() => { bars[0].x -= 60; }), 1, 'a bar moved: other letters show');
    assert.equal(read(() => { line.text = line.text.replaceAll('Quinn', 'quinn'); }), 1, 'the line was read again');
    assert.equal(read(() => { utbState.boxes = utbState.boxes.filter(b => b !== line); }), 1);
    assert.equal(read(() => { nameList('businesses').on = true; }), 1, 'another list is on');
    assert.equal(read(() => { nameList('businesses').on = false; }), 1);
  } finally {
    globalThis.readSurnames = real;
    utbState.boxes = [];
  }
});

test('a bar pressed half out of view is scrolled to on the release, never under the held button', async () => {
  useNames([person(null, 'Ada')]);
  const box = bar({ y: 500 }), scrolled = [], query = document.querySelector;
  utbState.boxes = [box];
  const rect = (top, bottom) => ({ getBoundingClientRect: () => ({ top, bottom, left: 0, right: 100 }) });
  document.querySelector = () => rect(590, 610);
  els.viewerContainer = { ...rect(0, 600), scrollTop: 0, scrollLeft: 0, scrollTo: to => scrolled.push(to.top) };
  const target = { closest: () => ({ dataset: { id: box.id } }), classList: { contains: () => false } };
  const mouse = type => { for (const fn of listeners[type]) fn({ target, button: 0 }); };
  try {
    mouse('mousedown');
    selectRedaction(box.id);              // text_tool selects on the press, and drags from there
    await tick();
    assert.deepEqual(scrolled, [], 'the page stays still under the pointer');
    mouse('mouseup');
    await tick();
    assert.deepEqual(scrolled, [300]);
    mouse('mousedown');
    selectRedaction(box.id);
    box.x += 30;
    mouse('mouseup');
    await tick();
    assert.equal(scrolled.length, 1, 'a bar that was dragged stays where it was put');
    await selectRedaction(box.id);        // from a list: at once
    assert.equal(scrolled.length, 2);
  } finally {
    document.querySelector = query;
    delete els.viewerContainer;
    utbState.selectedId = null;
    utbState.boxes = [];
  }
});

test('an open format counts its names as the bar writes them, like the line above it', () => {
  useNames([person('Ada', 'Quinn'), person('Bo', 'Park')], ['ADA QUINN']);
  const box = bar();
  utbState.boxes = [box];
  const counts = () => {
    const s = getActiveNameSettings(), f = s.formats[0];
    return [rmScopeText(), rmFormatEg(f, parseNamePattern(f.pattern), s)].map(t => /([\d,]+) names?\b/.exec(t)?.[1]);
  };
  try {
    assert.deepEqual(counts(), ['3', '3'], 'the defaults for new bars');
    utbState.selectedId = box.id;
    assert.deepEqual(counts(), ['3', '3'], 'two spellings, as typed');
    box.uppercase = true;
    assert.deepEqual(counts(), ['2', '2'], 'one name in capitals');
    box.uppercase = 'last';
    assert.deepEqual(counts(), ['2', '2'], 'the host\'s letter case, whichever it is');
  } finally {
    utbState.selectedId = null;
    utbState.boxes = [];
  }
});

// (last: a test below it would never run)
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
