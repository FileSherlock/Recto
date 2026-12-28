// What somebody does to a bar in the panel, on Recto's own undo stack: the
// host's undo.js and box model with this checkout's api.js, under Node.
//
//   node --test tests/plugins/redaction_matching/undo.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { build, WEB } from '../../../tools/build.mjs';

const { plugins } = build({ write: false }), tool = path.join(WEB, 'plugins', 'text_tool');
const skip = !plugins.some(p => p.name === 'redaction_matching') ? 'plugin not installed' : !fs.existsSync(path.join(tool, 'undo.js')) && 'text_tool is not installed';
const tick = (ms = 0) => new Promise(done => setTimeout(done, ms));

// The page with three people on the People list, every name as wide as `widths`
// says (else far too wide), and bars that `boxes` describes, measured.
async function open(widths, boxes) {
  const ready = [];
  const person = (first, last) => ({ first: [first], last: [last] });
  const page = vm.createContext({
    console, structuredClone, setTimeout, clearTimeout, performance, TextEncoder, TextDecoder,
    document: {
      getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], fonts: { ready: Promise.resolve() },
      addEventListener: (type, fn) => { if (type === 'DOMContentLoaded') ready.push(fn); },
    },
    PDFHooks: { on() {}, emit() {} }, state: { currentPage: 1 }, els: {}, assetURL: p => p, renderBox() {},
    GEO: { docScale: () => 400 / 3, docPxPerPt: () => 4 / 3, docPtToPx: pt => pt * 4 / 3 },
    // the engine as the page fetches it, and the lists
    fetch: async file => (/\.wasm$/.test(file)
      ? { ok: true, arrayBuffer: async () => fs.readFileSync(new URL(`../../../web/plugins/redaction_matching/${path.basename(String(file))}`, import.meta.url)) }
      : { ok: true, text: async () => JSON.stringify(/names/.test(file) ? [person('Ada', 'Quinn'), person('Bo', 'Marsh'), person('Cy', 'Dee')] : []) }),
    Shaping: { widths: async ({ strings }) => ({ results: strings.map(s => ({ width: widths[s] ?? 900 })) }) },
  });
  page.window = page;
  for (const file of [path.join(tool, 'unified-text-box.js'), path.join(tool, 'undo.js'), new URL('../../../web/plugins/redaction_matching/api.js', import.meta.url)])
    vm.runInContext(fs.readFileSync(file, 'utf8'), page, { filename: String(file) });
  for (const fn of ready) fn();
  assert.ok(await vm.runInContext('rmEngineReady', page), 'the matching engine loads');
  await tick();
  const bars = boxes.map(({ refineInfo, ...b }) => {
    const box = page.utbState.addBox({ type: 'redaction', page: 1, y: 100, h: 16, sizePt: 12, kerning: true, ...b });
    if (refineInfo) box.refineInfo = { ...refineInfo, x: box.x, w: box.w };      // (a refiner's, once the box is there)
    return box;
  });
  const settle = async () => { await tick(300); await tick(20); };
  await page.calculateAllWidths();
  const { utbUndo } = page, change = (act, over) => page.rmOnChange({ target: { dataset: { act }, closest: () => null, ...over } });
  return {
    page, bars, settle, change,
    type: (id, value) => { for (let n = 1; n <= value.length; n++) page.rmOnInput({ target: { id, value: value.slice(0, n), dataset: {} } }); },
    drag(box, dx) { const step = utbUndo.capture([box]); box.x += dx; utbUndo.commit(step, 'move', `move:${box.id}`); },
    async back() { const { undo } = utbUndo.peek(); utbUndo.undo(); await settle(); return undo; },
    async again() { const { redo } = utbUndo.peek(); utbUndo.redo(); await settle(); return redo; },
    sees: name => vm.runInContext(name, page),
  };
}
// the refiner's word on two bars a space apart
const half = side => ({ source: 'ocr', exact: false, remnants: [], margin: {}, left: side === 'left' ? null : { kind: 'word' }, right: side === 'right' ? null : { kind: 'word' },
  blocked: { left: side === 'left', right: side === 'right' } });

