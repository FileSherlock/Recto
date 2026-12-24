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
import vm from 'node:vm';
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
  let st;
  try {
    st = page.toStructuredText('preserve-whitespace');
    return st.asText().normalize('NFKC');
  } finally {
    st?.destroy();
    page.destroy();
    doc.destroy();
  }
}

test('redaction removes the edited span and any added text in the selection, in every mode', { skip }, async () => {
  const { editPdf } = await import(pathToFileURL(WRITER_PATH).href);
  const rect = fx.secretRects()[0], src = makeUnredactedWithLink();
  for (const mode of ['line_end', 'replace', 'random']) {
    const out = await editPdf({
      mupdf, bytes: src, fontCatalogue, loadFontBytes, rng: () => 0.8,
      operations: {
        textEdits: [{ page: 1, origRect: rect, x: rect[0], baselineY: 82, sizePt: 11,
          family: 'Arial', text: fx.SECRETS[0], underline: true }],
        addedBoxes: [
          { page: 1, rect: [72, 300, 160, 320], text: 'REMOVE', family: 'Arial' },
          { page: 1, rect: [72, 350, 160, 370], text: 'KEEP', family: 'Arial' },
        ],
        redactions: [rect, [72, 300, 160, 320]].map(r => ({ page: 1, rect: r, mode })),
      },
    });
    const text = pageText(out);
    assert.doesNotMatch(text, /Zoe|Quax|REMOVE/, mode);
    assert.match(text, /KEEP/, mode);
    assert.match(text, /Kontakt:/, mode);
    if (mode === 'replace') assert.match(text, /REDACTED/);
    const report = auditDocument({ mupdf, hb, bytes: out });
    assert.ok(report.bars.every(b => !b.hiddenText && !b.linkUnderBar), mode);
  }
});

test('an image mark is exported at the same relative position on a Letter-width PDF', { skip }, async () => {
  const { editPdf } = await import(pathToFileURL(WRITER_PATH).href);
  const png = fs.readFileSync(path.join(ROOT, 'tests/golden/_inputs/image.png'));
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  // Exercise the real operation mapper and writer. Only the DOM and the
  // worker transport are replaced here.
  const ctx = vm.createContext({
    URL, Uint8Array, queueMicrotask, state: { pageWidth: width }, assetURL: p => p, PDFHooks: { on() {} },
    document: { baseURI: 'http://localhost/', getElementById: () => null, querySelector: () => null },
    Doc: { pageImageRect: async () => null, pageSize: async () => ({ width, height }),
      bytes: async () => Uint8Array.from(png).buffer },
    Worker: class {
      async postMessage({ id, type, imageDoc, operations }) {
        try {
          const pdf = type === 'write' && await editPdf({ mupdf, imageDoc, operations });
          this.onmessage({ data: { id, ok: true, pdfBytes: pdf?.buffer } });
        } catch (e) { this.onmessage({ data: { id, ok: false, error: e.message } }); }
      }
    },
  });
  ctx.window = ctx;
  for (const script of ['core/geometry.js', 'plugins/pdf_editor/pdf-editor.js'])
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'web', script), 'utf8'), ctx);
  ctx.state.pxPerPt = width / ctx.GEO.PAGE_WIDTH_PT;
  ctx.PDFEditor.registerSource(async ({ mapperFor, countOnly }) => {
    if (countOnly) return { count: 1 };
    const mp = await mapperFor(1);
    return { redactions: [{ page: 1, mode: 'line_end', rect: mp.rect(width / 2, height / 2, 50, 20) }] };
  });
  const bytes = await ctx.PDFEditor.buildPdfBytes();
  const { bars } = auditDocument({ mupdf, hb, bytes });
  assert.equal(bars.length, 1);
  const [x, y, , bottom] = bars[0].rect;
  assert.ok(Math.abs(x - ctx.GEO.PAGE_WIDTH_PT / 2) < 0.5); // 0.37 pt of left padding
  assert.ok(Math.abs(y - height / 2 / ctx.state.pxPerPt) < 0.01);
  assert.ok(Math.abs(bottom - y - 20 / ctx.state.pxPerPt) < 0.01);
});

