// The pixel view's verdicts (web/plugins/ocr_tool/pixel-view.js): a certified
// line in a gray pen is the page through the pixels its read names, a line read
// at a tolerance is never counted as exact, and typed text is judged by the
// line on its row. A page is made here with the plugin's own Times 16 px
// letters; the read of it goes the app's way (ocr-result.js, line-boxes.js).
// Skipped when the plugin is not installed.
//
//   node --test tests/plugins/ocr_tool/pixel-view.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const PLUGIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'web', 'plugins', 'ocr_tool');
const skip = !fs.existsSync(path.join(PLUGIN, 'pixel-view.js')) && 'plugin not installed';
const require = createRequire(import.meta.url);
const eng = name => require(path.join(PLUGIN, 'engine', name));
const W = 300, H = 160;
let R, B, SET;
if (!skip) {
  R = eng('render.js'); B = eng('blindocr.js');
  const bin = fs.readFileSync(path.join(PLUGIN, 'glyphs', 'glyphs.bin'));
  SET = B.materializeSet(B.parseBundleDir(new Uint8Array(bin.buffer, bin.byteOffset, bin.byteLength)), 'times16');
}

// the app's page: the image `gray`, the read's files and the pixel view
function app(gray) {
  const says = [], img = { complete: true, naturalWidth: W, naturalHeight: H };
  const canvas = { getContext: () => ({ createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData() {} }), toDataURL: () => 'data:' };
  const rgba = new Uint8ClampedArray(W * H * 4).fill(255);
  gray.forEach((v, i) => { rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = v; });
  const ctx = { console, setTimeout, clearTimeout, OCRRender: R, BlindOCR: B, OCR_SET_FONTS: eng('set-fonts.js'), GEO: { docPxPerPt: () => 4 / 3 },
    PageEngine: class { _pageFor() { return { w: W, h: H, gray: Float32Array.from(gray) }; } pageRGBA() { return rgba; } },
    ocrToolState: { sets: [SET] }, state: { docHash: 'd', currentPage: 1, pageWidth: W, pageHeight: H },
    document: { getElementById: id => (id === 'page1' ? img : null), createElement: () => canvas, querySelector: () => null, addEventListener() {}, body: { classList: { contains: () => false } } },
    PDFHooks: { on() {}, emit() {} }, setOcrStatus: s => says.push(s), addEventListener() {}, MutationObserver: class { observe() {} } };
  ctx.utbState = { boxes: [], getBox: id => ctx.utbState.boxes.find(b => b.id === id) };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['ocr-result.js', 'line-boxes.js', 'pixel-view.js']) vm.runInContext(fs.readFileSync(path.join(PLUGIN, f), 'utf8'), ctx, { filename: f });
  ctx.PixelView.state.on = true;
  // a read lands: what ocr-tool.js ocrAddBoxes does with it
  const read = (lines, pass = { tol: 0 }) => {
    const res = JSON.parse(JSON.stringify(ctx.ocrSlimResult({ lines, objects: [] })));
    ctx.ocrMovedPixels(1, res.lines.flatMap(L => L.moved || []));
    ctx.utbState.boxes = ctx.OCRLineBoxes.pageBoxes(1, res, pass, { boxBetween: B.boxBetween }).boxes.map((s, i) => ({ id: `b${i}`, ...s.data, ocr: s.ocr }));
    return draw();
  };
  const draw = () => {
    for (const b of ctx.utbState.boxes) ctx.utbPixelRender(b, b.baseCharPositions?.map(c => b.x + c.x) ?? [b.x], b.ocr?.baseline ?? b.y + b.h * 0.85 - 1.3);
    return ctx.PixelView.verdict(1);
  };
  const report = () => { says.length = 0; ctx.pvReportPage(); return says[0]; };
  const select = id => { says.length = 0; ctx.utbState.selectedId = id; ctx.pvReportSelection(); return says[0]; };
  return { ctx, read, draw, report, select };
}

// `text` at a baseline: the line a reader gives, and its pixels in `pen` on the page
const paper = () => new Uint8Array(W * H).fill(255);
function write(gray, text, baseline, pen = 0, off = 0) {
  let pen0 = 20;
  const entries = [...text].map((ch, i) => { const adv = R.advanceOf(SET, ch), e = { i, ch, pen: R.snapX(pen0), adv }; pen0 += adv; return e; });
  const r = R.renderLine(SET, entries, baseline, {}), moved = [];
  const shown = g => 255 - Math.round((255 - g) * (255 - pen) / 255);
  for (let i = 0; i < r.gray.length; i++) {
    const g = r.gray[i];
    if (g === 255) continue;
    const x = r.x0 + i % r.w, y = r.y0 + Math.floor(i / r.w);
    gray[y * W + x] = Math.min(254, shown(g) + off);
    if (!pen) continue;
    let lo = g, hi = g;                                     // every black-ink byte this pen shows alike
    while (lo > 0 && shown(lo - 1) === shown(g)) lo--;
    while (hi < 255 && shown(hi + 1) === shown(g)) hi++;
    moved.push([x, y, lo, hi]);
  }
  const hex = '#' + pen.toString(16).padStart(2, '0').repeat(3);
  if (pen) for (const e of entries) e.ink = hex;
  return { text, font: 'times16', baseline, top: baseline - 13, bot: baseline + 5, clean: true, residual: 0, fails: [], boxes: [], set: SET, entries, tol: 0, quant: false, union: false,
    ...(pen ? { inks: [`${pen},${pen},${pen}`], moved } : {}) };
}

