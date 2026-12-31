// Test font lookup with the library and fallback to glyphs.bin if loading fails.
// Exercise the same function in the worker and on the page. Check how ocr-tool.js
// reports each result. Skip if the plugin is absent.
//
//   node --test tests/plugins/ocr_tool/reading.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { gunzipSync, gzipSync } from 'node:zlib';
import { build, WEB } from '../../../tools/build.mjs';

const DIR = path.join(WEB, 'plugins', 'ocr_tool');
const skip = !fs.existsSync(path.join(DIR, 'ocr-worker.js')) && 'plugin not installed';
const source = f => fs.readFileSync(path.join(DIR, f), 'utf8');
const LIBRARY = 'https://site/plugins/ocr_tool/glyphs/library.glz?v=0123abcd', SETS = ['https://site/plugins/ocr_tool/glyphs/glyphs.bin?v=89abcdef'];
const GZ = gzipSync(Buffer.from('a library'));
const line = { text: 'ab', font: 'times16', baseline: 20, top: 8, bot: 24, clean: true, glyphs: [], fails: [], boxes: [], entries: [], set: { sizePx: 16 } };
const READ = { lines: [line], objects: [] };

// ocr-worker.js with an engine that only notes what it is asked. `worker`: false = as the page loads it
function reader({ worker = true, file = GZ, over = {} } = {}) {
  const seen = { fetched: [], opened: [], loadSets: [], lookup: [], ladder: [], unpacked: 0, warned: [] }, posted = [];
  const library = { all: () => { seen.unpacked++; return ['every set of the library']; } };
  const self = { postMessage: m => posted.push(m) };
  const ctx = {
    console: { warn: (...a) => seen.warned.push(a.join(' ')) }, DecompressionStream, Response, setTimeout,
    fetch: async (url, o) => { seen.fetched.push([url, o.cache]); return new Response(file); },
    OCRLibrary: { open: async bytes => { seen.opened.push(Buffer.from(bytes).toString()); return library; } },
    OCRBoxRules: { filter: (page, lines, objects) => ({ kept: objects, dropped: [] }) }, OCRCuts: { readCuts: (page, lines) => ({ lines }) },
    OCRReadLookup: { readPageAuto: async (page, lib, opts) => { seen.lookup.push({ page, lib, opts }); return { res: READ, pass: { tol: 0, quant: true, union: true, lookup: true }, report: {} }; } },
    BlindOCR: {
      loadSets: async urls => { seen.loadSets.push(urls); return ['every set of glyphs.bin']; },
      readPageAuto: async (page, sets, opts) => { seen.ladder.push({ page, sets, opts }); return { res: READ, pass: { tol: 2, quant: false, union: true } }; },
    },
    ...(worker ? { self, importScripts() {} } : {}), ...over,
  };
  vm.createContext(ctx);
  vm.runInContext(source('ocr-result.js'), ctx);
  vm.runInContext(source('ocr-worker.js'), ctx);
  let id = 0;
  const read = async (more = {}) => {
    const at = posted.length;
    await self.onmessage({ data: { type: 'read', id: ++id, w: 2, h: 1, gray: new Float32Array(2), libraryUrl: LIBRARY, setUrls: SETS, carry: 'none', passHint: null, ...more } });
    return posted.slice(at);
  };
  return { ctx, self, seen, posted, library, read };
}

test('the worker opens the library once and reads by lookup; no set is unpacked for it', { skip }, async () => {
  const { seen, read, library } = reader();
  const [m] = await read();
  assert.deepEqual([m.type, m.id, m.reader, m.res.lines[0].text], ['result', 1, 'lookup', 'ab']);
  assert.equal(m.pass.quant, true);
  assert.equal((await read()).at(-1).reader, 'lookup');
  assert.deepEqual(seen.fetched, [[LIBRARY, 'default']], 'one request, which the browser may answer from its cache');
  assert.deepEqual(seen.opened, ['a library'], 'unpacked, and opened once');
  assert.equal(seen.lookup[1].lib, library);
  assert.deepEqual([seen.loadSets.length, seen.ladder.length, seen.unpacked, seen.warned.length], [0, 0, 0, 0]);
});

