// How wide the text under a digital page's bar is, and the letters to compare
// it with (measure.mjs): on invented pages whose words are known.
// Skipped when the plugin is not installed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const FILE = fileURLToPath(new URL('../../../web/plugins/redaction_audit/measure.mjs', import.meta.url));
const skip = !fs.existsSync(FILE) && 'plugin not installed';
const engine = async () => {
  const fx = await import('../../cli/fixtures.mjs');
  await import('../../../web/plugins/webgl_mask/mask-core.js');
  const hb = await import('../../../web/vendor/harfbuzz/index.mjs');
  const { measurePage, measureTextPt } = await import('../../../web/plugins/redaction_audit/measure.mjs');
  return { fx, hb, measureTextPt, measure: bytes => measurePage({ mupdf: fx.mupdf, hb, MaskCore: globalThis.MaskCore, bytes, page: 1 }) };
};
const widthOf = (bar, text) => [...text].reduce((w, c) => w + (bar.faces[0].chars[c] ?? NaN), 0);

test('a bar cut to its text: the hole is the text, in the letters the file carries', { skip }, async () => {
  const { fx, measure } = await engine();
  const { bars, width } = measure(fx.appliedRedaction());
  assert.equal(width, 595);
  assert.equal(bars.length, fx.SECRETS.length);
  for (const [i, bar] of bars.entries()) {
    const miss = widthOf(bar, fx.SECRETS[i]) - (bar.x1 - bar.x0);
    assert.ok(Math.abs(miss) <= Math.min(0.1, bar.tolerancePt), `bar ${i + 1} is ${miss.toFixed(3)} pt off its text`);
    assert.ok(bar.tolerancePt < 0.5);
    // the other text does not fit it
    assert.ok(Math.abs(widthOf(bar, fx.SECRETS[1 - i]) - (bar.x1 - bar.x0)) > bar.tolerancePt);
  }
});

test('nothing is measured where the text is still there, or on a scan; no text is reported', { skip }, async () => {
  const { fx, measure } = await engine();
  assert.deepEqual(measure(fx.blackOnBlack()).bars, []);
  assert.deepEqual(measure(fx.softEdgedBars()).bars, []);
  const out = JSON.stringify(measure(fx.appliedRedaction()));
  for (const word of [...fx.SECRETS, 'Kontakt', 'geehrter']) assert.equal(out.includes(word), false);
});

// Found by an examiner (2026-12-23): Word places every word by itself and
// writes no space between them. The gap before the bar is then in plain sight,
// and was taken for one more hidden space because a comma touched the bar.
test('a page set word by word: the space beside the bar is outside it', { skip }, async () => {
  const { fx, measure } = await engine();
  const { mupdf } = fx, size = 11;
  const font = new mupdf.Font('Arial', fs.readFileSync(new URL('../../../web/assets/fonts/arial.ttf', import.meta.url)));
  const hex = s => [...s].map(c => font.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('');
  const wide = t => [...t].reduce((w, c) => w + font.advanceGlyph(font.encodeCharacter(c.codePointAt(0)), 0), 0) * size;
  const doc = new mupdf.PDFDocument(), res = doc.newDictionary(), fonts = doc.newDictionary();
  fonts.put('F1', doc.addFont(font)); res.put('Font', fonts);
  let x = 72, text = '', hidden = null;
  for (const [word, spaced] of [['Dear', true], ['Mustermann', false], [',', true], ['many', true], ['thanks', true], ['and', true], ['kind', true], ['regards', true]]) {
    text += `BT /F1 ${size} Tf 1 0 0 1 ${x.toFixed(4)} 700 Tm <${hex(word)}> Tj ET `;
    if (word === 'Mustermann') hidden = [x, x + wide(word)];
    x += wide(word) + (spaced ? wide(' ') : 0);
  }
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, text));
  const page = doc.loadPage(0);
  page.createAnnotation('Redact').setRect([hidden[0], 842 - 709, hidden[1], 842 - 697.5]);
  page.applyRedactions(true, 0, 0, 0);
  const { bars } = measure(doc.saveToBuffer('').asUint8Array().slice());
  assert.equal(bars.length, 1);
  const [bar] = bars;
  assert.ok(Math.abs(bar.x0 - hidden[0]) < 0.05 && Math.abs(bar.x1 - hidden[1]) < 0.05, JSON.stringify([bar.x0, bar.x1, hidden]));
  assert.equal(bar.left?.space ?? 0, 0);
});

