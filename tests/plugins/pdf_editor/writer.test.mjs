// writer.test.mjs — tests pdf_editor's pure-JS PDF writer engine against MuPDF
// and recto-cli's auditDocument: all three leak-free redaction modes (line_end,
// replace "REDACTED", random width + line reflow), surgical embedded text
// editing, added text boxes, page rotation/deletion, and clean font subsetting.
//
//   node --test "tests/plugins/pdf_editor/*.test.mjs"

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as fx from '../../cli/fixtures.mjs';
import { build } from '../../../tools/build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const WRITER_PATH = path.join(ROOT, 'web/plugins/pdf_editor/engine/pdf-writer.mjs');
const skip = !fs.existsSync(WRITER_PATH) && 'plugin not installed';

const { mupdf } = fx;
const hb = await import('../../../web/vendor/harfbuzz/index.mjs');
const { auditDocument } = await import('../../../tools/cli/audit.mjs');
const fontCatalogue = JSON.parse(build({ write: false }).generated['fonts.json']);
const loadFontBytes = spec => new Uint8Array(fs.readFileSync(path.join(ROOT, 'web/assets/fonts', spec.file)));

function makeUnredactedWithLink() {
  const arial = new mupdf.Font('Arial', fs.readFileSync(path.join(ROOT, 'web/assets/fonts/arial.ttf')));
  const doc = new mupdf.PDFDocument();
  const res = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put('F1', doc.addFont(arial));
  res.put('Font', fonts);
  const hex = s => [...s].map(c => arial.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('');
  let stream = 'BT /F1 11 Tf 14 TL 72 760 Td ';
  for (const l of fx.LINES) stream += `<${hex(l)}> Tj T* `;
  stream += 'ET';
  const pObj = doc.addPage([0, 0, 595, 842], 0, res, stream);
  doc.insertPage(-1, pObj);

  const [x0, y0, x1, y1] = fx.secretRects()[0];
  const annot = doc.newDictionary();
  annot.put('Type', doc.newName('Annot'));
  annot.put('Subtype', doc.newName('Link'));
  const rect = doc.newArray();
  for (const v of [x0, 842 - y1, x1, 842 - y0]) rect.push(doc.newReal(v));
  annot.put('Rect', rect);
  const action = doc.newDictionary();
  action.put('S', doc.newName('URI'));
  action.put('URI', doc.newString('mailto:zoe.quax@example.org'));
  annot.put('A', action);
  const annots = doc.newArray();
  annots.push(doc.addObject(annot));
  pObj.put('Annots', annots);

  doc.subsetFonts();
  const out = doc.saveToBuffer('compress').asUint8Array().slice();
  doc.destroy();
  return out;
}

function pageText(bytes, pageIdx = 0) {
  const doc = new mupdf.PDFDocument(bytes);
  const page = doc.loadPage(pageIdx);
  try {
    return page.toStructuredText('preserve-whitespace').asText().normalize('NFKC');
  } finally {
    page.destroy();
    doc.destroy();
  }
}

test('Mode 1 (line_end): redacts to end of line, drops right anchor, strips links & subset residue → LOW risk', { skip }, async () => {
  const { editPdf } = await import(pathToFileURL(WRITER_PATH).href);
  const src = makeUnredactedWithLink();
  const [r1, r2] = fx.secretRects();
  const out = await editPdf({
    mupdf,
    bytes: src,
    fontCatalogue,
    loadFontBytes,
    operations: {
      redactions: [
        { page: 1, rect: r1, mode: 'line_end' },
        { page: 1, rect: r2, mode: 'line_end' },
      ],
    },
  });

  const txt = pageText(out);
  assert.doesNotMatch(txt, /Zoe|Quax|Mustermann|Basel|Dank/);
  assert.match(txt, /Kontakt:/);
  assert.match(txt, /Mit freundlichen Grüssen/);

  const rep = auditDocument({ mupdf, hb, bytes: out });
  assert.equal(rep.summary.overall, 'low');
  assert.equal(rep.bars.length, 2);
  for (const b of rep.bars) {
    assert.equal(b.hiddenText, null);
    assert.equal(b.linkUnderBar, undefined);
    assert.equal(b.measurement, null, 'no right anchor and sub-pt left edge → width unmeasurable');
    assert.equal(b.risk, 'low');
  }
  assert.equal(rep.result.findings.find(f => f.code === 'FONT_SUBSET_RESIDUE'), undefined);
});

test('Mode 2 (replace): replaces secret with "REDACTED" and reflows tail of line with zero residue', { skip }, async () => {
  const { editPdf } = await import(pathToFileURL(WRITER_PATH).href);
  const src = makeUnredactedWithLink();
  const [r1, r2] = fx.secretRects();
  const out = await editPdf({
    mupdf,
    bytes: src,
    fontCatalogue,
    loadFontBytes,
    operations: {
      redactions: [
        { page: 1, rect: r1, mode: 'replace' },
        { page: 1, rect: r2, mode: 'replace' },
      ],
    },
  });

  const txt = pageText(out);
  assert.doesNotMatch(txt, /Zoe|Quax|Mustermann/);
  assert.match(txt, /Kontakt:\s*REDACTED,\s*Basel/);
  assert.match(txt, /Sehr geehrter Herr\s*REDACTED,\s*vielen Dank\./);

  const rep = auditDocument({ mupdf, hb, bytes: out });
  assert.equal(rep.bars.length, 0);
  assert.equal(rep.result.findings.find(f => f.code === 'FONT_SUBSET_RESIDUE'), undefined);
  assert.equal(JSON.stringify(rep).includes('zoe.quax'), false);
});

test('Mode 3 (random): replaces secret with randomized bar width and shifts tail words to match fake width', { skip }, async () => {
  const { editPdf } = await import(pathToFileURL(WRITER_PATH).href);
  const src = makeUnredactedWithLink();
  const [r1] = fx.secretRects();
  const origWidth = r1[2] - r1[0]; // ~47.7 pt for "Zoe Quax"

  const out = await editPdf({
    mupdf,
    bytes: src,
    fontCatalogue,
    loadFontBytes,
    rng: () => 0.85, // deterministic draw in [42, 148] → ~132 pt (>> 47.7 pt!)
    operations: {
      redactions: [{ page: 1, rect: r1, mode: 'random' }],
    },
  });

  const txt = pageText(out);
  assert.doesNotMatch(txt, /Zoe|Quax/);
  assert.match(txt, /Basel/, 'tail text after random bar is preserved and reflowed');

  const rep = auditDocument({ mupdf, hb, bytes: out });
  assert.equal(rep.bars.length, 1);
  const bar = rep.bars[0];
  assert.equal(bar.hiddenText, null);
  assert.equal(bar.linkUnderBar, undefined);
  assert.ok(Math.abs(bar.widthPt - origWidth) > 35, `bar width ${bar.widthPt} must differ strongly from original ${origWidth}`);
  if (bar.measurement) {
    assert.ok(Math.abs(bar.measurement.widthPt - origWidth) > 35, `neighbour gap ${bar.measurement.widthPt} shifted to fake width`);
  }
  assert.equal(rep.bars[0].findings.find(f => f.code === 'BAR_FITS_TEXT'), undefined);
});

test('Surgical embedded text edit, added text box, page rotation and multi-page delete', { skip }, async () => {
  const { editPdf } = await import(pathToFileURL(WRITER_PATH).href);
  // Build a 2-page PDF
  const doc = new mupdf.PDFDocument(makeUnredactedWithLink());
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.newDictionary(), ''));
  const twoPage = doc.saveToBuffer('compress').asUint8Array().slice();
  doc.destroy();

  // Search box of "Mit freundlichen Grüssen" on page 1
  const dCheck = new mupdf.PDFDocument(twoPage);
  const pCheck = dCheck.loadPage(0);
  const q = pCheck.search('Mit freundlichen Grüssen')[0][0];
  const greetRect = [Math.min(q[0], q[4]), Math.min(q[1], q[3]), Math.max(q[2], q[6]), Math.max(q[5], q[7])];
  pCheck.destroy();
  dCheck.destroy();

  const out = await editPdf({
    mupdf,
    bytes: twoPage,
    fontCatalogue,
    loadFontBytes,
    operations: {
      textEdits: [{
        page: 1,
        origRect: greetRect,
        text: 'Freundliche Grüsse aus Zürich',
        family: 'Arial',
        sizePt: 11,
      }],
      addedBoxes: [{
        page: 1,
        rect: [72, 180, 260, 210],
        text: 'Vertraulich — Entwurf',
        family: 'Arial',
        bold: true,
        sizePt: 14,
        color: '#1a73e8',
        underline: true,
      }],
      rotations: { 1: 90 },
      deletePages: [2],
    },
  });

  const dOut = new mupdf.PDFDocument(out);
  try {
    assert.equal(dOut.countPages(), 1);
    assert.equal(dOut.findPage(0).get('Rotate').asNumber(), 90);
  } finally {
    dOut.destroy();
  }
  const txt = pageText(out, 0);
  assert.doesNotMatch(txt, /Mit freundlichen Grüssen/);
  assert.match(txt, /Freundliche Grüsse aus Zürich/);
  assert.match(txt, /Vertraulich — Entwurf/);
});