test('without a library that opens, the worker says so once and reads as before the lookup', { skip }, async () => {
  const notFound = async () => new Response('', { status: 404 });
  for (const [what, options, more] of [
    ['the site has none', {}, { libraryUrl: null }],
    ['a page from before the lookup asks', {}, { libraryUrl: undefined }],
    ['it is not found', { over: { fetch: notFound } }],
    ['the network is down', { over: { fetch: async () => { throw new TypeError('Failed to fetch'); } } }],
    ['the browser cannot unpack', { over: { DecompressionStream: undefined } }],
    ['it is cut short', { file: GZ.subarray(0, 15) }],
    ['it is no gzip', { file: Buffer.from('<html>'), over: { OCRLibrary: { open: async () => { throw new Error('no glyph library'); } } } }],
    ['it is refused', { over: { OCRLibrary: { open: async () => { throw new Error('the glyph library is damaged'); } } } }],
    ['library.js is not there', { over: { OCRLibrary: undefined } }],
  ]) {
    const { seen, read } = reader(options), hint = { tol: 1 };
    const [m] = await read({ ...more, passHint: hint });
    assert.deepEqual([m.type, m.reader], ['result', 'ladder'], `${what}: ${JSON.stringify(m)}`);
    assert.equal(m.noLibrary, true, `${what}: the reply says why`);
    await read({ ...more, carry: 'keep' });
    assert.equal(seen.warned.length, 1, what);
    assert.equal(seen.lookup.length, 0, what);
    assert.deepEqual(seen.loadSets[0], SETS, what);
    assert.deepEqual(seen.ladder[0].sets, ['every set of glyphs.bin'], what);
    assert.equal(seen.ladder[0].opts.passHint, hint, what);
    assert.deepEqual(seen.fetched.map(f => f[1]), seen.fetched.length ? ['default', 'reload'] : [], `${what}: asked for once, and once past what the browser keeps`);
  }
});

test('one fault of the line costs one document its lookup, not the next, and what the browser kept of it is passed over', { skip }, async () => {
  let answer = () => new Response('', { status: 503 });
  const asked = [], { read, seen } = reader({ over: { fetch: async (url, o) => { asked.push(o.cache); return answer(o); } } });
  assert.equal((await read({ carry: 'new' })).at(-1).reader, 'ladder');
  answer = () => new Response(GZ);
  assert.equal((await read({ carry: 'keep' })).at(-1).reader, 'ladder', 'not asked again for each page of the document');
  assert.equal((await read({ carry: 'new' })).at(-1).reader, 'lookup');
  assert.deepEqual([asked, seen.warned.length], [['default', 'reload', 'default'], 1]);
  // a proxy's page kept under the hashed address
  const kept = reader({ over: { fetch: async (url, o) => new Response(o.cache === 'reload' ? GZ : '<html>login</html>'), OCRLibrary: { open: async b => { if (Buffer.from(b).toString() !== 'a library') throw new Error('damaged'); return { all: () => [] }; } } } });
  assert.deepEqual([(await kept.read()).at(-1).reader, kept.seen.warned.length], ['lookup', 0]);
  // a server that says Content-Encoding: gzip has the browser unpack it
  assert.equal((await reader({ file: Buffer.from('a library') }).read()).at(-1).reader, 'lookup');
});

test('neither the library nor glyphs.bin: an error, and the next read tries glyphs.bin again', { skip }, async () => {
  let sets = [];
  const { read } = reader({ over: { fetch: async () => { throw new Error('offline'); }, BlindOCR: { loadSets: async () => sets, readPageAuto: async () => ({ res: READ, pass: {} }) } } });
  const [m] = await read();
  assert.deepEqual([m.type, m.message], ['error', 'glyph sets failed to load']);
  sets = [{}];
  assert.equal((await read()).at(-1).type, 'result');
});