test('a kerned page vs an unkerned page in the same font: pair kerns apply only where the page kerns', { skip }, async () => {
  const { fx, hb, measure, measureTextPt } = await engine();
  const { mupdf } = fx, size = 10.5;

  // Test both legacy `kern` (Arial, where GPOS has no `kern` feature so Skia/DirectWrite reads `kern`)
  // and OpenType `GPOS` `kern` (Calibri), each after `subsetFonts()` strips kerning from the PDF font.
  for (const [label, file] of [['Arial', 'arial.ttf'], ['Calibri', 'calibri.ttf']]) {
    const rawFont = fs.readFileSync(new URL(`../../../web/assets/fonts/${file}`, import.meta.url));
    const font = new mupdf.Font(label, rawFont);
    const blob = new hb.Blob(new Uint8Array(rawFont)), face = new hb.Face(blob, 0), hbf = new hb.Font(face), upem = face.upem;
    const legacyPairs = new Map();
    const gposScripts = face.getTableScriptTags('GPOS') || [];
    const hasGposKern = gposScripts.some((_, idx) => (face.getLanguageFeatureTags('GPOS', idx, 0xFFFF) || []).includes('kern'));
    const kb = !hasGposKern && face.referenceTable('kern');
    if (kb?.byteLength >= 18) {
      const dv = new DataView(kb.buffer, kb.byteOffset, kb.byteLength);
      if (dv.getUint16(0) === 0 && (dv.getUint16(8) >> 8) === 0) {
        for (let i = 0, n = dv.getUint16(10), p = 18; i < n && p + 6 <= kb.byteLength; i++, p += 6)
          legacyPairs.set(dv.getUint16(p) * 65536 + dv.getUint16(p + 2), dv.getInt16(p + 4));
      }
    }

    const makePage = (kernOn) => {
      const feats = [new hb.Feature('kern', kernOn ? 1 : 0), new hb.Feature('liga', 0), new hb.Feature('calt', 0)];
      const tj = str => {
        const buf = new hb.Buffer();
        buf.addText(str);
        buf.guessSegmentProperties();
        hb.shape(hbf, buf, feats);
        const infos = buf.getGlyphInfos(), pos = buf.getGlyphPositions();
        const parts = [];
        for (let i = 0; i < infos.length; i++) {
          const gid = infos[i].codepoint;
          let xAdv = pos[i].xAdvance;
          if (kernOn && legacyPairs.size && i + 1 < infos.length) {
            xAdv += legacyPairs.get(gid * 65536 + infos[i + 1].codepoint) || 0;
          }
          const shift = ((hbf.glyphHAdvance(gid) - xAdv) / upem) * 1000;
          parts.push(`<${gid.toString(16).padStart(4, '0')}>`);
          if (Math.abs(shift) > 0.01) parts.push(shift.toFixed(2));
        }
        return `[${parts.join(' ')}] TJ`;
      };
      const lines = [
        [760, 'TEST PAGE — INVENTED NAMES ONLY'],
        [736, 'PARTICIPANTS AWAY FROM OFFICE TODAY: T. V. Y. W. A.'],
        [712, 'Item 1: Please contact Lukas Aveline, reference A-101, regarding the project.'],
        [688, 'Item 2: Please contact Tabea Forsberg and colleagues regarding the schedule.'],
      ];
      const doc = new mupdf.PDFDocument();
      try {
        const res = doc.newDictionary(), fonts = doc.newDictionary();
        fonts.put('F1', doc.addFont(font));
        res.put('Font', fonts);
        const stream = `BT /F1 ${size} Tf ` + lines.map(([y, s]) => `1 0 0 1 72 ${y} Tm ${tj(s)}`).join(' ') + ' ET';
        doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, stream));
        doc.subsetFonts?.(); // strip kerning tables from embedded subset, as Chromium/Skia does
        const page = doc.loadPage(0);
        try {
          const q1 = page.search('Lukas Aveline')[0][0];
          page.createAnnotation('Redact').setRect([Math.min(q1[0], q1[4]), Math.min(q1[1], q1[5]), Math.max(q1[2], q1[6]), Math.max(q1[3], q1[7])]);
          const q2 = page.search('Tabea Forsberg')[0][0];
          // Padded bar (cut == null) around the second name, so boundary kerning (' ' + 'T') is exercised too
          page.createAnnotation('Redact').setRect([Math.min(q2[0], q2[4]) - 0.65, Math.min(q2[1], q2[5]), Math.max(q2[2], q2[6]) + 0.75, Math.max(q2[3], q2[7])]);
          page.applyRedactions(true, 0, 0, 0);
        } finally {
          page.destroy();
        }
        return doc.saveToBuffer('').asUint8Array().slice();
      } finally {
        doc.destroy();
      }
    };

    const secrets = ['Lukas Aveline', 'Tabea Forsberg'];

    const kerned = measure(makePage(true));
    assert.equal(kerned.bars.length, 2, label);
    assert.equal(kerned.bars[0].cut, 0, label);
    assert.equal(kerned.bars[1].cut, null, label);
    for (const [i, bar] of kerned.bars.entries()) {
      assert.ok(bar.faces[0].kern, `${label}: expected active kern map on kerned bar ${i + 1}`);
      const hole = bar.x1 - bar.x0;
      const kernedW = measureTextPt(bar, secrets[i]);
      const plainW = widthOf(bar, secrets[i]);
      assert.ok(Math.abs(kernedW - hole) <= Math.min(0.05, bar.tolerancePt), `${label}: kerned bar ${i + 1} off by ${(kernedW - hole).toFixed(4)} pt`);
      assert.ok(Math.abs(plainW - hole) > bar.tolerancePt, `${label}: plain width should miss kerned bar ${i + 1}`);
    }
    const serialized = JSON.stringify(kerned);
    for (const word of ['Aveline', 'Forsberg', 'PARTICIPANTS']) assert.equal(serialized.includes(word), false);

    const unkerned = measure(makePage(false));
    assert.equal(unkerned.bars.length, 2, label);
    for (const [i, bar] of unkerned.bars.entries()) {
      assert.equal(bar.faces[0].kern, undefined, `${label}: expected no kern map on unkerned bar ${i + 1}`);
      const hole = bar.x1 - bar.x0;
      const w = measureTextPt(bar, secrets[i]);
      assert.ok(Math.abs(w - hole) <= Math.min(0.05, bar.tolerancePt), `${label}: unkerned bar ${i + 1} off by ${(w - hole).toFixed(4)} pt`);
    }
  }
});