test('line end reaches a selection inside the last 12 points of the page', { skip }, async () => {
  const { editPdf } = await import(pathToFileURL(WRITER_PATH).href);
  const rect = [550, 300, 595, 322];
  const src = await editPdf({ mupdf, bytes: makeUnredactedWithLink(), fontCatalogue, loadFontBytes,
    operations: { addedBoxes: [{ page: 1, rect, text: 'ABCDE', sizePt: 12, family: 'Arial' }] } });
  assert.match(pageText(src), /ABCDE/);
  const bytes = await editPdf({ mupdf, bytes: src, fontCatalogue, loadFontBytes,
    operations: { redactions: [{ page: 1, rect, mode: 'line_end' }] } });
  assert.equal(pageText(bytes), pageText(makeUnredactedWithLink()));
  assert.equal(auditDocument({ mupdf, hb, bytes }).bars[0].rect[2], rect[2]);
});

test('adding a different font on a later save preserves the original line pixel for pixel', { skip }, async () => {
  const { editPdf } = await import(pathToFileURL(WRITER_PATH).href);
  const add = (bytes, family, text, y) => editPdf({ mupdf, bytes, fontCatalogue, loadFontBytes,
    operations: { addedBoxes: [{ page: 1, rect: [72, y, 200, y + 20], family, text, sizePt: 14 }] } });
  const first = await add(makeUnredactedWithLink(), 'Arial', 'ALPHABET', 200);
  const second = await add(first, 'Times New Roman', 'Second', 300);
  function firstLine(bytes) {
    const doc = new mupdf.PDFDocument(bytes), page = doc.loadPage(0);
    const pix = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false, true);
    try { return pix.getPixels().slice(190 * pix.getStride(), 230 * pix.getStride()); }
    finally { pix.destroy(); page.destroy(); doc.destroy(); }
  }
  assert.match(pageText(second), /Second/);
  assert.deepEqual(firstLine(second), firstLine(first));
});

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

test('editPdf destroys every temporary PDFObject wrapper it creates', { skip }, async () => {
  const { editPdf } = await import(pathToFileURL(WRITER_PATH).href);
  const tracked = [];
  const proto = mupdf.PDFDocument.prototype;
  const origNew = proto._fromPDFObjectNew;
  const origKeep = proto._fromPDFObjectKeep;
  const origTrailer = proto.getTrailer;
  const track = obj => { if (obj && obj !== mupdf.PDFObject.Null) tracked.push(obj); return obj; };
  proto._fromPDFObjectNew = function (...args) { return track(origNew.apply(this, args)); };
  proto._fromPDFObjectKeep = function (...args) { return track(origKeep.apply(this, args)); };
  proto.getTrailer = function (...args) { return track(origTrailer.apply(this, args)); };
  try {
    // 1. PDF with redaction + /Link scrubbing, text edit, added box, rotation, delete, sanitize
    const doc = new mupdf.PDFDocument(makeUnredactedWithLink());
    const blank = doc.addPage([0, 0, 595, 842], 0, doc.newDictionary(), '');
    doc.insertPage(-1, blank);
    const twoPage = doc.saveToBuffer('compress').asUint8Array().slice();
    doc.destroy();

    tracked.length = 0;
    const [r1] = fx.secretRects();
    await editPdf({
      mupdf,
      bytes: twoPage,
      fontCatalogue,
      loadFontBytes,
      operations: {
        redactions: [{ page: 1, rect: r1, mode: 'replace' }],
        textEdits: [{ page: 1, origRect: [72, 130, 140, 145], text: 'Updated', family: 'Arial', sizePt: 11 }],
        addedBoxes: [{ page: 1, rect: [72, 220, 220, 240], text: 'Added note', family: 'Arial', sizePt: 11 }],
        rotations: { 1: 90 },
        deletePages: [2],
        sanitize: true,
      },
    });
    const leakedPdf = tracked.filter(o => o.pointer !== 0);
    assert.equal(leakedPdf.length, 0, `leaked ${leakedPdf.length} PDFObject wrapper(s) on PDF edit`);

    // 2. imageDoc creation path
    tracked.length = 0;
    const png = fs.readFileSync(path.join(ROOT, 'tests/golden/_inputs/image.png'));
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
    await editPdf({
      mupdf,
      imageDoc: { bytes: new Uint8Array(png), widthPx: width, heightPx: height },
      fontCatalogue,
      loadFontBytes,
      operations: { addedBoxes: [{ page: 1, rect: [72, 72, 200, 96], text: 'Scan note', family: 'Arial', sizePt: 12 }] },
    });
    const leakedImg = tracked.filter(o => o.pointer !== 0);
    assert.equal(leakedImg.length, 0, `leaked ${leakedImg.length} PDFObject wrapper(s) on imageDoc edit`);
  } finally {
    proto._fromPDFObjectNew = origNew;
    proto._fromPDFObjectKeep = origKeep;
    proto.getTrailer = origTrailer;
  }
});