test('a page the lookup trips over is read by the ladder, with the library\'s sets; the next one by the lookup', { skip }, async () => {
  let fail = true;
  const r = reader({ over: { OCRReadLookup: { readPageAuto: async () => { if (fail) throw new Error('trouble'); return { res: READ, pass: {} }; } } } });
  assert.equal((await r.read()).at(-1).reader, 'ladder');
  assert.deepEqual(r.seen.ladder[0].sets, ['every set of the library']);
  assert.match(r.seen.warned[0], /failed on a page.*trouble/);
  assert.equal(r.seen.loadSets.length, 0, 'glyphs.bin is not loaded beside it');
  fail = false;
  assert.equal((await r.read()).at(-1).reader, 'lookup');
});

test('progress has one shape by either reader', { skip }, async () => {
  const pass = { tol: 0, quant: true, union: true, lookup: true };
  const both = { readPageAuto: async (page, from, opts) => { opts.progress(pass, 3, 7); return { res: READ, pass }; } };
  for (const libraryUrl of [LIBRARY, null]) {
    const { read } = reader({ over: { OCRReadLookup: both, BlindOCR: { loadSets: async () => [{}], ...both } } });
    const [m] = JSON.parse(JSON.stringify(await read({ libraryUrl })));
    assert.deepEqual([m.type, m.id, m.done, m.total, m.pass.tol, m.pass.quant, m.pass.union], ['progress', 1, 3, 7, 0, true, true]);
  }
});

test('a Stop ends the read, by either reader, and is no reason to read the page another way', { skip }, async () => {
  for (const libraryUrl of [LIBRARY, null]) {
    let r, calls = 0, stop = true;
    // as the engine does: it says how far it is, and lets messages in
    const slow = { readPageAuto: async (page, from, opts) => { calls++; for (let i = 0; i < 3; i++) { opts.progress({}, i, 3); if (stop && i === 1) r.self.onmessage({ data: { type: 'cancel' } }); await null; } return { res: READ, pass: {} }; } };
    r = reader({ over: { OCRReadLookup: slow, BlindOCR: { loadSets: async () => [{}], ...slow } } });
    const out = await r.read({ libraryUrl });
    assert.deepEqual(out.map(m => m.type), ['progress', 'progress', 'cancelled']);
    assert.equal(calls, 1);
    assert.equal(r.seen.warned.length, libraryUrl ? 0 : 1);
    stop = false;
    assert.equal((await r.read({ libraryUrl })).at(-1).type, 'result', 'the next read starts afresh');
  }
});

test('a Stop while the library loads: the page is not read', { skip }, async () => {
  let r, arrive;
  r = reader({ over: { fetch: () => new Promise(done => { arrive = () => done(new Response(GZ)); }),
    OCRReadLookup: { readPageAuto: async (page, lib, opts) => { opts.progress({}, 0, 3); return { res: READ, pass: {} }; } } } });
  const reading = r.read();
  await r.self.onmessage({ data: { type: 'cancel' } });
  arrive();
  assert.deepEqual((await reading).map(m => m.type), ['cancelled']);
});

test('what a reader keeps between pages is one document\'s', { skip }, async () => {
  for (const [libraryUrl, by] of [[LIBRARY, 'lookup'], [null, 'ladder']]) {
    const { seen, read } = reader(), carry = n => seen[by][n].opts.carry;
    for (const mode of ['none', 'new', 'keep', 'keep', 'new', 'none', 'keep']) await read({ libraryUrl, carry: mode });
    assert.equal(carry(0), null, 'a single page keeps nothing');
    assert.ok(carry(1));
    assert.equal(carry(2), carry(1)); assert.equal(carry(3), carry(1));
    assert.notEqual(carry(4), carry(1), 'the next document starts with nothing');
    assert.equal(carry(5), null);
    assert.ok(carry(6) && carry(6) !== carry(4));
  }
});