test('whether a line is kerned: its own pairs say, or three other lines that agree, or nobody', { skip }, async () => {
  const { kerningAt } = await import('../../../web/plugins/redaction_audit/kerning.mjs');
  const kern = { Ta: -110, Av: -74, 'r.': -55, xy: -3 }, rect = [0, 100, 50, 112], size = 11;
  const at = (y, pair, on, more = {}) => ({ pair, y, size, delta1000: on ? kern[pair] : 0.4, ...more });
  const say = (...samples) => kerningAt(rect, size, samples, kern);
  assert.equal(say(at(110, 'Ta', true)), 'on');
  assert.equal(say(at(110, 'Ta', false), at(80, 'Av', true), at(60, 'Av', true), at(40, 'Ta', true)), 'off', 'its own line before all others');
  assert.equal(say(at(80, 'Av', true)), 'open', 'a kerned heading says nothing of the body');
  assert.equal(say(at(80, 'Av', false), at(60, 'Ta', false)), 'open');
  assert.equal(say(at(80, 'Av', true), at(60, 'Ta', true), at(40, 'Av', true)), 'on');
  assert.equal(say(at(80, 'Av', false), at(60, 'Ta', false), at(40, 'Av', false)), 'off');
  assert.equal(say(at(80, 'Av', true), at(60, 'Ta', true), at(40, 'Av', true), at(20, 'Ta', false)), 'open', 'one that disagrees');
  assert.equal(say(at(80, 'Av', true, { size: 16 }), at(60, 'Ta', true, { size: 16 }), at(40, 'Av', true, { size: 16 })), 'open', 'headings of another size');
  assert.equal(say(at(110, 'xy', true)), 'open', 'a pair too small to tell');
  assert.equal(say(at(110, 'Ta', false, { delta1000: 60 }), at(110, 'Av', false, { delta1000: -45 })), 'open', 'neither reading');
  assert.equal(kerningAt(rect, size, [], null), 'off', 'a font without pairs');
});

test('where nobody can say, a text fits a bar kerned or plain', { skip }, async () => {
  const { measureTextPt } = await engine();
  const faces = [{ chars: { T: 6, a: 5, x: 5, ' ': 3 }, kern: { Ta: -1, ' T': -0.25 } }];
  const bar = (w, more) => ({ x0: 10, x1: 10 + w, faces, left: { adj: ' ' }, right: {}, ...more });
  assert.equal(measureTextPt(bar(11, { kerning: 'open', outerKern: 0 }), 'Ta'), 11);
  assert.equal(measureTextPt(bar(9.75, { kerning: 'open', outerKern: 0 }), 'Ta'), 9.75);
  assert.equal(measureTextPt(bar(9.75, { kerning: 'open', outerKern: 0.5 }), 'Ta'), 10.25, 'the neighbours\' own pairs are in the bar');
  assert.equal(measureTextPt(bar(11, { kerning: 'on' }), 'Ta'), 9.75);
  assert.equal(measureTextPt(bar(10, { kerning: 'open', outerKern: 0 }), 'ax'), 10);
  assert.equal(measureTextPt(bar(10, { kerning: 'open', outerKern: 0 }), 'az'), null, 'a letter the font lacks');
  // and a mark with or without a space, in both readings
  assert.equal(measureTextPt(bar(12.75, { kerning: 'on', left: { either: true, markAdj: ':' } }), 'Ta'), 12.75);
});

