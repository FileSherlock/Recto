// The engine beside api.js (engine.wasm): built from the sources it says it
// was built from, its letters this JavaScript's and its Letter case
// text_tool's — the matcher was JavaScript once, and a name must not fit a bar
// in one language and miss it in the other.
//
//   node --test tests/plugins/redaction_matching/engine.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..'), plugin = path.join(repo, 'web', 'plugins', 'redaction_matching');
const skip = !fs.existsSync(path.join(plugin, 'api.js')) && 'plugin not installed';

// The engine the suite runs: the plugin's own — or the one RM_WASM names, an
// engine built with one thing changed, to see whether a test notices
// (tools/mutants.mjs abi). That one carries no stamp of the sources.
const ENGINE = process.env.RM_WASM || path.join(plugin, 'engine.wasm');

// The page api.js needs to start: nothing but the core's names, and the engine's file.
async function page(extra = {}) {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, performance, structuredClone, TextEncoder, TextDecoder,
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, fonts: { ready: Promise.resolve() } },
    state: {}, els: {}, PDFHooks: { on() {}, emit() {} }, assetURL: p => p,
    fetch: async url => (/\.wasm$/.test(url) ? { ok: true, arrayBuffer: async () => fs.readFileSync(ENGINE) } : { ok: false, status: 404 }),
    ...extra,
  });
  ctx.window = ctx;
  for (const file of [...(extra.before || []), path.join(plugin, 'api.js')]) vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  assert.ok(await vm.runInContext('rmEngineReady', ctx), 'the matching engine loads');
  return Object.assign(ctx, { sees: name => vm.runInContext(name, ctx) });
}

test('engine.wasm is built from engine/ as it is', { skip: skip || (process.env.RM_WASM && 'another engine is being tried (RM_WASM)') || (!fs.existsSync(path.join(repo, 'engine', 'Cargo.toml')) && 'the engine\'s sources are not here (they are in redaction-matching-rust)') }, async () => {
  const { sourceStamp, wasmStamp } = await import(pathToFileURL(path.join(repo, 'tools', 'build-engine.mjs')).href);
  assert.equal(await wasmStamp(), sourceStamp(), 'engine/ changed since engine.wasm was built — run: npm run build:engine');
});

test('the host\'s defaults are the engine\'s, and every format it offers reads', { skip }, async () => {
  const p = await page(), defs = p.sees('rmEngine.defs');
  assert.equal(p.sees('DEFAULT_NAME_FORMAT'), defs.default_format);
  assert.equal(p.sees('RM_DEFAULT_TOLERANCE_PX'), defs.consts.RM_DEFAULT_TOLERANCE_PX);
  // (the parts as the editor offers them, in their order: written here, so that the engine's answer is held to something)
  assert.equal(Object.keys(p.sees('NAME_PART_DEFS')).join(), 'first,firstInitial,middle,middleInitial,last,lastInitial,nickname,prefix,suffix,mr,ms,mrs,miss,email,emailUser,emailDomain');
  assert.equal(defs.parts.map(d => d.field).join(), Object.keys(p.sees('NAME_PART_DEFS')).join());
  const offered = [...p.sees('NAME_FORMAT_PRESETS'), ...defs.fields.flatMap(f => [...f.on, ...f.off])];
  for (const pattern of offered) {
    const parsed = p.parseNamePattern(pattern);
    assert.ok(!parsed.error && parsed.variants.length, `${pattern}: ${parsed.error}`);
    assert.equal(p.patternOfNameTree(parsed.tree), pattern, 'the pills write it back as it was');
  }
  assert.ok(Object.keys(p.sees('NAME_FIELDS')).length >= 12 && p.sees('NAME_WIKI_LIST').startsWith('https://') && p.sees('NAME_ADDRESS_BOOK').startsWith('https://'));
});

test('a question the engine cannot answer is said in words, and the next one is answered', { skip }, async () => {
  const p = await page();
  assert.throws(() => p.rm('no_such_question', {}), /the engine has no no_such_question/);
  assert.throws(() => p.rm('parse_pattern', { src: 5 }), /parse_pattern: arguments/);
  assert.throws(() => p.rm('fit_range', {}), /fit_range: arguments/);
  assert.equal(p.rm('format_label', { src: '{LAST}, {First}' }), 'LAST, First');
  // numbers JSON cannot say cross as words, both ways
  const box = { id: 'b', type: 'redaction', page: 1, x: 10, y: 0, w: 50, h: 16, tolerance: NaN, refineInfo: { x: 10, w: 50, left: { kind: 'word' }, right: null, margin: { right: true } } };
  assert.ok(Number.isNaN(p.effectiveTolerance(box)));
  assert.equal(p.fitRange({ ...box, tolerance: 3 }).under, Infinity);
  // … the scale of the page among them: an em is the size times whatever the core says a point is
  for (const [scale, em] of [[2, 24], [NaN, NaN], [Infinity, Infinity], ['1.5', 18], [null, 0], [undefined, NaN]]) {
    p.GEO = { docPxPerPt: () => scale };
    assert.ok(Object.is(p.emPx(box), em), `a scale of ${scale}`);
  }
});

// Whatever the page hands over, the engine answers or says in words why not:
// it never falls over (a trap would leave every later question unanswered too).
test('no question, however malformed, makes the engine fall over', { skip }, async () => {
  // … asked of a page with nothing on it, and of one with a line of text, bars
  // between pens whose padding shows, a pair of halves and a name in quotes
  // before its address: there the engine's own questions to the page are answered
  const chars = [...'From: "'].map((c, k) => ({ c, x: k * 6, w: 6 }));
  const pen = (id, x, more = {}) => ({ id, type: 'redaction', page: 1, x, y: 5, w: 50, h: 16, sizePt: 12, ink: { x0: x - 2, x1: x + 52.5 },
    refineInfo: { exact: true, source: 'ocr', x, w: 50, left: { kind: 'word', space: 1 }, right: { kind: 'word', space: 1 } }, ...more });
  const boxes = [
    { id: 't1', type: 'embedded', page: 1, x: 0, y: 4, w: 400, h: 16, text: 'From: "Ada Quinn" <ada@quinn.org> wrote to Mr. Marsh', baseCharPositions: chars },
    pen('b', 10, { refineInfo: { exact: true, x: 10, w: 50, left: { kind: 'word', space: 1 }, right: null, blocked: { right: true } }, nameSettings: { field: 'twin' } }),
    pen('c', 64, { refineInfo: { x: 64, w: 50, left: null, right: { kind: 'word' }, blocked: { left: true } }, nameSettings: { field: 'address' } }),
    pen('d', 150), pen('e', 230), pen('f', 310),
    { id: 't2', type: 'ocr', page: 2, x: 0, y: 4, w: 100, h: 16, text: 'Quinn said so.' },
  ];
  const full = await page({ utbState: { boxes, selectedId: null, editingId: null, getBox: id => boxes.find(b => b.id === id) } });
  assert.equal(full.sees('rmPageToken')(1), 0, 'the bars\' page is the first the engine hears of');
  full.setNameList('people', [{ first: ['Ada'], last: ['Quinn'], email: ['ada@quinn.org'] }, { first: ['Bo'], last: ['Marsh'], gender: 'm' }]);
  let pulled = 0;
  const pulled0 = full.rmPulled;
  full.rmPulled = (...a) => { const v = pulled0(...a); if (v != null) pulled++; return v; };
  const said = { answered: 0, refused: 0 };
  const p = await page(), rm = p.rm;
  const bar = { id: 'b', me: true, page: 0, x: 10, y: 5, w: 50, h: 16 };
  const junk = [null, 0, -1, 1e308, 'x', '', [], {}, [[]], { bar: null }, { bar: {} }, { bar }, { bar, link: { i: 99, role: 'first', kind: 'row' }, twin: 99, w: [0, 0] },
    { bar, w: [5, 5] }, { bar, w: [0, 1e9] }, { bar, link: { i: 0, role: 'last', kind: 'line' }, pa: [0, 3], pb: [3, 3] }, { tree: [], path: [9, 9, 9] }, { tree: [{ t: 'opt', body: [] }], path: [0, 0], dir: -5 },
    { seq: [], from: 3, to: 9 }, { seq: [{ t: 'text', s: ' ' }], i: 99, node: { t: 'text', s: '' } }, { tree: [], key: 'nobody|first', at: 7 }, { variants: [{ parts: [], lits: [] }], v: {} },
    { variant: { parts: [{ field: 'first', kase: 'as' }], lits: [] }, v: { first: 'A' } }, { e: {} }, { e: { first: 'A', links: [1, 2] } }, { raw: { first: [[[]]], email: 5, links: 'x' } },
    { lists: [['nowhere', true]], hidden: ['x'], s: { formats: [{ pattern: '{{{[[[|||', on: true }] } }, { lists: [], a: { s: { formats: [] } }, b: { s: { formats: [] } } }, { src: '\\' }, { s: '\ud800', case: 'first' },
    { n: 0, at: 5, partner: 7 }, { n: 3, index: 99, delta: -7 }, { key: null, pair: true, linked: false }, { detected: [], natural: 'NaN' }, { before: '😀😀😀From: "', after: '' },
    { sw: { text: '' }, ew: { text: '' }, remnants: [['left', 'A'], ['up', 'B']] }, { bar, s: {}, template: [] },
    { page: 0 }, { page: 99 }, { page: 0, w: [0, 1] }, { page: 0, link: { i: 99, role: 'last', kind: 'line' }, twin: 0, w: [0, 1], tw: [0, 1], v: [[0, 3], [9, 9]], own: [0, 7] }, { lists: [['people', true]], pages: [[0, 1], [0, 2], [99, 3]] }, { lists: [], pages: [[0, -1]] }];
  const names = ['defs', 'letters', 'parse_pattern', 'pattern_of_tree', 'name_from_pattern', 'names_of_pattern', 'format_label', 'alt_of', 'alt_kase', 'alt_next', 'tree_insert', 'tree_remove', 'tree_wrap',
    'tree_unwrap', 'tree_step', 'tree_move', 'tree_add', 'variant_halves', 'name_entry', 'name_gender', 'typed_entry', 'split_names', 'entry_full', 'entry_also', 'entry_links', 'spellings', 'writes_middle',
    'set_list', 'set_typed', 'set_entries', 'letter_filter', 'gender_filter', 'make_names', 'pair_persons', 'sample_names', 'apply_case', 'link_for', 'twin_bar', 'open_side', 'facts', 'fit_range',
    'seen_padding', 'fits_range', 'space_width', 'bar_line', 'bar_field', 'read_surnames', 'narrow_habit', 'settle_field', 'remnant_filters', 'relations', 'match_info', 'pair_readings', 'entry_verdict',
    'shown_pick', 'is_written', 'unread_page', 'label', 'pin_plan', 'cycle_target', 'page_relations', 'all_facts', 'label_bar'];
  let asked = 0;
  for (const f of names)
    for (const a of junk) {
      asked++;
      for (const nums of [null, new Float64Array(3), new Float64Array([NaN, Infinity, -1, 0, 1e300, 2])]) {
        try { rm(f, a, nums); } catch (e) { assert.ok(!/failed in the engine/.test(e.message), `${f}(${JSON.stringify(a)}): ${e.message}`); }
        try { full.rm(f, a, nums); said.answered++; } catch (e) { said.refused++; assert.ok(!/failed in the engine/.test(e.message), `on a page with bars, ${f}(${JSON.stringify(a)}): ${e.message}`); }
      }
    }
  assert.ok(asked > 2000);
  assert.ok(said.answered > 1000 && pulled > 300, `${said.answered} answered, ${said.refused} refused in words; the page answered the engine ${pulled} times`);
  assert.equal(full.sees('rmEngine.restarts'), 0);
  assert.equal(p.sees('rmEngine.restarts'), 0);
  // … and it still answers
  assert.equal(rm('format_label', { src: '{First} {Last}' }), 'First Last');
  for (const [name, args] of [['rm_verdict', [9, 9, 9]], ['rm_fits', [NaN, NaN, NaN, NaN]], ['rm_pinned', [1, 2, 3, 4]]]) assert.equal(typeof p.sees('rmEngine.x')[name](...args), 'number');
});