test('Multiple redactions on the same line compose and reflow cleanly', { skip }, async () => {
  const { editPdf } = await import(pathToFileURL(WRITER_PATH).href);
  const src = makeUnredactedWithLink();
  const d = new mupdf.PDFDocument(src);
  const p = d.loadPage(0);
  const qbox = q => [Math.min(q[0], q[4]), Math.min(q[1], q[3]), Math.max(q[2], q[6]), Math.max(q[5], q[7])];
  const rName = qbox(p.search('Zoe Quax')[0][0]);
  const rCity = qbox(p.search('Basel')[0][0]);
  p.destroy();
  d.destroy();

  const out = await editPdf({
    mupdf,
    bytes: src,
    fontCatalogue,
    loadFontBytes,
    operations: {
      redactions: [
        { page: 1, rect: rName, mode: 'replace' },
        { page: 1, rect: rCity, mode: 'replace' },
      ],
    },
  });
  const txt = pageText(out, 0);
  assert.doesNotMatch(txt, /Zoe|Quax|Basel/);
  assert.match(txt, /Kontakt:\s*REDACTED,\s*REDACTED/);
});

test('Base-14 PDF fonts (Times, Helvetica, Courier on vector.pdf) map cleanly to TrueType TTFs', { skip }, async () => {
  const { editPdf, resolveFontSpec } = await import(pathToFileURL(WRITER_PATH).href);
  assert.equal(resolveFontSpec(fontCatalogue, { pdfFont: 'Times-Bold' }).file, 'timesbd.ttf');
  assert.equal(resolveFontSpec(fontCatalogue, { pdfFont: 'Helvetica' }).file, 'arial.ttf');
  assert.equal(resolveFontSpec(fontCatalogue, { pdfFont: 'Courier' }).file, 'cour.ttf');

  const vecBytes = new Uint8Array(fs.readFileSync(path.join(ROOT, 'tests/golden/_inputs/vector.pdf')));
  const out = await editPdf({
    mupdf,
    bytes: vecBytes,
    fontCatalogue,
    loadFontBytes,
    operations: {
      redactions: [{ page: 1, rect: [130, 120, 210, 134], mode: 'replace' }],
    },
  });
  assert.ok(out.byteLength > 500);
  assert.match(pageText(out, 0), /REDACTED/);
});

test('authored lines keep explicit glyph positions and selectable text after subsetting', { skip }, async () => {
  const { editPdf } = await import(pathToFileURL(WRITER_PATH).href);
  const pens = [72, 81.306, 89.9628];
  const out = await editPdf({
    mupdf, bytes: makeUnredactedWithLink(), fontCatalogue, loadFontBytes,
    operations: { addedBoxes: [{
      page: 1, family: 'Times New Roman', rect: [72, 360, 150, 395],
      lines: [{ text: 'mAm', x: 72, pens, sizePt: 12, baselineY: 380 }],
    }] },
  });
  const doc = new mupdf.PDFDocument(out), page = doc.loadPage(0);
  const st = page.toStructuredText('preserve-whitespace');
  try {
    assert.match(st.asText(), /mAm/);
    const xs = [];
    st.walk({ onChar(c, origin, font) {
      font.destroy();
      if (Math.abs(origin[1] - 380) < .001) xs.push(origin[0]);
    } });
    assert.equal(xs.length, pens.length);
    xs.forEach((x, i) => assert.ok(Math.abs(x - pens[i]) < .001, x + ' vs ' + pens[i]));
  } finally { st.destroy(); page.destroy(); doc.destroy(); }
});