test('mixed kerning on one page in the same font and size: each bar follows its own line or paragraph', { skip }, async () => {
  const { fx, hb, measure, measureTextPt } = await engine();
  const { mupdf } = fx, size = 10.5;
  const rawFont = fs.readFileSync(new URL('../../../web/assets/fonts/arial.ttf', import.meta.url));
  const font = new mupdf.Font('Arial', rawFont);
  const blob = new hb.Blob(new Uint8Array(rawFont)), face = new hb.Face(blob, 0), hbf = new hb.Font(face), upem = face.upem;
  const kb = face.referenceTable('kern'), dv = new DataView(kb.buffer, kb.byteOffset, kb.byteLength);
  const legacyPairs = new Map();
  for (let i = 0, n = dv.getUint16(10), p = 18; i < n && p + 6 <= kb.byteLength; i++, p += 6)
    legacyPairs.set(dv.getUint16(p) * 65536 + dv.getUint16(p + 2), dv.getInt16(p + 4));

  const tj = (str, kernOn) => {
    const buf = new hb.Buffer();
    buf.addText(str);
    buf.guessSegmentProperties();
    hb.shape(hbf, buf, [new hb.Feature('kern', 0), new hb.Feature('liga', 0)]);
    const infos = buf.getGlyphInfos(), pos = buf.getGlyphPositions();
    const parts = [];
    for (let i = 0; i < infos.length; i++) {
      const gid = infos[i].codepoint;
      let xAdv = pos[i].xAdvance;
      if (kernOn && i + 1 < infos.length) xAdv += legacyPairs.get(gid * 65536 + infos[i + 1].codepoint) || 0;
      const shift = ((hbf.glyphHAdvance(gid) - xAdv) / upem) * 1000;
      parts.push(`<${gid.toString(16).padStart(4, '0')}>`);
      if (Math.abs(shift) > 0.01) parts.push(shift.toFixed(2));
    }
    return `[${parts.join(' ')}] TJ`;
  };

  const doc = new mupdf.PDFDocument();
  let bytes;
  try {
    const res = doc.newDictionary(), fonts = doc.newDictionary();
    fonts.put('F1', doc.addFont(font));
    res.put('Font', fonts);
    // Heading and row 1 are kerned; row 2 in the exact same font and size is unkerned (with local testable word "Tampa").
    const stream = [
      'BT', `/F1 ${size} Tf`,
      `1 0 0 1 72 760 Tm ${tj('TEST PAGE — PARTICIPANTS AWAY FROM OFFICE', true)}`,
      `1 0 0 1 72 730 Tm ${tj('Item 1: Witness Tabea Forsberg from Tampa attended today.', true)}`,
      `1 0 0 1 72 700 Tm ${tj('Item 2: Witness Tabea Forsberg from Tampa attended today.', false)}`,
      'ET',
    ].join(' ');
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, stream));
    doc.subsetFonts?.();
    const page = doc.loadPage(0);
    try {
      for (const hit of page.search('Tabea Forsberg')) {
        const q = hit[0];
        page.createAnnotation('Redact').setRect([Math.min(q[0], q[4]), Math.min(q[1], q[5]), Math.max(q[2], q[6]), Math.max(q[3], q[7])]);
      }
      page.applyRedactions(true, 0, 0, 0);
    } finally {
      page.destroy();
    }
    bytes = doc.saveToBuffer('').asUint8Array().slice();
  } finally {
    doc.destroy();
  }

  const { bars } = measure(bytes);
  assert.equal(bars.length, 2);
  assert.ok(bars[0].faces[0].kern, 'row 1 (kerned) should activate kern');
  assert.equal(bars[1].faces[0].kern, undefined, 'row 2 (unkerned, despite kerned heading and row 1) should keep kern off');
  for (const [i, bar] of bars.entries()) {
    const miss = measureTextPt(bar, 'Tabea Forsberg') - (bar.x1 - bar.x0);
    assert.ok(Math.abs(miss) <= Math.min(0.05, bar.tolerancePt), `bar ${i + 1} off by ${miss.toFixed(4)} pt`);
  }
});