// The engine by itself, as api.js holds it: a question in, an answer out, and
// `pull` what the page says when the engine asks about it — a text, or
// [a text, the word beside it] (beside a list of bars: the place of the bar
// the question is about, + 1).
async function engine(pull) {
  let x;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const put = (bytes, head) => { const at = x.rm_alloc(bytes.length + head); new Uint8Array(x.memory.buffer, at + head, bytes.length).set(bytes); return at; };
  ({ instance: { exports: x } } = await WebAssembly.instantiate(fs.readFileSync(ENGINE), { rm: { pull: (kind, a, b) => {
    const said = pull(kind, a, b);
    if (said == null) return 0;
    const [text, beside] = Array.isArray(said) ? said : [said, 0], bytes = enc.encode(text), at = put(bytes, 8);
    new DataView(x.memory.buffer).setUint32(at, bytes.length, true);
    new DataView(x.memory.buffer).setUint32(at + 4, beside, true);
    return at;
  } } }));
  const ask = (f, a) => {
    const req = enc.encode(JSON.stringify({ f, a })), at = put(req, 0), out = x.rm_call(at, req.length, 0, 0);
    x.rm_free(at, req.length);
    const len = new DataView(x.memory.buffer).getUint32(out, true), answer = JSON.parse(dec.decode(new Uint8Array(x.memory.buffer, out + 4, len)));
    x.rm_free(out, len + 4);
    return answer;
  };
  return Object.assign(ask, { exports: x });
}

