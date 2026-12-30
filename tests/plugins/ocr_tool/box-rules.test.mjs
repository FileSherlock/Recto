// Which of the reader's boxes are redactions (web/plugins/ocr_tool/box-rules.js):
// black, and where the text is. The geometry below is the corpus's (line pitch
// 15–18 rows, bands 11–16 rows tall, bars 14–21 rows tall); the cases are what
// the rules were written for. Skipped when the plugin is not installed.
//
//   node --test tests/plugins/ocr_tool/box-rules.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(HERE, '..', '..', '..', 'web', 'plugins', 'ocr_tool', 'box-rules.js');
const skip = !fs.existsSync(FILE) && 'plugin not installed';
if (!skip) await import(pathToFileURL(FILE).href);  // a classic script: defines globalThis.OCRBoxRules
const R = globalThis.OCRBoxRules;

// a white page with black (or gray) rectangles painted on it
function page(w, h, rects) {
  const gray = new Uint8Array(w * h).fill(255);
  for (const r of rects) for (let y = r.y0; y < r.y1; y++) for (let x = r.x0; x < r.x1; x++) gray[y * w + x] = r.v ?? 0;
  return { w, h, gray };
}
const box = (x0, y0, x1, y1) => ({ type: 'box', x0, y0, x1, y1 });
// text rows every `pitch` rows from `first`: a band 11 rows above the baseline to 3 below
const rows = (n, first = 60, pitch = 18) => Array.from({ length: n }, (_, i) => ({ baseline: first + i * pitch, top: first + i * pitch - 11, bot: first + i * pitch + 3 }));

test('blackness: the interior one pixel in from every side', { skip }, () => {
  const p = page(200, 200, [{ x0: 20, y0: 20, x1: 120, y1: 40 }, { x0: 20, y0: 100, x1: 120, y1: 120, v: 128 }]);
  assert.equal(R.blackness(p, box(20, 20, 120, 40)), 1);
  assert.equal(R.blackness(p, box(20, 100, 120, 120)), 0);                    // grey
  assert.equal(R.blackness(p, box(20, 20, 120, 22)), 1);                     // too thin to have an interior: the reader's word
  const holed = page(200, 200, [{ x0: 20, y0: 20, x1: 120, y1: 40 }, { x0: 60, y0: 25, x1: 80, y1: 35, v: 255 }]);
  assert.ok(R.blackness(holed, box(20, 20, 120, 40)) < 0.9);                 // a white hole: not a redaction
  // the reader's boxes are half-open: a 20 × 12 bar whose last column and row are soft
  // (the scan's resampled edge) is black inside, as it is mirrored (soft first column and row)
  const soft = page(200, 200, [{ x0: 100, y0: 50, x1: 120, y1: 62 }, { x0: 119, y0: 50, x1: 120, y1: 62, v: 128 }, { x0: 100, y0: 61, x1: 120, y1: 62, v: 128 }]);
  const mirrored = page(200, 200, [{ x0: 100, y0: 50, x1: 120, y1: 62 }, { x0: 100, y0: 50, x1: 101, y1: 62, v: 128 }, { x0: 100, y0: 50, x1: 120, y1: 51, v: 128 }]);
  assert.equal(R.blackness(soft, box(100, 50, 120, 62)), 1);
  assert.equal(R.blackness(mirrored, box(100, 50, 120, 62)), 1);
});

test('grid: distinct rows and their pitch, or nothing to trust', { skip }, () => {
  assert.equal(R.grid(rows(7)), null);
  assert.deepEqual(R.grid(rows(8)), { rows: 8, pitch: 18 });
  // a line's segments share a baseline and count once; a baseline a pixel off is the same row
  const segs = rows(10).flatMap(L => [L, { ...L, baseline: L.baseline + 1 }, L]);
  assert.deepEqual(R.grid(segs), { rows: 10, pitch: 18 });
  assert.equal(R.grid([]), null);
});