test('on the page the file only defines the reader; it reads as the worker does', { skip }, async () => {
  const { ctx, seen, self } = reader({ worker: false });
  assert.equal(self.onmessage, undefined); assert.equal(ctx.onmessage, undefined);
  const from = { libraryUrl: LIBRARY, setUrls: SETS }, carry = { fresh: false };
  const out = await ctx.OCRReading.readPage({ w: 2, h: 1 }, from, { carry });
  assert.equal(out.reader, 'lookup');
  assert.equal(out.res.lines[0].set.maxAsc, undefined); assert.equal('glyphs' in out.res.lines[0], false, 'slim, as from the worker');
  assert.deepEqual([...await ctx.OCRReading.allSets(from)], ['every set of the library']);
  assert.equal(seen.fetched.length, 1, 'the pixel view\'s sets come from the same library');
  const stop = new Error('cancelled');
  ctx.OCRReadLookup.readPageAuto = async (page, lib, opts) => opts.progress({}, 0, 1);
  await assert.rejects(ctx.OCRReading.readPage({}, from, { progress: () => { throw stop; } }), e => e === stop);
  assert.equal(seen.ladder.length, 0);
});

// ── with the engine and the glyphs of this site ───────────────
const FILE = path.join(DIR, 'glyphs', 'library.glz'), BIN = path.join(DIR, 'glyphs', 'glyphs.bin');
const noFile = skip || (!fs.existsSync(FILE) && 'glyphs/library.glz is not synced in');
const engine = f => createRequire(import.meta.url)(path.join(DIR, 'engine', f));

test('library.glz is this site\'s glyphs.bin, byte for byte, and a damaged one is refused', { skip: noFile }, async () => {
  const Library = engine('library.js'), raw = new Uint8Array(gunzipSync(fs.readFileSync(FILE)));
  const library = await Library.open(raw);
  assert.ok(Buffer.from(library.bundle.buf.buffer, library.bundle.buf.byteOffset, library.bundle.buf.length).equals(fs.readFileSync(BIN)));
  assert.deepEqual(library.index.sets, [...library.bundle.dir.keys()]);
  for (const at of [raw.length >> 1, raw.length - 5000]) { const bad = raw.slice(); bad[at] ^= 1; await assert.rejects(Library.open(bad), /damaged/); }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(DIR, 'glyphs', 'index.json'), 'utf8')), ['glyphs.bin'], 'the ladder takes any other entry for the name of a set');
});

test('one page, both ways: the lookup and, with a broken library, the ladder read the same words', { skip: noFile }, async () => {
  const Blind = engine('blindocr.js'), name = 'times16', w = 240, h = 90;
  const glyphs = Blind.materializeSet(Blind.parseBundleDir(fs.readFileSync(BIN)), name).byPhy.get(0), gray = new Float32Array(w * h).fill(255);
  const rows = ['The quick brown fox', 'and plain words'];
  rows.forEach((text, r) => { let x = 12; const y = 30 + 30 * r;
    for (const ch of text) {
      if (ch === ' ') { x += 4; continue; }
      const g = glyphs.find(q => q.ch === ch && q.phx === 0);
      for (let i = 0; i < g.inkB.length; i++) gray[(y + g.dy + g.inkR[i]) * w + x + g.dx + g.inkC[i]] = g.inkB[i];
      x += Math.ceil(g.adv) + 1;
    } });
  const real = { OCRLibrary: engine('library.js'), OCRReadLookup: engine('readlookup.js'), OCRCuts: engine('cuts.js') };
  const files = { [LIBRARY]: fs.readFileSync(FILE), [SETS[0]]: fs.readFileSync(BIN) }, broken = files[LIBRARY].subarray(0, 1e6);
  for (const [by, serve] of [['lookup', files], ['ladder', { ...files, [LIBRARY]: broken }]]) {
    // (blindocr.js fetches for itself, from this realm)
    const was = globalThis.fetch, fetch = async url => new Response(serve[url]);
    globalThis.fetch = fetch;
    try {
      const { read, seen } = reader({ over: { ...real, BlindOCR: Blind, fetch } });
      const m = (await read({ w, h, gray })).at(-1);
      assert.deepEqual([m.type, m.reader], ['result', by], m.message);
      assert.equal(seen.warned.length, by === 'ladder' ? 1 : 0);
      const lines = m.res.lines;
      assert.deepEqual([...lines].map(L => L.text.replace(/\s+/g, '')), rows.map(t => t.replace(/ /g, '')), by);
      assert.ok(lines.every(L => L.clean), by);
      if (by === 'lookup') assert.ok(lines.every(L => L.tol === 0 && L.quant === false), 'every line says how it was read');
    } finally { globalThis.fetch = was; }
  }
});