// A page the engine cannot read is not an empty page: the question fails, in
// words, where an answer made of half a page would be a wrong one.
test('an answer of the page the engine cannot read fails the question', { skip }, async () => {
  const bar = { id: 'b', me: true, page: 0, x: 10, y: 5, w: 50, h: 16, ri: { x: 10, w: 50 } }, asked = [];
  let page = () => null;
  const ask = await engine((kind, a) => { asked.push(kind); return page(kind, a); });
  assert.deepEqual(ask('link_for', { bar }), { ok: null }, 'a page with nothing to say is an empty page');
  assert.deepEqual(asked, [1], 'the page\'s bars are asked for');
  // … but only where the answer can turn on them: a bar no refiner looked at has no link, one that is no address no twin
  assert.deepEqual([ask('link_for', { bar: { ...bar, ri: undefined } }), ask('twin_bar', { bar })], [{ ok: null }, { ok: null }]);
  assert.deepEqual(asked, [1], 'the page is not asked');
  page = () => [JSON.stringify([{ ...bar, me: undefined }, { ...bar, id: 'c', me: undefined, x: 70 }]), 1];
  assert.deepEqual(ask('link_for', { bar }), { ok: null });
  for (const said of ['[{"id":', '{"bars":[]}', '[{"id":"c","x":"wide"}]', 'no']) {
    page = () => said;
    // (… each time it is asked: what could not be read is not kept, as an empty page, under its bytes)
    for (const time of ['first', 'second', 'third'])
      assert.match(ask('link_for', { bar }).err ?? '', /^the page's answer to pull 1: /, `${said}, the ${time} time`);
  }
  // … and the next question is answered
  page = () => null;
  assert.deepEqual(ask('format_label', { src: '{First} {Last}' }), { ok: 'First Last' });
});

// There is one engine, and a call in progress has it: a question asked from
// inside the page's answer to a pull is refused in words by the engine itself,
// and the question around it is answered as if nothing had been asked. (The
// host then fails the outer one too: the test after next.)
test('a question asked while the page answers a pull is refused by the engine', { skip }, async () => {
  const word = { kind: 'word' };
  const a = { id: 'a', page: 0, x: 60, y: 100, w: 18, h: 16, size: 12, ri: { x: 60, w: 18, left: word, br: true } };
  const b = { id: 'b', page: 0, x: 82, y: 100, w: 30, h: 16, size: 12, ri: { x: 82, w: 30, right: word, bl: true } };
  let inner = null, during = () => {};
  const ask = await engine(() => { during(); return [JSON.stringify([a, b]), 1]; });
  const alone = ask('link_for', { bar: { ...a, me: true } });
  assert.deepEqual(alone, { ok: { i: 1, id: 'b', role: 'first', kind: 'row' } });
  during = () => { inner = ask('format_label', { src: '{First} {Last}' }); };
  assert.deepEqual(ask('link_for', { bar: { ...a, me: true } }), alone, 'the question around it');
  assert.match(inner?.err ?? '', /^a call is in progress/);
  during = () => {};
  assert.deepEqual(ask('link_for', { bar: { ...a, me: true } }), alone, 'and the next one');
});

// Beside a list of bars the page says which of them the question is about (its
// place, + 1). A place past the list's end is none of them — "it is not among
// them" — and no fall.
test('a place of the asked bar past the end of the page\'s bars is none', { skip }, async () => {
  const word = { kind: 'word' };
  const a = { id: 'a', page: 0, x: 60, y: 100, w: 18, h: 16, size: 12, ri: { x: 60, w: 18, left: word, br: true } };
  const b = { id: 'b', page: 0, x: 82, y: 100, w: 30, h: 16, size: 12, ri: { x: 82, w: 30, right: word, bl: true } };
  let beside = 0;
  const ask = await engine(() => [JSON.stringify([a, b]), beside]);
  const none = ask('link_for', { bar: { ...a, me: true } });
  assert.equal(none.err, undefined);
  for (beside of [3, 4, 99, 0xffffffff]) assert.deepEqual(ask('link_for', { bar: { ...a, me: true } }), none, `beside ${beside}`);
  beside = 1;
  assert.deepEqual(ask('link_for', { bar: { ...a, me: true } }), { ok: { i: 1, id: 'b', role: 'first', kind: 'row' } });
  beside = 2;
  assert.deepEqual(ask('link_for', { bar: { ...b, me: true } }), { ok: { i: 0, id: 'a', role: 'last', kind: 'row' } });
});

// The engine gives back what it takes — a question, an answer, what the page
// said to a pull, whatever their size (the answer "[]" is two bytes), why it
// fell: its memory after a thousand rounds is its memory after twenty thousand.
test('the engine gives back the room it takes', { skip }, async () => {
  const bar = { id: 'b', me: true, page: 0, x: 10, y: 5, w: 50, h: 16, ri: { x: 10, w: 50 } };
  let said = '[]';
  const ask = await engine(() => [said, 0]), x = ask.exports;
  const round = k => {
    said = k % 3 ? ['[]', '', '[ ]'][k % 3] : JSON.stringify([{ ...bar, me: undefined }, { ...bar, id: `c${k % 7}`, me: undefined, x: 70 }]);
    ask('link_for', { bar });
    ask('format_label', { src: '{First} {Last}' });
    ask('no_such_question', {});
    const why = x.rm_panic() >>> 0;
    if (why) x.rm_free(why, new DataView(x.memory.buffer).getUint32(why, true) + 4);
  };
  for (let k = 0; k < 1000; k++) round(k);
  const size = x.memory.buffer.byteLength;
  for (let k = 0; k < 20000; k++) round(k);
  assert.equal(x.memory.buffer.byteLength, size, 'no room is lost');
});

// Three questions are asked for every name of every bar, and so are plain
// numbers in and out, exports of their own (abi.rs). Each must say what the
// question in words says, argument for argument.
test('the three numeric exports answer as the questions they stand for', { skip }, async () => {
  const p = await page(), x = p.sees('rmEngine.x'), num = p.sees('rmNum');
  const codes = [0, 1, 2, 3, 4, 5];
  for (const pair of [0, 1]) for (const a of codes) for (const b of codes)
    assert.equal(x.rm_verdict(pair, a, b), p.rm('entry_verdict', { pair: !!pair, a, b }), `rm_verdict(${pair}, ${a}, ${b})`);
  assert.ok(codes.some(a => codes.some(b => x.rm_verdict(0, a, b) !== x.rm_verdict(1, a, b))), 'a pair is judged by both its halves');
  for (const over of [0, 0.5, 3, NaN, Infinity]) for (const under of [0, 0.25, 6.4, NaN, Infinity]) for (const measured of [47, 50, 50.5, 53, 56.4, NaN]) for (const bar of [50, NaN])
    assert.equal(!!x.rm_fits(over, under, measured, bar), p.rm('fits_range', { over: num(over), under: num(under), measured: num(measured), bar: num(bar) }), `rm_fits(${over}, ${under}, ${measured}, ${bar})`);
  // isPinned: this reading is the bar's pick — or it is a pair's, the bar has none of its own and its partner's is this one
  for (let m = 0; m < 16; m++) {
    const [same, pair, has, partner] = [m & 1, m & 2, m & 4, m & 8].map(Boolean);
    assert.equal(!!x.rm_pinned(same, pair, has, partner), same || (pair && !has && partner), `rm_pinned(${same}, ${pair}, ${has}, ${partner})`);
  }
});

// A page's bars are the same bytes whichever of them a question is about, and
// the engine reads them once and keeps them while they are (abi.rs, Kept).
// What it keeps must not show: an engine that has answered a thousand
// questions about a handful of pages says what a new one says.
test('the engine keeps a page\'s bars from question to question and answers as one that keeps nothing', { skip }, async () => {
  let s = 99;
  const r = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = list => list[Math.floor(r() * list.length)];
  const side = () => pick([undefined, undefined, { kind: 'word' }, { kind: 'column' }]);
  // nine pages (more than the engine keeps), bars in rows, a pair of halves on some
  const pages = Array.from({ length: 9 }, (_, p) => Array.from({ length: 2 + Math.floor(r() * 6) }, (_, k) => {
    const x = 40 + k * 90, left = side(), right = side();
    return { id: `p${p}b${k}`, page: p, x, y: 100 + 22 * Math.floor(k / 3), w: 70 + Math.floor(r() * 20), h: 16, size: 12, field: pick([undefined, undefined, 'twin', 'address']),
      ri: r() < 0.85 ? { x, w: 60, left, right, bl: !left && r() < 0.8, br: !right && r() < 0.8 } : undefined };
  }));
  let at = null;
  const page = () => [JSON.stringify(pages[at.p]), at.k + 1];
  const kept = await engine(page);
  let asked = 0, linked = 0, twins = 0;
  for (let n = 0; n < 1500; n++) {
    at = { p: Math.floor(r() * pages.length) }; at.k = Math.floor(r() * pages[at.p].length);
    // (now and then a bar changes: the page's bytes are others)
    if (r() < 0.1) pages[at.p][at.k].x += pick([0.5, -3, 40]);
    const bar = { ...pages[at.p][at.k], me: true };
    for (const f of [pick(['link_for', 'relations']), pick(['twin_bar', 'relations'])]) {
      const answer = kept(f, { bar });
      assert.deepEqual(answer, (await engine(page))(f, { bar }), `${f} about bar ${at.k} of page ${at.p}, question ${n}`);
      asked++;
      if (answer.ok?.role || answer.ok?.link) linked++;
      if (answer.ok?.twin || (f === 'twin_bar' && answer.ok)) twins++;
    }
  }
  assert.ok(asked === 3000 && linked > 100 && twins > 20, `${asked} questions, ${linked} with a link, ${twins} with a twin`);
});

// The host writes a bar's view once and keeps it while the bar reads the same
// (rmBarRaw); a list's bytes while each of its bars does. Whatever is changed
// on a box, in place or by a new object, the bytes a pull hands over are those
// of the views made afresh.
test('what the host keeps of a bar\'s view is never stale', { skip }, async () => {
  const p = await page();
  let s = 7;
  const r = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = list => list[Math.floor(r() * list.length)];
  const num = () => pick([0, 1, 2.5, -1, 12, 100.25, NaN, Infinity, undefined, null, '3', '']);
  const side = () => pick([null, undefined, { kind: pick(['word', 'column', 'punct', undefined, 5]), partial: pick([true, false, undefined]), space: num() }]);
  const refine = () => pick([undefined, null, { exact: pick([true, false, undefined]), x: num(), w: num(), source: pick(['ocr', 'pdf', undefined, '']), tolerance: num(), slack: num(),
    margin: pick([undefined, { left: r() < 0.5, right: r() < 0.5 }]), blocked: pick([undefined, { left: r() < 0.5, right: r() < 0.5 }]), left: side(), right: side() }]);
  const fresh = k => ({ id: `b${k}`, type: 'redaction', page: pick([1, 2, '1']), x: num(), y: num(), w: num(), h: num(), sizePt: num(), uppercase: pick([false, true, 'last']), tolerance: num(),
    refineInfo: refine(), ink: pick([undefined, { x0: num(), x1: num() }]), widthHow: pick([undefined, { far: pick(['left', undefined]), lineLimit: num() }]), nameSettings: pick([undefined, { field: pick(['twin', 'address', null]) }]) });
  // one change to a box: a field set, an object replaced, or something inside one set in place
  const change = b => pick([
    () => { b[pick(['x', 'y', 'w', 'h', 'sizePt', 'tolerance'])] = num(); },
    () => { b[pick(['widthRule', 'widthFace', 'widthLoosePens', 'widthOpenSide', 'widthError', 'uppercase'])] = pick([undefined, true, 'left', 'both', '', 0]); },
    () => { b.page = pick([1, 2, '1', 3]); }, () => { b.id = pick([b.id, `${b.id}x`, 7]); },
    () => { b.refineInfo = refine(); }, () => { b.ink = pick([undefined, { x0: num(), x1: num() }]); },
    () => { if (b.refineInfo) b.refineInfo[pick(['exact', 'x', 'w', 'source', 'tolerance', 'slack'])] = pick([num(), true, 'pdf']); },
    () => { if (b.refineInfo) b.refineInfo[pick(['left', 'right'])] = side(); },
    () => { const e = b.refineInfo?.[pick(['left', 'right'])]; if (e) e[pick(['kind', 'partial', 'space'])] = pick([num(), 'word', 'column', true]); },
    () => { if (b.refineInfo) b.refineInfo[pick(['margin', 'blocked'])] = pick([undefined, { left: r() < 0.5, right: r() < 0.5 }]); },
    () => { const m = b.refineInfo?.[pick(['margin', 'blocked'])]; if (m) m[pick(['left', 'right'])] = r() < 0.5; },
    () => { if (b.ink) b.ink[pick(['x0', 'x1'])] = num(); },
    () => { b.widthHow = pick([undefined, { far: pick(['left', 'right', undefined]), lineLimit: num() }]); },
    () => { if (b.widthHow) b.widthHow[pick(['far', 'lineLimit'])] = pick([num(), 'left']); },
    () => { b.nameSettings = pick([undefined, { field: pick(['twin', 'address', 'surname', null]) }]); },
    () => { if (b.nameSettings) b.nameSettings.field = pick(['twin', 'quoted', null]); },
    () => { b.widths = pick([undefined, {}, { Ada: 1 }]); b.widthError = pick([undefined, 'the face failed']); },
    () => { b.labelText = 'x'; b.matchPick = pick([undefined, 'Ada']); },            // (nothing of the view)
  ])();
  const dec = new TextDecoder();
  let changed = 0, same = 0, last = null;
  for (let round = 0; round < 60; round++) {
    const list = Array.from({ length: 1 + Math.floor(r() * 12) }, (_, k) => fresh(k));
    for (let step = 0; step < 60; step++) {
      for (let n = Math.floor(r() * 3); n > 0; n--) change(pick(list));
      if (r() < 0.05) p.sees('rmForgetPages')();
      const me = pick([...list, null]), pulled = p.rmBarsPulled('test', list, me), text = dec.decode(pulled.bytes);
      assert.equal(text, JSON.stringify(list.map(b => p.rmBarView(b))), `round ${round}, step ${step}`);
      assert.equal(pulled.beside, list.indexOf(me) + 1);
      if (text === last) same++; else changed++;
      last = text;
    }
  }
  assert.ok(changed > 1000 && same > 500, `${changed} pulls after a change that shows, ${same} with nothing changed`);
});

// A page of bars and lines for the tests of what is kept between questions:
// rows of bars that a refiner looked at, some of them halves, in quotes or
// addresses, over text of a reader's and the PDF's own.
function crowd(r, pick, { pages = 3, bars = 8 } = {}) {
  const side = () => pick([undefined, null, { kind: 'word', space: pick([1, 2.5]) }, { kind: 'column', space: 1 }, { kind: 'ink' }]);
  const boxes = [];
  for (let page = 1; page <= pages; page++) {
    for (let k = 0; k < bars; k++) {
      const x = 40 + (k % 4) * 90, y = 100 + 22 * Math.floor(k / 4), w = 60 + Math.floor(r() * 30), left = side(), right = side();
      boxes.push({ id: `p${page}b${k}`, type: 'redaction', page, x, y, w, h: 16, sizePt: 12, fontFamily: pick(['Times New Roman', 'Arial']), tolerance: pick([3, 1, 0.3]), uppercase: pick([false, false, true]), ink: pick([undefined, { x0: x - 2, x1: x + w + 2 }]),
        refineInfo: r() < 0.85 ? { exact: r() < 0.6, source: pick(['ocr', 'pdf']), x, w, left, right, blocked: { left: !left && r() < 0.8, right: !right && r() < 0.8 } } : undefined });
    }
    for (let l = 0; l < 4; l++) {
      const text = pick(['It was Quinn who told Marsh and Quinn left', 'From: "', 'Ada Quinn met Bo Marsh', 'Quinn said so. Marsh and Quinn agreed', 'then Bo MARSH and Ada QUINN sat', 'a quinn is no Quinn']);
      boxes.push({ id: `p${page}t${l}`, type: pick(['ocr', 'embedded', 'ocr']), page, x: 0, y: 101 + 22 * l, w: 400, h: 14, text, baseCharPositions: [...text].map((c, i) => ({ c, x: i * 6, w: 6 })) });
    }
  }
  return boxes;
}
const seeded = s => () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const model = boxes => ({ boxes, selectedId: null, editingId: null, getBox(id) { return this.boxes.find(b => b.id === id) || null; } });
const PEOPLE = [{ first: ['Ada'], last: ['Quinn'] }, { first: ['Bo'], last: ['Marsh'] }, { first: ['Cy', 'Cyrus'], last: ['Park'] }, { first: ['Dee'], last: ['Ito'], email: ['dee@ito.org'] }];
const shaper = (asked = []) => ({ widths: async body => { asked.push(body); return { results: body.strings.map(s => ({ width: [...s].reduce((w, c) => w + 5 + (c.charCodeAt(0) % 7) / 2, 0) * (body.family === 'Arial' ? 1.1 : 1) })) }; } });
const GEO = { docScale: () => 400 / 3, docPxPerPt: () => 96 / 72, docPtToPx: pt => pt * 96 / 72 };

// A run of questions reads the page once (rmLook; abi.rs, "A look"). What it
// answers is what each question answers by itself — also when a box was changed
// between two runs, or in the middle of one by the plugin's own hand.
test('a run of questions answers as each question does alone', { skip }, async () => {
  const r = seeded(11), pick = list => list[Math.floor(r() * list.length)], bar = o => o && { other: o.other?.id, role: o.role, kind: o.kind };
  const p = await page({ utbState: model([]), Shaping: shaper(), GEO, renderBox() {} });
  p.setNameList('people', structuredClone(PEOPLE));
  let linked = 0, twins = 0, again = 0, labelled = 0;
  for (let round = 0; round < 25; round++) {
    p.utbState.boxes = crowd(r, pick, { pages: 1 + round % 4, bars: 2 + Math.floor(r() * 9) });
    const bars = p.getRedactionBoxes();
    for (const b of bars) if (r() < 0.3) b.nameSettings = { formats: [{ id: 'f1', pattern: pick(['{First} {Last}', '{Last}', '{Email}']), on: true }], field: pick(['twin', 'address', null]), own: r() < 0.5 };
    await p.calculateAllWidths();
    const verdicts = () => pick([null, null, Object.fromEntries(p.getBoxCandidates(bars[0]).map(n => [n, { verdict: pick(['consistent', 'contradicted', 'no-evidence']) }]))]);
    for (const b of bars) b.verdicts = verdicts();
    const alone = b => ({ facts: p.sees('rmFacts')(b), link: bar(p.linkFor(b)), twin: p.twinBar(b)?.id ?? null, range: p.fitRange(b), seen: p.seenPadding(), line: p.barLine(b), fits: p.getBoxMatchInfo(b).entries.map(e => [e.key, e.diff]) });
    for (let step = 0; step < 4; step++) {
      const single = bars.map(alone);
      for (const whole of [true, false]) assert.deepEqual(p.rmLook(() => bars.map(alone), whole), single, `round ${round}, step ${step}, ${whole ? 'the whole document' : 'a few bars'}`);
      single.forEach(x => { linked += !!x.link; twins += !!x.twin; });
      // … a bar is moved while the run is on, and the run told so
      const b = pick(bars), by = pick([0.5, -40, 90]);
      const during = p.rmLook(() => { bars.map(alone); b.x += by; p.rmLookAgain(); return bars.map(alone); }, r() < 0.5);
      assert.deepEqual(during, bars.map(alone), `round ${round}, step ${step}: moved in the middle`);
      again++;
      // a label in one question, and in the several it is made of
      for (const x of bars) {
        const { entries, near, loose } = p.getBoxMatchInfo(x), said = p.rmLabel(x), { tone, align, label } = p.rmPinnedLabel(x), { name } = p.shownMatch(x, entries, near);
        assert.deepEqual([said.shown, said.tone, said.align, said.n, said.standing, said.loose], [name, tone, align, entries.length, p.sees('standing')(x, entries), loose]);
        assert.equal(said.written, !!label);
        labelled += !!label;
      }
    }
  }
  assert.ok(linked > 200 && twins > 20 && again === 100 && labelled > 200, `${linked} linked, ${twins} twins, ${labelled} labelled`);
  assert.equal(p.sees('rmEngine.restarts'), 0);
});

// What is measured stays on a bar as numbers until somebody asks for
// `box.widths` (rmHoldWidths): then it is an object like any other, and what is
// written on it counts — on that bar, and no other that was measured alike.
test('a bar\'s widths are numbers until they are asked for, and then what is written on them counts', { skip }, async () => {
  const bar = (id, more) => ({ id, type: 'redaction', page: 1, x: 100, y: 100, w: 60, h: 16, sizePt: 12, tolerance: 3, fontFamily: 'Times New Roman', ...more });
  const two = [bar('a'), bar('b', { y: 200 })], held = b => typeof Object.getOwnPropertyDescriptor(b, 'widths').get === 'function';
  const asked = [], p = await page({ utbState: model(two), Shaping: shaper(asked), GEO, renderBox() {} });
  p.setNameList('people', structuredClone(PEOPLE));
  await p.calculateAllWidths();
  const [a, b] = two, fits = x => p.getBoxMatches(x).join('|'), names = p.getBoxCandidates(a), before = fits(a);
  assert.ok(held(a) && held(b) && before && fits(b) === before && held(a), 'labelled and asked for its fits, and still numbers');
  assert.equal(p.rmWidthOf(a, names[0]), (await p.measureNames(a, [...names])).widths[names[0]]);
  assert.equal(p.rmWidthOf(a, 'Nobody'), undefined);
  assert.ok(held(a));
  // looked at: an object with every name, own, enumerable and to be written on
  const keys = Object.keys(a), widths = a.widths;
  assert.ok(!held(a) && held(b) && a.widths === widths);
  assert.deepEqual([Object.keys(a), Object.keys(widths)], [keys, [...names]]);
  assert.equal(fits(a), before);
  // written on, in place
  const [first] = p.getBoxMatches(a), other = names.find(n => !p.getBoxMatches(a).includes(n));
  widths[first] = 500; widths[other] = 60;
  assert.ok(!fits(a).includes(first) && p.getBoxMatches(a)[0] === other, 'the width written is the width');
  assert.equal(fits(b), before, 'the bar measured alike keeps its own');
  delete widths[other];
  assert.ok(!p.getBoxMatches(a).includes(other));
  // put there by somebody else, copied, taken away
  b.widths = { [other]: 60 };
  assert.deepEqual([...p.getBoxMatches(b)], [other]);
  await p.calculateWidthsForRedaction('b');
  assert.ok(held(b));
  const copy = { ...b };
  assert.ok(!held(b) && copy.widths === b.widths && fits(copy) === fits(b));
  await p.calculateWidthsForRedaction('b');
  delete b.widths;
  assert.deepEqual([...p.getBoxMatches(b)], []);
  // a name every object answers to is no width where it has none
  p.setNameList('people', ['constructor', 'toString', 'Ada Quinn'].map(n => ({ last: [n] })));
  p.Shaping.widths = async body => ({ results: body.strings.map(s => ({ width: s === 'constructor' ? 60 : s === 'toString' ? 0 : 61 })) });
  await p.calculateAllWidths();
  assert.deepEqual([...p.getBoxMatches(a)], ['constructor', 'Ada Quinn']);
});

// Most bars of a document ask for the same names in the same face: in one pass
// the shaper is asked once — and what a reader says of one bar is that bar's.
test('a pass asks the shaper once for what its bars share, and the next pass asks again', { skip }, async () => {
  const bar = (id, more) => ({ id, type: 'redaction', page: 1, x: 100, y: 100 + 30 * id, w: 60, h: 16, sizePt: 12, tolerance: 3, fontFamily: 'Times New Roman', ...more });
  const bars = [bar(1), bar(2), bar(3), bar(4, { fontFamily: 'Arial' }), bar(5, { sizePt: 14 }), bar(6, { bold: true }), bar(7, { uppercase: true }), bar(8, { letterSpacing: 0.1 }), bar(9, { spaceWidth: 5, defaultSpaceWidth: false })];
  const asked = [], p = await page({ utbState: model(bars), Shaping: shaper(asked), GEO, renderBox() {} });
  p.setNameList('people', structuredClone(PEOPLE));
  await p.calculateAllWidths();
  asked.length = 0;
  await p.calculateAllWidths();
  assert.equal(asked.length, 7, 'three bars alike, and six that each differ in one thing');
  const alone = await Promise.all(bars.map(async b => ({ ...(await p.measureNames(b, [...p.getBoxCandidates(b)])).widths })));
  asked.length = 0;
  await p.calculateAllWidths();
  assert.equal(asked.length, 7, 'the next pass asks again');
  bars.forEach((b, i) => assert.deepEqual({ ...b.widths }, alone[i], `bar ${b.id}`));
  // a reader has other widths for one bar, and none for one name of another
  p.ocrMeasureWidths = async (box, strings) => (box.id === 2 ? { widths: strings.map((_, i) => 50 + i) } : box.id === 3 ? { rule: 'Word', widths: strings.map((_, i) => (i ? 60 : null)) } : null);
  await p.calculateAllWidths();
  assert.deepEqual({ ...bars[0].widths }, alone[0]);
  assert.deepEqual(Object.values(bars[1].widths), [...p.getBoxCandidates(bars[1])].map((_, i) => 50 + i));
  assert.deepEqual([Object.keys(bars[2].widths).length, bars[2].unshaped], [p.getBoxCandidates(bars[2]).length - 1, 1]);
  assert.deepEqual([bars[0].unshaped, bars[1].unshaped], [0, 0]);
  // an error is not kept: the shaper that failed for one bar is asked for the next
  delete p.ocrMeasureWidths;
  let failed = 0;
  const well = p.Shaping.widths;
  p.Shaping.widths = async body => (failed++ ? well(body) : { results: body.strings.map(() => ({ width: 0, error: 'not yet' })) });
  await p.calculateAllWidths();
  assert.ok(bars[0].widthError && !Object.keys(bars[0].widths).length && !bars[1].widthError && Object.keys(bars[1].widths).length);
});

// The document's habits are read a page at a time, and a page only when it
// reads differently (surnameHabit; place.rs, surname_habit). Whatever changes,
// they are what the whole document says read afresh.
test('the habits of a document are those of its pages as they stand', { skip }, async () => {
  const r = seeded(5), pick = list => list[Math.floor(r() * list.length)];
  const p = await page({ utbState: model([]), renderBox() {} });
  p.setNameList('people', structuredClone(PEOPLE));
  let pages = 0;
  const pulled0 = p.rmPulled;
  p.rmPulled = (kind, ...a) => { if (kind === 7) pages++; return pulled0(kind, ...a); };
  const seen = { alone: 0, capitals: 0, neither: 0 };
  let quiet = 0, one = 0;
  for (let round = 0; round < 12; round++) {
    p.utbState.boxes = crowd(r, pick, { pages: 6, bars: 6 });
    p.surnameHabit();
    for (let step = 0; step < 30; step++) {
      const { boxes } = p.utbState, box = pick(boxes), people = p.state.nameLists.find(l => l.id === 'people');
      const change = pick([null, 'move', 'move', 'text', 'letters', 'page', 'remove', 'add', 'type', 'list', 'nowhere']);
      if (change === 'move') box.x += pick([1, -30, 200]);
      else if (change === 'text') { box.text = pick(['Quinn and Marsh and Quinn', '', 'then quinn']); if (box.type !== 'redaction') box.baseCharPositions = [...box.text].map((c, i) => ({ c, x: i * 6, w: 6 })); }
      else if (change === 'letters' && box.baseCharPositions) box.baseCharPositions = box.baseCharPositions.map(c => ({ ...c, x: c.x + 3 }));
      else if (change === 'page') box.page = pick([1, 2, 7]);
      else if (change === 'remove') boxes.splice(boxes.indexOf(box), 1);
      else if (change === 'add') boxes.push({ ...box, id: `new${round}-${step}` });
      else if (change === 'type') box.type = pick(['ocr', 'embedded', 'redaction']);
      else if (change === 'list') people.on = !people.on;
      const was = box.page, line = box.type !== 'redaction' && box.text;
      if (change === 'nowhere') box.page = NaN;
      pages = 0;
      const says = p.surnameHabit(), read = pages;
      assert.deepEqual({ ...says }, { ...p.readSurnames() }, `round ${round}, step ${step}: ${change}`);
      if (change === 'nowhere') box.page = was;
      if (change === null) { assert.equal(read, 0, 'nothing changed, nothing read'); quiet++; }
      if (change === 'move') { assert.ok(read <= 1, `one page changed, ${read} read`); one += read; }
      if (change === 'letters' && line) assert.equal(read, 1, 'letters that moved are read again');
      seen[says.alone ? 'alone' : says.capitals ? 'capitals' : 'neither']++;
      if (!people.on) people.on = true;
      p.surnameHabit();
    }
  }
  // the one page that said so goes, and what it said with it
  const line = (id, page, text) => ({ id, type: 'ocr', page, x: 0, y: 0, w: 300, h: 14, text });
  p.utbState.boxes = [line('a', 1, 'nothing here'), line('b', 2, 'saw Quinn, saw Quinn and saw Quinn')];
  assert.equal(p.surnameHabit().alone, true);
  p.utbState.boxes.pop();
  assert.equal(p.surnameHabit().alone, false);
  assert.ok(quiet > 10 && one > 30 && seen.alone > 15 && seen.capitals > 15 && seen.neither > 30, JSON.stringify({ quiet, one, ...seen }));
});

// Half a surrogate pair is no letter to the JavaScript matcher, and the page
// goes on with it. To the engine it crosses as U+FFFD — no letter either, one
// unit long — and nothing is refused: not a page's text, not a name, not a format.
test('half a surrogate pair crosses to the engine, in a text, a name and a format', { skip }, async () => {
  const half = '\ud83d', other = '\udc00';
  const boxes = [
    { id: 't1', type: 'embedded', page: 1, x: 0, y: 100, w: 300, h: 16, text: `Dear ${half} Quinn, said ${other}.`, baseCharPositions: [...`Dear ${half} `].map((c, k) => ({ c, x: k * 6, w: 6 })) },
    { id: 'b1', type: 'redaction', page: 1, x: 60, y: 100, w: 40, h: 16, sizePt: 12 },
  ];
  const p = await page({ utbState: { boxes, selectedId: null, editingId: null, getBox: id => boxes.find(b => b.id === id) } });
  assert.equal(p.rm('apply_case', { s: `a${half}b`, case: 'all' }), 'A\ufffdB');
  assert.equal(p.rm('apply_case', { s: `a${half}${other}b \\ud83d \\\\`, case: 'all' }), `A${half}${other}B \\UD83D \\\\`, 'a whole pair, and a backslash the text holds, cross as they are');
  assert.deepEqual([...p.sees('splitNames')(`Ada ${half}Quinn, ${other}`)], ['Ada \ufffdQuinn', '\ufffd']);
  assert.equal(p.matchesLetterFilter(`${half}da`, { startsWith: half }), true);
  const line = p.barLine(boxes[1]);
  assert.equal(typeof line.before, 'string', 'the bar\'s line is read');
  assert.ok(p.surnameHabit() && typeof p.surnameHabit().alone === 'boolean', 'and so is the document');
  const parsed = p.parseNamePattern(`{First}${half}{Last}`);
  assert.ok(!parsed.error && parsed.variants.length === 1);
  assert.equal(p.nameFromPattern(parsed.variants[0], { first: 'Ada', last: 'Quinn' }), 'Ada\ufffdQuinn');
});

// A trap gives back neither its stack nor what it had taken: the host starts
// a new engine from the same module, and what the engine held — the lists —
// is sent again when next asked for.
test('after a trap the engine is started afresh and answers as before', { skip }, async () => {
  const p = await page();
  p.setNameList('people', [{ first: ['Ada'], last: ['Quinn'] }, { first: ['Bo'], last: ['Marsh'], gender: 'm' }]);
  p.addCustomNames(['Cy Dee']);
  const names = () => [...p.makeNames(p.getActiveNameSettings())].join('|');
  const before = names(), engine0 = p.sees('rmEngine.x');
  assert.ok(before.includes('Ada Quinn') && before.includes('Cy Dee'));
  for (let trap = 1; trap <= 3; trap++) {
    // an engine that falls over in the next call
    const fallen = p.sees('rmEngine.x');
    p.sees('rmEngine').x = { ...fallen, rm_call() { throw new WebAssembly.RuntimeError('unreachable'); } };
    assert.throws(() => p.rm('format_label', { src: '{First}' }), /format_label failed in the engine: /);
    assert.equal(p.sees('rmEngine.restarts'), trap);
    assert.notEqual(p.sees('rmEngine.x'), fallen);
    assert.equal(p.rm('format_label', { src: '{First} {Last}' }), 'First Last', 'the next question is answered');
    assert.equal(names(), before, 'with the lists it held');
  }
  assert.notEqual(p.sees('rmEngine.x'), engine0);
  // … and real ones. No question the page asks makes the engine fall over, so
  // it has one that does nothing else (`fall`): the engine says why in its own
  // words, a new one is started, and it answers as before.
  for (let fall = 1; fall <= 2; fall++) {
    const fallen = p.sees('rmEngine.x'), restarts = p.sees('rmEngine.restarts');
    assert.throws(() => p.rm('fall'), /fall failed in the engine: panicked at [^]*asked to fall/);
    assert.equal(p.sees('rmEngine.restarts'), restarts + 1);
    assert.notEqual(p.sees('rmEngine.x'), fallen);
    assert.equal(p.rm('format_label', { src: '{LAST}' }), 'LAST');
    assert.equal(names(), before);
  }
  // … and a trap that says nothing: a request that lies outside the engine's memory
  {
    const fallen = p.sees('rmEngine.x'), restarts = p.sees('rmEngine.restarts');
    p.sees('rmEngine').x = { ...fallen, rm_call: () => fallen.rm_call(0xfffffff0, 64, 0, 0) };
    assert.throws(() => p.rm('format_label', { src: '{First}' }), /format_label failed in the engine: (?!panicked)/);
    assert.equal(p.sees('rmEngine.restarts'), restarts + 1);
    assert.equal(p.rm('format_label', { src: '{LAST}' }), 'LAST');
    assert.equal(names(), before);
  }
  // Where a browser will not start another at once, the fallen engine goes on:
  // what it was doing is forgotten (rm_reset), what it holds is kept — until
  // one started in the browser's own time takes its place.
  const WA = p.sees('WebAssembly'), Instance = WA.Instance, same = p.sees('rmEngine.x'), warned = [];
  WA.Instance = function () { throw new Error('no new engine to be had'); };
  p.console = { ...console, warn: (...a) => warned.push(a.join(' ')) };
  try {
    assert.throws(() => p.rm('fall'), /asked to fall/);
    assert.equal(p.sees('rmEngine.x'), same);
    assert.match(warned.join(), /could not be started again/);
    assert.equal(p.rm('format_label', { src: '{LAST}, {First}' }), 'LAST, First');
    assert.equal(names(), before);
    // … and again, as often as it falls
    assert.throws(() => p.rm('fall'), /asked to fall/);
    assert.equal(names(), before);
    // the one that was started meanwhile takes its place, and is given the lists
    await p.sees('rmEngine.coming');
    assert.notEqual(p.sees('rmEngine.x'), same, 'a new engine has taken its place');
    assert.equal(p.sees('rmEngine.coming'), null);
    assert.equal(names(), before);
  } finally {
    WA.Instance = Instance;
    p.console = console;
  }
  // a pattern nested 40,000 deep is no fall: it is read without a stack of its own
  const restarts = p.sees('rmEngine.restarts');
  assert.match(p.parseNamePattern(`${'['.repeat(40000)}{First}${']'.repeat(40000)}`).error, /^It makes 40001 variants/);
  assert.equal(p.sees('rmEngine.restarts'), restarts);
});

// "Nothing there" and "could not look" are two answers. A box that throws
// when it is read — a letter that is no object, a getter of another plugin's —
// makes the JavaScript's question throw. Here the engine asks the page while
// it works: the page says nothing, the engine finishes, and the question
// fails with the page's own error. Nothing is made of half a page — no link
// taken for missing, no pin dropped, no habit of the document kept.
test('a page that cannot be read fails the question, with the page\'s own error', { skip }, async () => {
  const bar = (id, x, more = {}) => ({ id, type: 'redaction', page: 1, x, y: 5, w: 50, h: 16, sizePt: 12,
    refineInfo: { exact: true, source: 'ocr', x, w: 50, left: { kind: 'word', space: 1 }, right: { kind: 'word', space: 1 } }, ...more });
  const chars = [...'Seen by Quinn and '].map((c, k) => ({ c, x: k * 6, w: 6 }));
  const boxes = [
    { id: 't', type: 'ocr', page: 1, x: 0, y: 4, w: 108, h: 16, text: 'Seen by Quinn and ', baseCharPositions: chars },
    bar('b1', 110, { refineInfo: { exact: true, source: 'ocr', x: 110, w: 50, left: { kind: 'word', space: 1 }, right: null, blocked: { right: true } } }),
    bar('b2', 164, { refineInfo: { exact: true, source: 'ocr', x: 164, w: 50, left: null, right: { kind: 'word', space: 1 }, blocked: { left: true } } }),
  ];
  const p = await page({ utbState: { boxes, selectedId: null, editingId: null, getBox: id => boxes.find(b => b.id === id) } });
  const [, b1, b2] = boxes, link = () => { const l = p.linkFor(b1); return l && [l.other.id, l.role]; };
  assert.deepEqual(link(), ['b2', 'first']);
  const line = p.barLine(b1).before;
  assert.match(line, /^Seen by Quinn and/);
  // the other bar cannot be read, once: the question throws what the page threw, and the engine is the same one
  const x = p.sees('rmEngine.x');
  let thrown = 0;
  Object.defineProperty(b2, 'y', { get() { if (!thrown++) throw new Error('this box cannot be read just now'); return 5; }, set() {}, configurable: true });
  assert.throws(link, /^Error: this box cannot be read just now$/);
  assert.equal(thrown, 1);
  assert.deepEqual(link(), ['b2', 'first'], 'the next question reads the page whole');
  assert.equal(p.sees('rmEngine.x'), x, 'the engine did not fall');
  assert.equal(p.sees('rmEngine.restarts'), 0);
  // a letter that is no object: the line is not read as half a line
  boxes[0].baseCharPositions = chars.map((c, k) => (k === 3 ? null : c));
  const typeError = e => e.name === 'TypeError';      // (the page's own TypeError, of another realm than this test's)
  assert.throws(() => p.barLine(b1), typeError);
  assert.throws(() => p.surnameHabit(), typeError);
  boxes[0].baseCharPositions = chars;
  assert.equal(p.barLine(b1).before, line);
  assert.equal(typeof p.surnameHabit().alone, 'boolean');
  // a question asked from inside the page's answer is refused, and fails the one that asked
  let inside = false, nested = 0;
  Object.defineProperty(b2, 'y', { get() { if (!inside && !nested++) { inside = true; try { p.linkFor(b2); } finally { inside = false; } } return 5; }, set() {}, configurable: true });
  assert.throws(link, /a call is in progress/);
  assert.ok(nested >= 1);
  Object.defineProperty(b2, 'y', { value: 5, writable: true, configurable: true });
  assert.deepEqual(link(), ['b2', 'first']);
});

// What the engine cannot give room for is said, and a new engine started — an
// answer is never written where there is no room (address 0), and an address
// past 2 GiB, which WebAssembly hands over negative, is read as it is meant.
test('no room in the engine is said, and an address past 2 GiB is read unsigned', { skip }, async t => {
  // the engine by itself: a length nothing can have is answered 0, not by falling over
  const pulls = [];
  const ask = await engine(kind => { pulls.push(kind); return null; });
  const bare = ask.exports;
  assert.equal(bare.rm_alloc(0x7ffffff9), 0);
  assert.equal(bare.rm_alloc(0xffffffff), 0);
  bare.rm_free(0, 0x7ffffff9);
  assert.deepEqual(ask('format_label', { src: '{First}' }), { ok: 'First' });
  // the page: no room for the question, none for the answer, none for what the page says
  const boxes = [{ id: 'b1', type: 'redaction', page: 1, x: 10, y: 5, w: 50, h: 16, refineInfo: { x: 10, w: 50 } }];
  const p = await page({ utbState: { boxes, selectedId: null, editingId: null, getBox: id => boxes.find(b => b.id === id) } });
  p.setNameList('people', [{ first: ['Ada'], last: ['Quinn'] }]);
  const names = () => [...p.makeNames(p.getActiveNameSettings())].join('|'), before = names();
  const starved = (when, what) => {
    const real = p.sees('rmEngine.x'), restarts = p.sees('rmEngine.restarts');
    let n = 0;
    p.sees('rmEngine').x = { ...real, rm_alloc: len => (when(++n) ? 0 : real.rm_alloc(len)), rm_call: (...a) => (what === 'answer' ? 0 : real.rm_call(...a)) };
    return { real, restarts };
  };
  for (const [what, when, said] of [['question', () => true, /no room left for the question/], ['answer', () => false, /no room left to answer/], ['page', n => n === 2, /no room left for what the page answers/]]) {
    const { real, restarts } = starved(when, what);
    assert.throws(() => p.linkFor(boxes[0]), said, what);
    assert.equal(p.sees('rmEngine.restarts'), restarts + 1, `${what}: a new engine`);
    assert.notEqual(p.sees('rmEngine.x'), real);
    assert.equal(p.linkFor(boxes[0]), null);
    assert.equal(names(), before);
  }
  // past 2 GiB (the engine's memory grown by hand; skipped where so much is not to be had)
  const x = p.sees('rmEngine.x');
  let grown = 0;
  try { grown = x.rm_alloc(0x7ffffff0) >>> 0; } catch { /* no such memory here */ }
  if (!grown || x.memory.buffer.byteLength < 2 ** 31) return t.diagnostic('the 2 GiB half skipped: no such memory to be had here');
  const high = x.rm_alloc(4 << 20);
  assert.ok(high < 0, 'the engine now hands out addresses that JavaScript sees as negative');
  x.rm_free(high >>> 0, 4 << 20);
  // (a question and an answer too large for the room left below)
  const big = Array.from({ length: 20000 }, (_, k) => `Ada Quinn${k}`).join('\n');
  assert.equal(p.sees('splitNames')(big).length, 20000);
  assert.equal(names(), before);
  assert.equal(p.linkFor(boxes[0]), null);
  assert.equal(p.sees('rmEngine.x'), x, 'the same engine, asked above 2 GiB');
  p.sees('rmEngineRestart')();      // (its memory is let go)
});

// Where the engine cannot be had — its file is missing, the browser has no
// WebAssembly — the page says so and no name is compared. But nothing throws,
// what needs no matcher goes on: a bar is selected (Add Box selects the bar it
// made), and a list's file is fetched and kept for the plugins that read it.
test('without the engine nothing throws, a bar is still selected and a list\'s file is kept', { skip }, async t => {
  const { WEB } = await import(pathToFileURL(path.join(repo, 'tools', 'build.mjs')).href);
  const box = path.join(WEB, 'plugins', 'text_tool', 'unified-text-box.js');
  if (!fs.existsSync(box)) return t.skip('text_tool is not installed');
  const listeners = {}, said = [];
  const ctx = vm.createContext({
    console: { ...console, error: (...a) => said.push(a.join(' ')), warn: (...a) => said.push(a.join(' ')) },
    setTimeout, clearTimeout, performance, structuredClone, TextEncoder, TextDecoder,
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener(type, fn) { (listeners[type] ||= []).push(fn); }, fonts: { ready: Promise.resolve() } },
    state: { currentPage: 1 }, els: {}, PDFHooks: { on() {}, emit() {} }, assetURL: p => p, GEO: { docPxPerPt: () => 4 / 3 },
    fetch: async url => (/\.wasm$/.test(url) ? { ok: false, status: 404, statusText: 'Not Found' }
      : { ok: true, text: async () => JSON.stringify(/names\.json/.test(url) ? [{ first: ['Ada'], last: ['Quinn'] }, { first: ['Bo'], last: ['Marsh'] }] : []) }),
  });
  ctx.window = ctx;
  for (const file of [box, path.join(plugin, 'api.js')]) vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  const sees = name => vm.runInContext(name, ctx);
  assert.equal(await sees('rmEngineReady'), false);
  assert.match(sees('rmEngine.error'), /404/);
  for (const fn of listeners.DOMContentLoaded || []) fn();
  await new Promise(done => setTimeout(done, 30));
  assert.equal(ctx.state.namesData.length, 2, 'the list\'s file is kept (a refiner reads it)');
  // a bar pressed on the page, and one made with the Add Box tool
  const bar = ctx.utbState.addBox(new ctx.UnifiedTextBox({ type: 'redaction', page: 1, x: 10, y: 10, w: 60, h: 16, sizePt: 12 }));
  await ctx.selectRedaction(bar.id);
  assert.equal(ctx.utbState.selectedId, bar.id);
  ctx.createNewRedaction(1, 100, 10, 60, 16, null, null, null, { bold: true });
  const made = ctx.utbState.boxes.at(-1);
  assert.ok(made !== bar && made.type === 'redaction' && made.bold === true);
  assert.equal(ctx.utbState.selectedId, made.id, 'the bar Add Box made is selected at once');
  // what Recto calls does nothing, and says nothing
  await ctx.calculateAllWidths();
  await ctx.calculateWidthsForRedaction(bar.id);
  ctx.updateAllMatchesView(bar.id); ctx.updateAllMatchesView(); ctx.renderCandidates(); ctx.syncNameSettingsUI();
  await new Promise(done => setTimeout(done, 30));
  assert.deepEqual(said.filter(line => !/engine\.wasm failed to load/.test(line)), [], 'nothing but the one word that the engine is not there');
  assert.equal(said.length, 1);
  assert.ok(!bar.labelText && !Object.keys(bar.widths || {}).length, 'no name is compared');
});