test('anchoring: overlap with a line band, distance to the nearest one', { skip }, () => {
  const lines = rows(10);                                                     // baselines 60, 78, … bands [49, 63], [67, 81], …
  assert.deepEqual(R.anchoring(lines, box(100, 47, 300, 66)), { onLine: 14 / 19, gap: 0 });   // a bar on the first row
  assert.deepEqual(R.anchoring(lines, box(100, 64, 300, 66)), { onLine: 0, gap: 1 });         // in the gap between rows
  assert.deepEqual(R.anchoring([], box(100, 64, 300, 66)), { onLine: 0, gap: Infinity });
});

test('a bar whose only row is what it left of its line is kept: such a row counts like any other', { skip }, () => {
  const lines = rows(10), under = { ...lines[4], baseline: null, text: '', entries: [], fails: [], set: null, fragOnly: true };      // nothing but the bar's edge
  const bar = { x0: 100, y0: under.top - 1, x1: 300, y1: under.bot + 1 }, p = page(600, 300, [bar]);
  const kept = shown => R.filter(p, shown, [box(bar.x0, bar.y0, bar.x1, bar.y1)]).kept.length;
  assert.equal(kept(lines.map((L, i) => (i === 4 ? under : L))), 1);
});

test('verdicts on a text page', { skip }, () => {
  const lines = rows(12);                                                     // pitch 18: rows at 60 … 258
  const rects = [
    { x0: 100, y0: 47, x1: 300, y1: 66 },       // a bar on the first row (its other words read)
    { x0: 100, y0: 137, x1: 400, y1: 156 },     // a bar over the whole sixth row (i = 5, band 139–153; nothing read there)
    { x0: 100, y0: 155, x1: 400, y1: 210 },     // a block over rows 7–9 (i = 6…8)
    { x0: 40, y0: 64, x1: 500, y1: 70 },        // a 6-row black rule between two rows
    { x0: 100, y0: 320, x1: 300, y1: 470 },     // a black plate 60 rows below the last row
    { x0: 10, y0: 40, x1: 20, y1: 260 },        // a page border along the text
    { x0: 300, y0: 137, x1: 330, y1: 156 },     // a one-word bar, narrow but one line tall
    { x0: 100, y0: 300, x1: 300, y1: 320, v: 96 }, // a grey cell
  ];
  const p = page(600, 500, rects);
  const lineRows = lines.filter((_, i) => i < 5 || i > 8);                  // rows 6–9 (i = 5…8) went under the bars
  const v = (r, l = lineRows) => R.verdict(p, l, box(r.x0, r.y0, r.x1, r.y1));
  assert.equal(v(rects[0]).keep, true);
  assert.equal(v(rects[1]).keep, true);                                       // grid: a line 3 rows below, one line tall
  assert.equal(v(rects[2]).keep, true);                                       // grid: a block of lines
  // the rule touches the second row's band by half its height — a bar is never this short
  assert.deepEqual([v(rects[3]).keep, v(rects[3]).why], [false, 'shorter than a line']);
  assert.deepEqual([v(rects[4]).keep, v(rects[4]).why], [false, 'away from the text']);
  assert.deepEqual([v(rects[5]).keep, v(rects[5]).why], [false, 'narrow and taller than a line']);
  assert.equal(v(rects[6]).keep, true);
  assert.deepEqual([v(rects[7]).keep, v(rects[7]).why], [false, 'not black']);
  // without a grid every black box stays — a page the reader could not read, an image —
  // but one shorter than the lines read there: a thick rule under a few lines is no bar
  assert.equal(v(rects[4], rows(3)).keep, true);
  assert.equal(v(rects[3], []).keep, true);
  assert.equal(v(rects[7], []).keep, false);
  assert.deepEqual([v(rects[3], rows(3)).keep, v(rects[3], rows(3)).why], [false, 'shorter than a line']);
  assert.equal(v(rects[0], rows(3)).keep, true);
  assert.equal(v(rects[6], rows(3)).keep, true);
});