// ── the second look at the bars ───────────────────────────────
test('the bars the app keeps get a second look, and what it names goes beside the line', { skip }, async () => {
  const bar = { type: 'box', x0: 10, x1: 60, y0: 8, y1: 24 }, plate = { type: 'box', x0: 0, x1: 90, y0: 200, y1: 260 }, rule = { type: 'rule', x0: 0, x1: 90, y0: 30, y1: 32 }, asked = [];
  const first = { lines: [line, { ...line, text: 'cd' }], objects: [bar, plate, rule] }, over = {
    OCRReadLookup: { readPageAuto: async () => ({ res: first, pass: { tol: 0 } }) },
    OCRBoxRules: { filter: (page, lines, objects) => ({ kept: objects.filter(o => o !== plate), dropped: [plate] }) },
    OCRCuts: { readCuts: (page, lines, objects, opts) => { asked.push(opts); return { lines: [{ ...lines[0], cut: [{ ch: 'g', pen: 30, adv: 8, unproven: true, also: 'q', visible: 9 }] }, lines[1]] }; } },
  };
  const { ctx, read } = reader({ over });
  ctx.BlindOCR.shape = (lines, objects) => ({ lines: lines.map(L => { L.text = `${L.text} anew`; return L; }), objects });
  const [m] = await read();
  assert.deepEqual([...asked[0].only], [bar], 'no rule, and no dark region that is no redaction');
  assert.equal(asked[0].apart, true);
  assert.deepEqual([...m.res.lines].map(L => L.text), ['ab anew', 'cd anew'], 'text and spaces are made from the lines as they are now');
  assert.deepEqual(JSON.parse(JSON.stringify(m.res.lines[0].cut)), [{ ch: 'g', pen: 30, adv: 8, unproven: true, also: 'q' }]);
  assert.equal('cut' in m.res.lines[1], false);
  assert.equal(first.lines[1].text, 'cd', 'the first read is left as it was');
});

test('a line the second look does not change is handed on as the first read had it, its word space included', { skip }, async () => {
  const bar = { type: 'box', x0: 10, x1: 60, y0: 8, y1: 24 }, lines = [{ ...line, spaceAdv: 4.004 }, { ...line, text: 'cd', spaceAdv: 4.004 }];
  const run = async spaceAdv => {
    const { ctx, read } = reader({ over: { OCRReadLookup: { readPageAuto: async () => ({ res: { lines, objects: [bar], spaceAdv }, pass: { tol: 0 } }) }, OCRCuts: { readCuts: (page, L) => ({ lines: [{ ...L[0], text: 'a,' }, L[1]] }) } } });
    ctx.BlindOCR.shape = (L, objects) => ({ lines: L.map(q => Object.assign(q, { text: `${q.text} anew`, spaceAdv: 4.1 })), objects, spaceAdv: 4.1, spaceAdvBySet: {} });      // one more sign moved the page's mean
    return (await read())[0].res;
  };
  const known = await run(4.004);
  assert.deepEqual([...known.lines].map(L => L.text), ['a, anew', 'cd']);
  assert.deepEqual([known.spaceAdv, known.lines[1].spaceAdv ?? 4.004], [4.004, 4.004]);
  // a page on which the first read could measure no space at all: now it can, and every line gains by it
  const none = await run(null);
  assert.deepEqual([...none.lines].map(L => L.text), ['a, anew', 'cd anew']);
  assert.equal(none.spaceAdv, 4.1);
});