// JSON has one zero, JavaScript two — and a page shows which: (-0).toFixed(2)
// is "-0.00". The negative one crosses as a word, and comes back as -0.0.
test('a zero keeps its sign across the boundary, and in a bar that is kept', { skip }, async () => {
  const p = await page(), num = p.sees('rmNum'), back = p.sees('rmNumOf');
  const median = list => back(p.rm('space_width', { detected: list.map(num), natural: null }).space);
  // (each as JavaScript's own median has it: the middle one, or the mean of the two)
  for (const [list, is] of [[[-0], -0], [[0], 0], [[-0, -0], -0], [[-0, 0, -0], 0], [[0, -0], 0]]) assert.ok(Object.is(median(list), is), `the median of ${list.map(v => (Object.is(v, -0) ? '-0' : v))}`);
  assert.equal(JSON.stringify([num(-0), num(0), num(-1e-320)]), '["-0",0,-1e-320]');
  // a bar whose x goes from 0 to -0 in place is written anew
  const bar = { id: 'z', type: 'redaction', page: 1, x: 0, y: 10, w: 60, h: 16, sizePt: 12 };
  const was = p.rmBarJson(bar);
  assert.equal(p.rmBarJson(bar), was);
  bar.x = -0;
  const is = p.rmBarJson(bar);
  assert.notEqual(is, was);
  assert.match(is, /"x":"-0"/);
  bar.x = 0;
  assert.equal(p.rmBarJson(bar), was);
});

