// core.test.mjs — unit tests for VectorRedactionsCore (DOM-free bar splitting,
// interior blackness/rule/bullet filtering, and 2D overlap deduplication).
// Skipped when the plugin is not installed.
//
//   node --test "tests/**/*.test.mjs"

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PLUGIN_DIR = path.join(ROOT, 'web/plugins/vector_redactions');
const skip = !fs.existsSync(path.join(PLUGIN_DIR, 'plugin.json')) && 'plugin not installed';

function makeCanvas(w, h) {
  const gray = new Uint8Array(w * h).fill(255);
  const mask = new Uint8Array(w * h);
  const fillRect = (x, y, rw, rh, level = 0, inMask = true) => {
    for (let py = y; py < y + rh; py++) {
      if (py < 0 || py >= h) continue;
      for (let px = x; px < x + rw; px++) {
        if (px < 0 || px >= w) continue;
        gray[py * w + px] = level;
        if (inMask) mask[py * w + px] = 1;
      }
    }
  };
  return { gray, mask, fillRect, w, h };
}

test('two stacked touching redaction bars of different widths split into two distinct bars', { skip }, async () => {
  await import(pathToFileURL(path.join(PLUGIN_DIR, 'vector-core.js')).href);
  const C = globalThis.VectorRedactionsCore;
  const c = makeCanvas(400, 300);
  // Line 1 bar: x=60..189 (w=130), y=40..53 (h=14)
  c.fillRect(60, 40, 130, 14, 0, true);
  // Line 2 bar touching directly underneath: x=60..141 (w=82), y=54..67 (h=14)
  c.fillRect(60, 54, 82, 14, 0, true);

  const bars = C.detectBars(c.gray, c.w, c.h, c.mask);
  assert.equal(bars.length, 2);
  assert.deepEqual(bars[0], { x: 60, y: 40, w: 130, h: 14 });
  assert.deepEqual(bars[1], { x: 60, y: 54, w: 82, h: 14 });
});

test('hollow borders, gray cells, rules, edge strips and square bullets are rejected while exemption-labelled bars stay', { skip }, async () => {
  await import(pathToFileURL(path.join(PLUGIN_DIR, 'vector-core.js')).href);
  const C = globalThis.VectorRedactionsCore;
  const c = makeCanvas(500, 400);

  // 1. Real redaction bar with white "(b)(6)" exemption pixels punched inside it (~15% white)
  c.fillRect(80, 50, 100, 14, 0, true);
  c.fillRect(110, 54, 30, 6, 250, false);

  // 2. Hollow 1-px black border box around white paper
  c.fillRect(80, 90, 120, 24, 0, true);
  c.fillRect(81, 91, 118, 22, 255, false);

  // 3. Mid-gray shaded box (gray = 140, accidentally in mask)
  c.fillRect(80, 130, 100, 16, 140, true);

  // 4. Small 8x8 square bullet
  c.fillRect(80, 170, 8, 8, 0, true);

  // 5. Thin 6-px horizontal divider rule across 220 px with no text on row
  c.fillRect(80, 200, 220, 6, 0, true);

  // 6. Narrow tall vertical column divider (8x60)
  c.fillRect(50, 220, 8, 60, 0, true);

  // 7. Page-edge bleed strip along x=0
  c.fillRect(0, 40, 7, 90, 0, true);

  const bars = C.detectBars(c.gray, c.w, c.h, c.mask);
  assert.equal(bars.length, 1, 'only the real exemption-labelled bar survives');
  assert.deepEqual(bars[0], { x: 80, y: 50, w: 100, h: 14 });
});

test('overlapShare never conflates adjacent non-overlapping bars ("[J.] [Mustermann]")', { skip }, async () => {
  await import(pathToFileURL(path.join(PLUGIN_DIR, 'vector-core.js')).href);
  const C = globalThis.VectorRedactionsCore;
  const shortBar = { x: 100, y: 80, w: 20, h: 14 };
  const adjacentLongBar = { x: 124, y: 80, w: 150, h: 14 };
  const sameBarFromOcr = { x: 100.5, y: 80, w: 19.5, h: 14 };

  assert.equal(C.overlapShare(shortBar, adjacentLongBar), 0);
  assert.ok(C.overlapShare(shortBar, sameBarFromOcr) > 0.9);
});