test('undoing a drag leaves the formats, the filter and the pin set since: each is a step of its own', { skip }, async () => {
  const { page, bars: [box], settle, change, type, drag, back, again } = await open({ 'Ada Quinn': 100, 'QUINN, Ada': 100.5, 'Bo Marsh': 101 }, [{ x: 50, w: 100 }]);
  await page.selectRedaction(box.id);
  const now = () => ({ x: box.x, formats: box.nameSettings.formats.map(f => f.pattern).join(' '), starts: box.nameSettings.startsWith, unknown: box.nameSettings.gender.x, pin: box.matchPick ?? null, label: box.labelText });
  const seen = [now()], did = [];
  const then = async (label, act) => { act(); await settle(); seen.push(now()); did.push(label); };
  await then('move', () => drag(box, 6));
  await then('name format', () => change('fmt-add', { value: '{LAST}, {First}' }));
  await then('name filter', () => type('ns-starts-with', 'qu'));
  await then('pinned name', () => page.setBoxMatch(box.id, 'QUINN, Ada'));
  await then('name filter', () => change('gender', { dataset: { act: 'gender', g: 'f' }, checked: false }));
  assert.deepEqual(seen.at(-1), { x: 56, formats: '{First} {Last} {LAST}, {First}', starts: 'qu', unknown: true, pin: 'QUINN, Ada', label: 'QUINN, Ada' });
  for (let n = did.length; n > 0; n--) {
    assert.equal(await back(), did[n - 1], 'in the order it was done, a filter typed in one step');
    assert.deepEqual(now(), seen[n - 1], `before “${did[n - 1]}”`);
  }
  assert.equal(page.utbUndo.canUndo(), false);
  for (let n = 1; n <= did.length; n++) {
    assert.equal(await again(), did[n - 1]);
    assert.deepEqual(now(), seen[n], `“${did[n - 1]}” again`);
  }
});

test('the panel edits what the bar has after an undo', { skip }, async () => {
  const { page, bars: [box], settle, change, type, back, sees } = await open({ 'Ada Quinn': 100 }, [{ x: 50, w: 100 }]);
  await page.selectRedaction(box.id);
  const drawn = () => sees('rmUi').settings;
  assert.equal(drawn(), box.nameSettings);
  const before = drawn();
  type('ns-ends-with', 'n');
  assert.equal(drawn(), before, 'a field typed in is not drawn again under the caret');
  await settle();
  await back();
  assert.notEqual(box.nameSettings, before);
  assert.equal(drawn(), box.nameSettings, 'the sections follow what Undo put on the bar');
  change('fmt-add', { value: '{Last}' });
  assert.equal(box.nameSettings.formats.length, 2);
});

test('a pair is pinned and unpinned on both bars as one step, stepping through the names too', { skip }, async () => {
  const { page, bars: [A, B], settle, back, again } = await open({ Ada: 40, Quinn: 70, Bo: 40.5, Marsh: 70.5 },
    [{ x: 50, w: 40, refineInfo: half('right') }, { x: 94, w: 70, refineInfo: half('left') }]);
  const labels = () => [A.labelText, B.labelText];
  assert.deepEqual(labels(), ['', '']);
  page.setBoxMatch(A.id, 'pair:Bo|Marsh');
  await settle();
  assert.deepEqual(labels(), ['Bo', 'Marsh']);
  await back();
  assert.deepEqual([...labels(), A.matchPick, B.matchPick], ['', '', null, null]);
  await again();
  assert.deepEqual(labels(), ['Bo', 'Marsh']);
  await back();
  for (const shown of ['Ada', 'Bo', 'Ada']) { page.cycleBoxMatch(1, A.id); assert.equal(A.labelText, shown); }
  assert.equal(page.utbUndo.peek().depth, 1);
  await back();
  assert.deepEqual(labels(), ['', '']);
});

const between = { ...half(), left: { kind: 'word', space: 4 }, right: { kind: 'word', space: 4 }, blocked: {} };      // two words beside it