// A number where a list should hold a name is written as JavaScript writes it.
test('a number in a list reads as String() writes it', { skip }, async () => {
  const p = await page();
  let s = 5;
  const r = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const bits = new DataView(new ArrayBuffer(8));
  const numbers = [0, -0, 1, -1, 0.5, 1e21, 1e-7, 123456789012, 2 ** 64, 2 ** 50 + 0.25, -(2 ** 50 + 0.25), 2 ** 50 + 0.75, 5e-324, Number.MAX_VALUE, Number.MIN_VALUE, 1e-6, 1.5e-6, 9.999999999999999e22, 1e300, 0.1 + 0.2, 4.35, 2 ** 53 + 2, 100, 1e20, 123456.789];
  for (let k = 0; k < 4000; k++) {
    // any double; a small integer or a short decimal; a number half-way between two short spellings
    if (k % 3 === 0) { bits.setUint32(0, Math.floor(r() * 2 ** 32)); bits.setUint32(4, Math.floor(r() * 2 ** 32)); const v = bits.getFloat64(0); if (Number.isFinite(v)) numbers.push(v); }
    else if (k % 3 === 1) numbers.push(Math.round((r() - 0.5) * 10 ** Math.floor(r() * 22)) / 10 ** Math.floor(r() * 8));
    else numbers.push((2 ** (40 + Math.floor(r() * 13)) + Math.floor(r() * 4096) + 0.5) / 2 ** Math.floor(r() * 8));
  }
  let wrong = 0, first = null;
  for (let at = 0; at < numbers.length; at += 200) {
    const some = numbers.slice(at, at + 200), read = p.rm('name_entry', { raw: { first: ['x'], last: some } }).last;
    some.forEach((v, k) => { if (read[k] !== String(v)) { wrong++; first ??= `${String(v)} read as ${read[k]}`; } });
  }
  assert.equal(wrong, 0, `${wrong} of ${numbers.length} numbers, the first ${first}`);
});