test('pdf-editor uses StoryCore.toText, frame fill/stroke, and window.storyLines for wrapped non-Word stories', { skip }, async () => {
  const { editPdf } = await import(pathToFileURL(WRITER_PATH).href);
  const src = makeUnredactedWithLink();
  const captured = {};
  const ctx = vm.createContext({
    URL, Uint8Array, queueMicrotask, state: { pageWidth: 793, pageHeight: 1123, pxPerPt: 96 / 72 },
    assetURL: p => p, PDFHooks: { on() {} },
    document: { baseURI: 'http://localhost/', getElementById: () => null, querySelector: () => null },
    Doc: {
      pageImageRect: async () => null,
      pageSize: async () => ({ width: 793, height: 1123 }),
      bytes: async () => src.buffer.slice(src.byteOffset, src.byteOffset + src.byteLength),
    },
    Worker: class {
      async postMessage({ id, type, bytes, operations }) {
        try {
          if (type === 'write') {
            captured.operations = operations;
            const pdf = await editPdf({ mupdf, bytes: new Uint8Array(bytes), fontCatalogue, loadFontBytes, operations });
            this.onmessage({ data: { id, ok: true, pdfBytes: pdf.buffer } });
          } else {
            this.onmessage({ data: { id, ok: true } });
          }
        } catch (e) { this.onmessage({ data: { id, ok: false, error: e.message } }); }
      }
    },
  });
  ctx.window = ctx;
  for (const script of ['core/geometry.js', 'plugins/text_tool/story-core.js', 'plugins/pdf_editor/pdf-editor.js'])
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'web', script), 'utf8'), ctx);

  const story = ctx.StoryCore.fromText('First line Second line', { fontFamily: 'Arial', sizePt: 11 });
  ctx.utbState = {
    boxes: [{
      id: 'b_story', type: 'harfbuzz', textMode: 'frame', page: 1,
      x: 96, y: 300, w: 160, h: 80, text: '',
      fontFamily: 'Arial', sizePt: 11, story,
      frame: { fill: '#eeeeee', stroke: '#333333', strokeWidth: 1 },
    }],
  };
  ctx.window.storyLines = async () => [
    { text: 'First ', xs: [100, 106, 109, 113, 119, 122], baselineY: 315, sizePt: 11, family: 'Arial', bold: false, italic: false, color: '#000000', underline: false, strikethrough: false },
    { text: 'line', xs: [125, 128, 131, 137], baselineY: 315, sizePt: 11, family: 'Arial', bold: true, italic: false, color: '#cc0000', underline: false, strikethrough: false },
    { text: 'Second line', xs: [100, 107, 113, 119, 125, 131, 137, 140, 143, 146, 152], baselineY: 332, sizePt: 11, family: 'Arial', bold: false, italic: false, color: '#000000', underline: false, strikethrough: false },
  ];

  const out = await ctx.PDFEditor.buildPdfBytes();
  assert.equal(captured.operations.addedBoxes.length, 1);
  assert.equal(captured.operations.addedBoxes[0].fillColor, '#eeeeee');
  assert.equal(captured.operations.addedBoxes[0].strokeColor, '#333333');
  assert.equal(captured.operations.addedBoxes[0].strokeWidthPt, 1);
  assert.equal(captured.operations.addedBoxes[0].lines.length, 3);
  const txt = pageText(out, 0);
  assert.match(txt, /First\s*line/);
  assert.match(txt, /Second line/);
});