test('undoing a step from before the reader laid the line keeps how the names are measured now', { skip }, async () => {
  const steps = {
    'a pin': (page, box) => page.setBoxMatch(box.id, 'Ada Quinn'),      // the name the bar shows already: nothing but the pin is new
    'a colour of the Text panel\'s': (page, box) => { const step = page.utbUndo.capture([box]); box.color = '#ff0000'; page.utbUndo.commit(step, 'colour'); },
  };
  for (const [what, act] of Object.entries(steps)) {
    const { page, bars: [box], settle, back, again } = await open({ 'Ada Quinn': 100, 'Bo Marsh': 101 }, [{ x: 50, w: 100, refineInfo: { ...between, exact: true } }]);
    const fields = Object.keys(page.widthFields({}));       // everything a measurement writes: undo.js has to know each
    assert.ok(fields.length >= 11 && fields.includes('widthHow'));
    const measured = () => structuredClone({ ...Object.fromEntries(fields.map(f => [f, box[f]])), range: page.fitRange(box), fits: page.getBoxMatches(box) });
    assert.equal(box.labelText, 'Ada Quinn');
    act(page, box);
    await settle();
    // the page's writer is known now, and every name is laid into the bar's line
    page.ocrMeasureWidths = async (b, strings) => ({ face: 'times16', rule: 'Word', lineLimit: 0.135, loose: true, pitch: 8, widths: strings.map(s => (s === 'Bo Marsh' ? b.w + 0.2 : s === 'Cy Dee' ? null : b.w + 0.1)) });
    await page.calculateWidthsForRedaction(box.id);
    const laid = measured();
    assert.deepEqual([laid.widthRule, laid.widthHow.lineLimit, laid.unshaped, laid.fits], ['Word', 0.135, 1, ['Ada Quinn']]);
    for (const step of [back, again, back]) {
      await step();
      assert.deepEqual(measured(), laid, what);
    }
    assert.deepEqual([box.matchPick ?? null, box.color], [null, null]);
  }
});

test('a bar pinned and filtered before it was refined keeps its new edges and face when those are undone', { skip }, async () => {
  const { page, bars: [box], settle, type, back, again } = await open({ 'Ada Quinn': 100 }, [{ x: 50, w: 100, refineInfo: between }]);
  await page.selectRedaction(box.id);
  type('ns-starts-with', 'a');
  page.setBoxMatch(box.id, 'Ada Quinn');
  await settle();
  // let go, the bar is refined: its edges move by a twentieth of a pixel, the line's own face and a letter beside the black are found
  Object.assign(box, { x: 50.05, w: 99.97, bold: true, fontFamily: 'Georgia' });
  Object.assign(box.nameSettings, { endsWith: 'n', endsWithAuto: true });
  box.refineInfo = { ...between, exact: true, x: box.x, w: box.w };
  await page.calculateWidthsForRedaction(box.id);
  const now = () => [box.x, box.w, box.bold, box.fontFamily, page.rmGrade(box)], refined = now();
  assert.equal(page.rmGrade(box), 'exact');
  assert.equal(await back(), 'pinned name');
  assert.deepEqual([now(), box.matchPick, box.nameSettings.endsWith], [refined, null, 'n'], 'a pin is undone and nothing else');
  for (const step of [back, again, again]) {
    await step();
    assert.deepEqual(now(), refined);
  }
  assert.deepEqual([box.matchPick, box.nameSettings.startsWith], ['Ada Quinn', 'a']);
});

test('Apply to all bars gives every bar its own formats back', { skip }, async () => {
  const { page, bars, change, back, again } = await open({ 'Ada Quinn': 100 }, [{ x: 50, w: 100 }, { x: 300, w: 100 }]);
  await page.selectRedaction(bars[0].id);
  change('fmt-add', { value: '{Last}' });
  const formats = () => bars.map(b => b.nameSettings.formats.map(f => f.pattern).join(' '));
  page.applyNameFormatToAll();
  assert.deepEqual(formats(), Array(2).fill('{First} {Last} {Last}'));
  assert.equal(await back(), 'formats of all bars');
  assert.deepEqual(formats(), ['{First} {Last} {Last}', '{First} {Last}']);
  await again();
  assert.deepEqual(formats(), Array(2).fill('{First} {Last} {Last}'));
});