test('the corpus bars stay: measured overlaps, gaps and heights', { skip }, () => {
  // (onLine, gap, height / pitch) of every real bar on the corpus pages, 2026-09-22
  const measured = [[0.63, 6, 1.27], [0.67, 1, 1.0], [0.47, 0, 1.27], [0.79, 3, 1.27], [0.84, 0, 1.27], [0.8, 3, 1.0],
    [0.84, 2, 1.06], [0.74, 2, 1.06], [0.71, 21, 0.94], [0.57, 3, 1.17], [0.75, 4, 1.11], [0.52, 4, 1.17],
    [0.59, 6, 0.94], [0.5, 10, 0.89], [0.55, 2, 1.11], [0.55, 3, 1.11], [0.57, 0, 0.78], [0.47, 0, 0.94]];
  const pitch = 18;
  for (const [onLine, gap, hPitch] of measured) {
    const h = Math.round(hPitch * pitch), y0 = 200, y1 = y0 + h;
    // one line band placed to give this overlap, the nearest other band `gap` rows below
    const lines = [...rows(10, 20), { top: y0 - Math.round(h * (1 - onLine)) - 0, bot: y0 + Math.round(h * onLine), baseline: y0 + Math.round(h * onLine) - 3 },
      { top: y1 + gap, bot: y1 + gap + 14, baseline: y1 + gap + 11 }];
    const p = page(600, 500, [{ x0: 100, y0, x1: 300, y1 }]);
    const v = R.verdict(p, lines, box(100, y0, 300, y1));
    assert.equal(v.keep, true, `bar with onLine ${onLine}, gap ${gap}, h/pitch ${hPitch}: ${v.why}`);
  }
});

test('filter: the boxes of a read, the rest untouched, the dropped ones explained', { skip }, () => {
  const p = page(600, 500, [{ x0: 100, y0: 47, x1: 300, y1: 66 }, { x0: 40, y0: 64, x1: 500, y1: 70 }]);
  const objects = [box(100, 47, 300, 66), { type: 'rule', x0: 0, y0: 400, x1: 600, y1: 402 }, box(40, 64, 500, 70)];
  const { kept, dropped } = R.filter(p, rows(12), objects);
  assert.deepEqual(kept, [objects[0], objects[1]]);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].why, 'shorter than a line');
  assert.deepEqual([dropped[0].x0, dropped[0].y0, dropped[0].x1, dropped[0].y1, dropped[0].black], [40, 64, 500, 70, 1]);
});

test('a bar with paper beside it in its box is cut to its black; two stacked bars are not a third', { skip }, () => {
  // EFTA00173953 p8: the box 240–390 round a bar of 240–358, the word after it in the rest
  const p = page(600, 500, [{ x0: 100, y0: 47, x1: 218, y1: 66 }, { x0: 224, y0: 52, x1: 226, y1: 62 }]);
  const got = R.filter(p, rows(12), [box(100, 47, 250, 66)]);
  assert.deepEqual(got.kept.map(o => [o.x0, o.x1, o.y0, o.y1]), [[100, 219, 47, 66]]);
  assert.deepEqual(got.dropped, []);
  // a remainder ends at its black, not at the `;` before the next bar
  const q = page(600, 500, [{ x0: 100, y0: 47, x1: 200, y1: 66 }, { x0: 204, y0: 55, x1: 206, y1: 62 }, { x0: 214, y0: 47, x1: 300, y1: 66 }]);
  assert.deepEqual(R.filter(q, rows(12), [box(100, 47, 300, 66), box(214, 47, 300, 66)]).kept.map(o => [o.x0, o.x1]), [[100, 201], [214, 300]]);
  // lettering on a plate leaves no solid stretch a bar wide
  const plate = page(600, 500, Array.from({ length: 12 }, (_, i) => ({ x0: 100 + 12 * i, y0: 47, x1: 107 + 12 * i, y1: 66 })));
  assert.equal(R.solidParts(plate, box(100, 47, 240, 66)), null);
  const two = [box(144, 338, 229, 372), box(144, 338, 229, 355), box(144, 358, 230, 372), box(300, 338, 400, 355)];
  assert.deepEqual(R.unstacked(two), two.slice(1));
  assert.deepEqual(R.unstacked(two.slice(0, 2)), two.slice(0, 2), 'one bar inside a taller one is not two');
});