test('a second look that changes nothing, fails or has no bar to look at leaves the first read; the ladder gets none', { skip }, async () => {
  const boxed = { lines: [line], objects: [{ type: 'box', x0: 0, x1: 9, y0: 0, y1: 9 }] }, by = res => ({ readPageAuto: async () => ({ res, pass: { tol: 0 } }) });
  for (const [what, res, readCuts, warned] of [
    ['nothing new', boxed, (page, lines) => ({ lines }), 0],
    ['it fails', boxed, () => { throw new Error('a bar of no shape'); }, 1],
    ['no bar', READ, () => assert.fail('asked without a bar'), 0],
  ]) {
    const { ctx, seen, read } = reader({ over: { OCRReadLookup: by(res), OCRCuts: { readCuts } } });
    ctx.BlindOCR.shape = () => assert.fail(what);
    const [m] = await read();
    assert.deepEqual([m.type, m.reader, m.res.lines[0].text], ['result', 'lookup', 'ab'], what);
    assert.equal(seen.warned.length, warned, what);
  }
  const { ctx, seen, read } = reader({ file: GZ.subarray(0, 15), over: { OCRCuts: { readCuts: () => assert.fail('after the ladder') } } });
  ctx.BlindOCR.readPageAuto = async () => ({ res: boxed, pass: { tol: 2 } });
  assert.equal((await read()).at(-1).reader, 'ladder');
  assert.equal(seen.warned.length, 1, 'about the library alone');
});

// with the site's own glyphs, a page drawn here and a bar over the lower half of three words
test('letters a bar cuts are named beside the line; the line says no more than what stands open', { skip: noFile }, async () => {
  const Blind = engine('blindocr.js'), Engine = engine('ocr-engine.js'), w = 420, rows = ['The quick brown fox', 'jumps over a very lazy dog', 'and the five boxing wizards'], h = 40 + 30 * rows.length;
  const glyphs = Blind.materializeSet(Blind.parseBundleDir(fs.readFileSync(BIN)), 'times16').byPhy.get(0), gray = new Float32Array(w * h).fill(255), truth = [];
  rows.forEach((text, r) => { let x = 12; const y = 30 + 30 * r;
    for (const ch of text) {
      if (ch === ' ') { x += 4; continue; }
      const g = glyphs.find(q => q.ch === ch && q.phx === 0);
      for (let i = 0; i < g.inkB.length; i++) gray[(y + g.dy + g.inkR[i]) * w + x + g.dx + g.inkC[i]] = g.inkB[i];
      truth.push({ ch, pen: x, y });
      x += Math.ceil(g.adv) + 1;
    } });
  const own = truth.filter(t => t.y === 60), from = own[9].pen - 1, to = own[17].pen - 2, under = own.filter(t => t.pen >= from && t.pen < to);
  for (let y = 53; y < 65; y++) gray.fill(0, y * w + from, y * w + to);
  const rules = vm.createContext({ OCREngine: Engine });
  vm.runInContext(source('box-rules.js'), rules);
  const files = { [LIBRARY]: fs.readFileSync(FILE), [SETS[0]]: fs.readFileSync(BIN) };
  const { read, seen } = reader({ over: { OCRLibrary: engine('library.js'), OCRReadLookup: engine('readlookup.js'), OCRCuts: engine('cuts.js'), OCRBoxRules: rules.OCRBoxRules, BlindOCR: Blind, fetch: async url => new Response(files[url]) } });
  const m = (await read({ w, h, gray })).at(-1);
  assert.deepEqual([m.type, m.reader, seen.warned.length], ['result', 'lookup', 0], m.message);
  const L = [...m.res.lines].find(l => l.baseline === 60), cut = [...L.cut], entries = [...L.entries].filter(e => e.ch !== '□');
  assert.ok(cut.length >= 4, `${cut.length} letters named`);
  for (const g of cut) assert.ok(under.some(t => t.ch === g.ch && Math.abs(t.pen - g.pen) <= 1), `${g.ch} at ${g.pen} was not there`);
  const outside = entries.filter(e => !under.some(t => Math.abs(t.pen - e.pen) <= 1));
  assert.equal(outside.map(e => e.ch).join(''), own.filter(t => !under.includes(t)).map(t => t.ch).join(''), 'the open letters, all of them');
  assert.ok(entries.every(e => !cut.some(g => Math.abs(g.pen - e.pen) < 1)), 'no letter is in both');
  assert.deepEqual([...m.res.lines].filter(l => l.baseline !== 60).map(l => l.clean), [true, true]);
});