test('a certified gray line is the page, through the pixels its read names', { skip }, () => {
  const gray = paper(), black = write(gray, 'Black', 40), pale = write(gray, 'Graphic', 80, 135);
  const v = app(gray);
  const got = v.read([black, pale]);
  assert.deepEqual([got.cert, got.certExact, got.tolerant, got.fallbacks], [2, 2, 0, 0]);
  assert.match(v.report(), /OCR lines 2\/2 exact/);
  assert.doesNotMatch(v.report(), /within/);
  assert.match(v.select('b1'), /match the page exactly · in its ink #878787/);
  assert.doesNotMatch(v.select('b0'), /ink #/);
  // a colour someone gives the box later is not the page's ink
  v.ctx.utbState.boxes[1].color = '#ff0000';
  assert.doesNotMatch(v.select('b1'), /ink #/);
  // without them it would show red, and not be counted
  assert.deepEqual(v.read([black, { ...pale, moved: undefined }]).certExact, 1);
  // and one pixel of the page that is another makes it differ
  const [x, y] = pale.moved.find(m => m[2] < 60);
  gray[y * W + x] = 255;
  const changed = app(gray).read([black, { ...pale, moved: pale.moved.filter(m => m[0] !== x || m[1] !== y) }]);
  assert.deepEqual([changed.cert, changed.certExact], [2, 1]);
});

test('a line read at ±2 is counted within ±2, never as exact, and leaves the exact ones alone', { skip }, () => {
  const gray = paper(), exact = write(gray, 'Exact', 40), loose = { ...write(gray, 'Loose', 80, 0, 2), tol: 2 };
  const v = app(gray), got = v.read([exact, loose], { tol: 2 });
  assert.deepEqual([got.cert, got.certExact, got.tolerant, got.tolerantFit, got.tol], [1, 1, 1, 1, 2]);
  assert.match(v.report(), /OCR lines 1\/1 exact · 1\/1 within ±2/);
  assert.match(v.select('b1'), /within ±2/);
  // it is no more exact where its pixels happen to be the page's
  const same = paper(), lucky = { ...write(same, 'Loose', 80), tol: 2 };
  assert.deepEqual((g => [g.cert, g.certExact, g.tolerantFit])(app(same).read([lucky])), [0, 0, 1]);
  // one pixel further off
  const off = paper(), far = { ...write(off, 'Loose', 80, 0, 7), tol: 2 };
  assert.deepEqual((g => [g.tolerant, g.tolerantFit])(app(off).read([far])), [1, 0]);
  // a read that says its tolerance for the page only
  const { tol, quant, union, ...old } = loose;
  assert.deepEqual((g => [g.cert, g.tolerant])(app(gray).read([old], { tol: 2 })), [0, 1]);
});

test('typed text is judged by the line on its row, else by the page\'s strictest; within ±n is not exact', { skip }, () => {
  const gray = paper(), exact = write(gray, 'Exact', 40), loose = { ...write(gray, 'Loose', 80, 0, 2), tol: 2 };
  const v = app(gray);
  v.read([{ ...loose, quant: true }, exact]);
  const terms = y => JSON.parse(JSON.stringify(v.ctx.pvTerms({ page: 1, y, h: 17 })));
  assert.deepEqual(terms(68), { phy: 0, tol: 2, quant: true });
  assert.deepEqual(terms(28), { phy: 0, tol: 0, quant: false });
  assert.deepEqual(terms(120), { phy: 0, tol: 0, quant: false });
  assert.deepEqual(JSON.parse(JSON.stringify(v.ctx.pvTerms({ page: 2, y: 28, h: 17 }))), { phy: 0, tol: 0, quant: false });
  // the same letters typed over the ±2 line: they fit, and are not said to be exact
  v.read([loose, exact]);
  const { ocr, ...typed } = v.ctx.utbState.boxes[0];
  v.ctx.utbState.boxes.push({ ...typed, id: 't', type: 'typed' });
  const got = v.draw();
  assert.deepEqual([got.other, got.otherExact, got.otherFit, got.otherTol], [1, 0, 1, 2]);
  assert.match(v.report(), /other boxes 0\/1 exact, 1 within ±2/);
});

test('the pixels of a page are held as one flat list', { skip }, () => {
  const v = app(paper());
  for (const moved of [[2, 1, 250, 255, 299, 159, 3, 4], [[2, 1, 250, 255], [299, 159, 3, 4]]]) {
    v.ctx.ocrMovedPixels(1, moved);
    const { page } = v.ctx.pvPageInfo(1), at = (x, y) => [page.converted[y * W + x], page.bandLo[y * W + x], page.bandHi[y * W + x]];
    assert.deepEqual([at(2, 1), at(299, 159), at(3, 1)], [[1, 250, 255], [1, 3, 4], [0, 0, 0]]);
  }
});