// A bar's place that is no string, and a hidden entry that is none, are what
// they were to the JavaScript's `===`: no place of the table's, no entry of a
// list — and nothing is refused.
test('a bar\'s place or a hidden entry that is no string is none, and the bar is settled all the same', { skip }, async () => {
  const boxes = [{ id: 'b1', type: 'redaction', page: 1, x: 60, y: 100, w: 54, h: 16, sizePt: 12 }];
  const p = await page({ utbState: { boxes, selectedId: null, editingId: null, getBox: id => boxes.find(b => b.id === id) } });
  p.setNameList('people', [{ first: ['Ada'], last: ['Quinn'] }, { first: ['Bo'], last: ['Marsh'] }]);
  const settings = field => ({ formats: [{ id: 'f1', pattern: '{Last}', on: true }], aliases: { first: true, last: true }, field });
  for (const field of [5, true, {}, ['twin']]) {
    boxes[0].nameSettings = settings(field);
    assert.equal(p.settleField(boxes[0]), true, `a place that is ${JSON.stringify(field)} is not where the bar stands`);
    assert.equal(boxes[0].nameSettings.field, null);
    assert.equal(boxes[0].nameSettings.formats.map(f => f.pattern).join(), '{First} {Last}', 'it is given the formats a new bar starts with');
  }
  // … nor is a list that reads as the place the bar does stand in: a greeting
  boxes.push({ id: 't1', type: 'ocr', page: 1, x: 30, y: 100, w: 200, h: 16, text: 'Dear', baseCharPositions: [...'Dear '].map((c, k) => ({ c, x: k * 6, w: 6 })) });
  boxes[0].nameSettings = settings(['greeted']);
  assert.equal(p.settleField(boxes[0]), true);
  assert.equal(boxes[0].nameSettings.field, 'greeted');
  assert.equal(boxes[0].nameSettings.formats.map(f => f.pattern).join(), '{First},{First} {Last},{Title} {Last}');
  assert.equal(p.settleField(boxes[0]), false, 'and then it is settled');
  const names = () => [...p.makeNames(settings(null)).keys()].join();
  p.sees('state').hiddenEntries.add(7).add(['people:0']);
  assert.equal(names(), 'Quinn,Marsh', 'nothing is hidden by what is no string');
  p.sees('state').hiddenEntries.add('people:0');
  assert.equal(names(), 'Marsh');
  // … and a spellings switch that is not there at all means every spelling, of one bar and of a pair's two
  p.sees('state').hiddenEntries.clear();
  p.setNameList('people', [{ first: ['Ann', 'Annie'], last: ['Lee', 'Leigh'] }]);
  const spelt = aliases => [...p.makeNames({ formats: [{ id: 'f1', pattern: '{First} {Last}', on: true }], aliases }).keys()].join();
  assert.equal(spelt({}), 'Ann Lee,Ann Leigh,Annie Lee,Annie Leigh');
  assert.equal(spelt({ first: false }), 'Ann Lee,Ann Leigh');
  assert.equal(spelt({ first: null, last: null }), 'Ann Lee');
});