// ── the adapter ───────────────────────────────────────────────
// ocr-tool.js on a page of nothing but what it touches
function adapter(more = {}) {
  const status = { textContent: '' }, posted = [];
  const ctx = {
    console: { warn() {}, info() {} }, setTimeout, URL, assetURL: p => p, posted,
    PDFHooks: { on() {}, emit() {} }, Doc: { pageSize: async () => ({ width: 816, height: 1056 }) },
    state: { docHash: 'doc', numPages: 2, currentPage: 1, pageWidth: 816, pageHeight: 1056 },
    utbState: { boxes: [], addBox(b) { this.boxes.push(b); return b; } }, UnifiedTextBox: class { constructor(d) { Object.assign(this, d); } },
    document: { baseURI: 'https://site/', body: { classList: { toggle() {} } }, querySelectorAll: () => [], getElementById: id => (id === 'ocr-status' ? status : null) },
    BlindOCR: { boxBetween: () => null }, ...more,
  };
  ctx.window = ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of ['engine/set-fonts.js', 'ocr-result.js', 'box-rules.js', 'line-boxes.js', 'ocr-worker.js', 'ocr-tool.js']) vm.runInContext(source(f), ctx, { filename: f });
  return { ctx, status, run: code => vm.runInContext(code, ctx) };
}
const page = (n, tol, quant = false) => ({ page: n, w: 816, h: 1056, pass: { tol, quant, union: false },
  res: { lines: [{ ...line, tol, set: { maxAsc: 13, maxDesc: 4, sizePx: 16 }, entries: [{ i: 0, pen: 10, adv: 7, ch: 'a' }, { i: 1, pen: 17, adv: 8, ch: 'b' }] }], objects: [] } });

test('a tolerant page before an exact one is not called byte-clean: a replayed and a live read', { skip }, async () => {
  const { ctx, status, run } = adapter(), pages = [page(1, 2, true), page(2, 0)];
  await ctx.ocrApplyCached({ pages });
  assert.equal(status.textContent, '2 lines, 1 byte-clean, 1 within ±2 · times16 · palette producer · precomputed');
  ctx.ocrReadOnePage = async n => ({ img: { naturalWidth: 816, naturalHeight: 1056 }, size: null, res: pages[n - 1].res, pass: pages[n - 1].pass, dropped: 0 });
  ctx.ocrStoreCache = (hash, payload) => { ctx.stored = payload; };
  await run('ocrRun(true)');
  assert.equal(status.textContent, '2 lines, 1 byte-clean, 1 within ±2 · times16 · palette producer');
  assert.equal(ctx.stored.version, 7);
  assert.deepEqual([...ctx.stored.pages].map(p => p.res.lines[0].tol), [2, 0]);
});

test('a read made without the library is shown and not stored: the lookup may read the document at the next visit', { skip }, async () => {
  const { ctx, status, run } = adapter({ DecompressionStream: class {}, RECTO_ASSETS: { 'plugins/ocr_tool/glyphs/library.glz': '0123abcd' } });
  const pages = [page(1, 0), page(2, 0)], out = (n, more) => ({ img: { naturalWidth: 816, naturalHeight: 1056 }, size: null, res: pages[n - 1].res, pass: pages[n - 1].pass, dropped: 0, ...more });
  ctx.ocrStoreCache = () => { ctx.stored++; };
  const stores = async noLibrary => { ctx.stored = 0; ctx.ocrReadOnePage = async n => out(n, n === 2 ? { noLibrary } : {}); await run('ocrRun(true)'); assert.match(status.textContent, /^2 lines, 2 byte-clean/); return ctx.stored; };
  assert.equal(await stores(true), 0);
  assert.equal(await stores(false), 1, 'a page the lookup only tripped over');
  ctx.DecompressionStream = undefined;
  assert.equal(await stores(true), 1, 'a browser that cannot unpack it would read the same again');
});

test('letters named at a bar are in no box; the page keeps them to look at', { skip }, () => {
  const { ctx } = adapter(), p = page(1, 0).res;
  p.lines[0] = { ...p.lines[0], cut: [{ ch: 'g', pen: 40, adv: 8, unproven: true }] };
  ctx.ocrAddBoxes(1, { naturalWidth: 816, naturalHeight: 1056 }, p, { tol: 0 });
  assert.deepEqual(ctx.utbState.boxes.map(b => b.text), ['ab']);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.OCRTool.cutLetters(1))), [{ y: 20, ch: 'g', pen: 40, adv: 8, unproven: true }]);
  assert.equal(ctx.OCRTool.cutLetters(2).length, 0);
});