test('the upper and the lower slice of one bar are one box; two lines\' bars that touch stay two', { skip }, () => {
  // EFTA00173953 p26: a bar in a table cell, its rows shared with the taller bars of the next cell
  const p = page(600, 500, [{ x0: 100, y0: 46, x1: 188, y1: 66 }, { x0: 215, y0: 37, x1: 356, y1: 66 }]);
  const kept = R.filter(p, rows(12), [box(100, 46, 188, 58), box(215, 37, 356, 58), box(100, 58, 356, 66)]).kept.map(o => [o.x0, o.y0, o.x1, o.y1]);
  assert.deepEqual(kept[0], [100, 46, 188, 66]);
  assert.equal(kept.filter(([x0]) => x0 < 200).length, 1);
  // paper between them, or as tall as two lines together: not one bar
  const g = R.grid(rows(12)), part = (...r) => ({ ...box(...r), remainder: true });
  const apart = page(600, 500, [{ x0: 100, y0: 46, x1: 188, y1: 54 }, { x0: 100, y0: 58, x1: 188, y1: 66 }]);
  assert.equal(R.rejoin(apart, [part(100, 46, 188, 54), part(100, 58, 188, 66)], g, rows(12)).length, 2);
  const tall = page(600, 500, [{ x0: 100, y0: 40, x1: 188, y1: 80 }]);
  assert.equal(R.rejoin(tall, [part(100, 40, 188, 60), part(100, 60, 188, 80)], g, rows(12)).length, 2);
  // boxes the engine gave whole are not touched
  assert.equal(R.rejoin(p, [box(100, 46, 188, 58), box(100, 58, 188, 66)], g, rows(12)).length, 2);
});

test('a box containing other boxes on its rows is replaced by what it covers beyond them', { skip }, () => {
  // EFTA00173953's first Subject line: [bar]:[bar]:[bar] — the colons' ink
  // bridges the bars on the rows it spans, so the engine also yields the
  // whole line's extent as one box beside the second and third bars
  const objects = [box(291, 362, 614, 379), box(434, 362, 528, 379), box(536, 362, 614, 379), { type: 'rule', x0: 0, y0: 500, x1: 800, y1: 502 }];
  const out = R.deoverlap(objects);
  assert.deepEqual(out.map(o => [o.type, o.x0, o.x1]), [['box', 291, 431], ['box', 434, 528], ['box', 536, 614], ['rule', 0, 800]]);
  assert.equal(out[0].remainder, true);
  assert.deepEqual([out[0].y0, out[0].y1], [362, 379]);
  // a container whose rows are only the bridged ones (shorter than its pieces) is treated the same
  const third = [box(201, 396, 367, 413), box(201, 399, 635, 413), box(504, 399, 635, 413)];
  assert.deepEqual(R.deoverlap(third).map(o => [o.x0, o.x1]), [[201, 367], [370, 501], [504, 635]]);
  // nested: a piece that itself contains a piece
  const nested = [box(502, 382, 696, 399), box(603, 382, 696, 396)];
  assert.deepEqual(R.deoverlap(nested).map(o => [o.x0, o.x1]), [[502, 600], [603, 696]]);
  // boxes side by side, or on other rows, are left alone
  const apart = [box(100, 100, 200, 118), box(210, 100, 300, 118), box(100, 140, 300, 158)];
  assert.deepEqual(R.deoverlap(apart), apart);
  // the junction two lines' touching bars leave (35 × 34 px, two rows tall) lies
  // inside the lower line's last bar: it is another row's ink, not a piece
  const fourth = [box(201, 413, 713, 433), box(476, 416, 713, 433), box(306, 416, 469, 430), box(643, 399, 678, 433)];
  assert.deepEqual(R.deoverlap(fourth).map(o => [o.x0, o.x1, o.y0, o.y1]),
    [[201, 303, 413, 433], [476, 713, 416, 433], [306, 469, 416, 430], [643, 678, 399, 433]]);
});