test('letters, digits, white space and letter case are this JavaScript\'s, for every character', { skip }, async t => {
  const p = await page(), [classes, casing] = p.sees('rmEngine.defs.unicode');
  // (a letter added to Unicode since is a letter to one of the two only: nothing to hold them to — skipped, not passed)
  if (classes !== process.versions.unicode || casing !== process.versions.unicode)
    return t.skip(`the engine's letters are Unicode ${classes} (its case ${casing}), this Node's ${process.versions.unicode}`);
  const tests = [/\p{L}/u, /\p{Lu}/u, /\p{Ll}/u, /\p{N}/u, /\p{Nd}/u, /\s/u];
  let wrong = 0, first = '';
  for (let from = 0; from < 0x110000; from += 0x2000) {
    const chars = [];
    for (let cp = from; cp < from + 0x2000; cp++) if (cp < 0xd800 || cp > 0xdfff) chars.push(String.fromCodePoint(cp));
    const said = p.rm('letters', { s: chars.join('') });
    assert.equal(said.length, chars.length, 'one answer a character');
    said.forEach(([bits, upper, lower], k) => {
      const c = chars[k], want = tests.reduce((m, re, i) => m | (re.test(c) ? 1 << i : 0), 0);
      if (bits !== want || upper !== c.toUpperCase() || lower !== c.toLowerCase()) { wrong++; first ||= `U+${c.codePointAt(0).toString(16).toUpperCase()}`; }
    });
  }
  assert.equal(wrong, 0, `${wrong} characters differ, the first ${first}`);
  // … and where a letter's case turns on its neighbours (a sigma at a word's
  // end), or makes more letters of one (ß): whole words, both ways
  for (const s of ['ΟΔΟΣ', 'ΟΔΟΣ ΟΔΟΣ.', 'Σ', 'ΑΣ’Σ', 'ὈΔΥΣΣΕΎΣ', 'İstanbul', 'STRAẞE', 'straße', 'ǅ', 'ﬁn', 'ŉ']) {
    const lower = s.toLowerCase();
    assert.ok(p.matchesLetterFilter(s, { startsWith: lower }) && p.matchesLetterFilter(s, { endsWith: lower }), `${s} in lowercase`);
    assert.equal(p.rm('apply_case', { s, case: 'all' }), s.toUpperCase(), `${s} in capitals`);
  }
});