test('the reader\'s own file did not load: the status says so', { skip }, async () => {
  const { status, run } = adapter();
  run('delete globalThis.OCRReading');
  await run('ocrRun(true)');
  assert.match(status.textContent, /did not load/);
});

test('the hint is the ladder\'s own, and the document counts who read its pages', { skip }, async () => {
  const { ctx, run } = adapter({ PageEngine: class { pageRGBA() { return null; } _pageFor() { return {}; } } });
  ctx.BlindOCR.whitenColored = p => p;
  ctx.ocrLoadPageImage = async () => ({}); ctx.ocrPageKind = () => ({ document: true }); ctx.ocrSetUrls = async () => SETS;
  ctx.ocrWorker = async () => ({ postMessage: m => { ctx.posted.push(m); const [reader, tol] = ctx.next; run('ocrToolState').workerJob.resolve({ res: { lines: [], objects: [] }, pass: { tol }, reader }); } });
  ctx.RECTO_ASSETS = { 'plugins/ocr_tool/glyphs/library.glz': '0123abcd' };
  for (const next of [['lookup', 0], ['ladder', 2], ['lookup', 0], ['ladder', 1]]) { ctx.next = next; await run('ocrReadOnePage(1, "", null)'); }
  assert.deepEqual(ctx.posted.map(m => m.passHint?.tol), [undefined, undefined, 2, 2]);
  assert.deepEqual({ ...run('ocrToolState').readBy }, { lookup: 2, ladder: 2 });
  assert.equal(ctx.posted[0].libraryUrl, 'https://site/plugins/ocr_tool/glyphs/library.glz');
  assert.deepEqual(ctx.posted[0].setUrls, SETS);
  // a site without the file sends none, and the worker reads with the ladder
  ctx.RECTO_ASSETS = {}; await run('ocrReadOnePage(1, "", null)');
  assert.equal(ctx.posted.at(-1).libraryUrl, null);
});

test('without a Worker the page reads by the same function, and a Stop ends it', { skip }, async () => {
  const { ctx, run } = adapter({ PageEngine: class { pageRGBA() { return null; } _pageFor() { return {}; } } });
  ctx.BlindOCR.whitenColored = p => p; ctx.BlindOCR.passLabel = () => '';
  ctx.ocrLoadPageImage = async () => ({}); ctx.ocrPageKind = () => ({ document: true }); ctx.ocrSetUrls = async () => SETS;
  const asked = [];
  ctx.OCRReading.readPage = async (p, from, opts) => { asked.push({ from, opts }); opts.progress({}, 0, 1); return { res: { lines: [], objects: [] }, pass: { tol: 0 }, reader: 'lookup' }; };
  const carry = { fresh: true };
  ctx.carry = carry;
  assert.ok(await run('ocrReadOnePage(1, "", carry)'));
  assert.equal(run('ocrToolState').readVia, 'inline');
  assert.deepEqual([asked[0].from.libraryUrl, asked[0].from.setUrls, asked[0].opts.carry], [null, SETS, carry]);
  ctx.OCRReading.readPage = async (p, from, opts) => { run('ocrToolState').cancel = true; opts.progress({}, 0, 1); assert.fail('read on'); };
  assert.equal(await run('ocrReadOnePage(1, "", null)'), null);
});

test('the worker gets its scripts from the page, in the page\'s order', { skip }, () => {
  const tags = [...build({ write: false }).html.matchAll(/<script[^>]* src="([^"]+)"/g)].map(m => ({ src: `https://site/${m[1]}` }));
  const { ctx, run } = adapter();
  ctx.document.querySelectorAll = () => tags;
  const got = [...ctx.ocrWorkerScripts()];
  assert.equal(got.length, 10);
  assert.deepEqual(got.map(u => u?.match(/ocr_tool\/([^?]+)/)[1]), [...run('OCR_WORKER_FILES')]);
  assert.deepEqual(got, tags.map(t => t.src).filter(src => got.includes(src)), 'the order they are loaded in on the page');
});