test('a bar in slices — glyphs touching its sides — is one box again', { skip }, () => {
  // the Calibri seams page: "(" and ")" against the bar; the engine gave three
  // thin rows typed 'rule' and two stacked boxes, each shorter than a line
  const p = page(600, 500, [{ x0: 160, y0: 148, x1: 263, y1: 169 }]);
  const objects = [{ type: 'rule', x0: 163, y0: 148, x1: 260, y1: 152 }, { type: 'rule', x0: 161, y0: 152, x1: 263, y1: 153 },
    { type: 'rule', x0: 160, y0: 153, x1: 260, y1: 156 }, box(163, 156, 260, 161), box(160, 161, 260, 168),
    { type: 'rule', x0: 0, y0: 400, x1: 600, y1: 402 }];
  const { kept, dropped } = R.filter(p, rows(12, 60, 18), objects);
  assert.deepEqual(kept.map(o => [o.type, o.x0, o.y0, o.x1, o.y1]), [['box', 163, 148, 260, 168], ['rule', 0, 400, 600, 402]]);
  assert.equal(kept[0].restacked, 5);
  assert.equal(dropped.length, 0);
  // two lines' bars that touch are each a line tall: left as they are
  const two = [box(100, 150, 300, 168), box(100, 168, 300, 186)];
  assert.deepEqual(R.restack(two, R.grid(rows(12, 60, 18))), two);
  // a double underline is rules only: left as it is
  const dbl = [{ type: 'rule', x0: 100, y0: 172, x1: 300, y1: 173 }, { type: 'rule', x0: 100, y0: 174, x1: 300, y1: 175 }];
  assert.deepEqual(R.restack(dbl, R.grid(rows(12, 60, 18))), dbl);
});

// With the engine loaded beside it (the page loads engine/ocr-engine.js before
// this file), filter() asks OCREngine.barShapes what each box's SHAPE is:
// a logo's piece, a plate of white lettering, a lone thick rule go whatever
// the grid says, and a thin bar the text shows at stays however short.
const ENGINE = path.join(HERE, '..', '..', '..', 'web', 'plugins', 'ocr_tool', 'engine', 'ocr-engine.js');
const E = fs.existsSync(ENGINE) ? createRequire(import.meta.url)(ENGINE) : null;
const noShapes = skip || (!E?.barShapes && 'engine without barShapes');
test('filter with the engine: shapes that are no bars go, a thin bar at its text stays', { skip: noShapes }, () => {
  const rects = [
    { x0: 100, y0: 47, x1: 300, y1: 66 },              // a bar on the first row
    { x0: 40, y0: 120, x1: 500, y1: 126 },             // a 6-row rule with nothing at it, between two rows
    { x0: 160, y0: 230, x1: 199, y1: 237 },            // a 39 × 7 bar over small text…
    { x0: 120, y0: 231, x1: 150, y1: 236 },            // …its label 10 px to the left (strokes)
  ];
  const p = page(600, 500, rects);
  for (let x = 121; x < 150; x += 3) for (let y = 231; y < 236; y++) p.gray[y * 600 + x] = 255;   // the label is strokes, not a block
  const objects = [box(100, 47, 300, 66), box(40, 120, 500, 126), box(160, 230, 199, 237)];
  globalThis.OCREngine = E;
  try {
    const { kept, dropped } = R.filter(p, rows(12), objects);
    assert.deepEqual(kept.map(o => o.x0), [100, 160]);
    assert.deepEqual(dropped.map(d => d.why), ['lone rule']);
  } finally { delete globalThis.OCREngine; }
});

test('a page set with double spacing: a bar over one line is as tall as a line, a thick rule is not', { skip }, () => {
  const lines = rows(12, 60, 49);                                             // the same letters, a pitch of 49
  const bar = { x0: 100, y0: 190, x1: 400, y1: 212 }, rule = { x0: 40, y0: 222, x1: 500, y1: 229 };   // on the row at 207; between two rows
  const p = page(600, 700, [bar, rule]), shown = lines.filter((_, i) => i !== 3);
  const v = r => R.verdict(p, shown, box(r.x0, r.y0, r.x1, r.y1));
  assert.equal(v(bar).keep, true, v(bar).why);                                // 22 rows: 0.45 of the pitch, 1.6 of the letters' band
  assert.deepEqual([v(rule).keep, v(rule).why], [false, 'shorter than a line']);
});