test('the engine\'s Letter case is text_tool\'s, for every name of the lists', { skip }, async t => {
  const { WEB } = await import(pathToFileURL(path.join(repo, 'tools', 'build.mjs')).href);
  const box = path.join(WEB, 'plugins', 'text_tool', 'unified-text-box.js');
  if (!fs.existsSync(box)) return t.skip('text_tool is not installed');
  const p = await page({ before: [box], GEO: { docPxPerPt: () => 4 / 3 } });
  const all = v => [v ?? []].flat();
  const names = [...new Set(['names.json', 'contacts-businesses.json'].flatMap(f => JSON.parse(fs.readFileSync(path.join(plugin, f), 'utf8')))
    .flatMap(e => (typeof e === 'string' ? [e] : [...all(e.last), ...all(e.first).flatMap(f => all(e.last).map(l => `${f} ${l}`)), ...all(e.email), ...all(e.prefix), e.nickname].filter(Boolean)))),
    '', ' ', '  Jane   van  Doe ', 'Jane\tDoe', 'jane\u00a0doe', 'Ørsted, Élodie', 'straße weiß', 'x'];
  assert.ok(names.length > 3000, `${names.length} names`);
  let wrong = 0;
  for (const uppercase of [false, true, 'all', 'first', 'last', 1, 'other'])
    for (const name of names)
      wrong += p.rm('apply_case', { s: name, case: p.sees('rmCaseOf')({ uppercase }) }) !== p.utbApplyCase(name, uppercase);
  // (a count and no name: this output is read in chats)
  assert.equal(wrong, 0);
});
