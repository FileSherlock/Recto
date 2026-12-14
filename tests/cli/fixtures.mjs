// fixtures.mjs — redacted PDFs made here with MuPDF, so what lies under every
// bar is known. Each fixture is one A4 page of the same three lines, two words
// of which are redacted one way or another; tests/cli/*.test.mjs check both
// that the audit sees what is wrong and that it never prints the words.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
if (!globalThis.$libmupdf_wasm_Module) globalThis.$libmupdf_wasm_Module = { printErr() {} };
export const mupdf = await import('../../web/vendor/mupdf/mupdf.js');

const BOX = [0, 0, 595, 842];
export const LINES = ['Kontakt: Zoe Quax, Basel', 'Sehr geehrter Herr Mustermann, vielen Dank.', 'Mit freundlichen Grüssen'];
export const SECRETS = ['Zoe Quax', 'Mustermann'];
// the letters only the two words use: what a subset font left as it was gives away
export const RESIDUE = 'QZmx';

const arial = () => new mupdf.Font('Arial', fs.readFileSync(path.join(ROOT, 'web/assets/fonts/arial.ttf')));
const arialBold = () => new mupdf.Font('Arial-Bold', fs.readFileSync(path.join(ROOT, 'web/assets/fonts/arialbd.ttf')));

// The page: LINES in Arial 11 pt (Type0, embedded, subset) from (72, 760) down
// by 14 pt, with `under` drawn before the text and `over` after it; `image`
// (a function of the document → image object) is painted over the whole page
// first, as a scan is.
function makePage({ render = 0, under = '', over = '', image = null } = {}) {
  const font = arial();
  const doc = new mupdf.PDFDocument();
  const res = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put('F1', doc.addFont(font));
  res.put('Font', fonts);
  if (image) { const xo = doc.newDictionary(); xo.put('Im0', image(doc)); res.put('XObject', xo); }
  const hex = s => [...s].map(c => font.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('');
  let text = `BT ${render} Tr /F1 11 Tf 14 TL 72 760 Td `;
  for (const l of LINES) text += `<${hex(l)}> Tj T* `;
  text += 'ET';
  doc.insertPage(-1, doc.addPage(BOX, 0, res, `${image ? 'q 595 0 0 842 0 0 cm /Im0 Do Q ' : ''}${under} ${text} ${over}`));
  doc.subsetFonts();
  return doc;
}

const save = (doc, how = 'compress') => { const b = doc.saveToBuffer(how).asUint8Array().slice(); doc.destroy(); return b; };
const reopen = bytes => new mupdf.PDFDocument(bytes);

// The two words' boxes in MuPDF's page space (top-left origin): [x0, y0, x1, y1].
let rects = null;
export function secretRects() {
  if (rects) return rects;
  const doc = makePage();
  const page = doc.loadPage(0);
  rects = SECRETS.map(w => { const q = page.search(w)[0][0]; return [Math.min(q[0], q[4]), Math.min(q[1], q[3]), Math.max(q[2], q[6]), Math.max(q[5], q[7])]; });
  page.destroy(); doc.destroy();
  return rects;
}

// A filled rectangle in content-stream space (y up) for a page-space box.
const box = ([x0, y0, x1, y1], gray = 0) => `q ${gray} g ${x0} ${842 - y1} ${x1 - x0} ${y1 - y0} re f Q`;

// Redaction marks over `boxes` (default: the two words), applied unless told not to.
function redact(doc, { boxes = secretRects(), apply = true } = {}) {
  const page = doc.loadPage(0);
  for (const r of boxes) page.createAnnotation('Redact').setRect(r);
  if (apply) page.applyRedactions(true, 2, 1, 0);
  page.destroy();
  return doc;
}

// A: black boxes drawn over the words; the words are still there.
export const coveredText = () => save(makePage({ over: secretRects().map(r => box(r)).join(' ') }));

// A2: the boxes first, the words printed on them in black.
export const blackOnBlack = () => save(makePage({ under: secretRects().map(r => box(r)).join(' ') }));

// B: a real redaction (the words removed, bars drawn where they were), the
// bars cut to the words and the subset font left holding their letters.
export const appliedRedaction = () => save(redact(reopen(save(makePage()))));

// C: redaction marks drawn and never applied.
export const markedNotApplied = () => save(redact(reopen(save(makePage())), { apply: false }));

// D: the redaction saved as an incremental update; the version before it, with
// the words, is still in the file.
export const incrementalRedaction = () => save(redact(reopen(save(makePage()))), 'incremental');

// E: a scan — one page-sized image, bars burnt in — under an OCR layer of
// invisible text that still holds the words.
export const scanWithOcr = () => {
  const burnt = secretRects().map(([x0, y0, x1, y1]) => [x0 - 2, y0 - 2, x1 + 2, y1 + 2]);
  const image = doc => {
    const d = doc.newDictionary();
    d.put('Type', doc.newName('XObject'));
    d.put('Subtype', doc.newName('Image'));
    d.put('Width', doc.newInteger(595));
    d.put('Height', doc.newInteger(842));
    d.put('BitsPerComponent', doc.newInteger(8));
    d.put('ColorSpace', doc.newName('DeviceGray'));
    const px = new Uint8Array(595 * 842).fill(255);
    for (const [x0, y0, x1, y1] of burnt)
      for (let y = Math.round(y0); y < Math.round(y1); y++) px.fill(0, y * 595 + Math.round(x0), y * 595 + Math.round(x1));
    return doc.addRawStream(px, d);
  };
  return save(makePage({ render: 3, image }));
};

// F: B with document properties left in.
export const withMetadata = () => {
  const doc = redact(reopen(save(makePage())));
  doc.setMetaData('info:Author', 'Jane Example');
  doc.setMetaData('info:Title', 'Brief');
  return save(doc);
};

// G: done right: the first two lines redacted whole (bars wider than the
// text, nothing left beside them to measure from), the fonts subset again.
export const cleanRedaction = () => {
  const lines = secretRects().map(([, y0, , y1]) => [60, y0 - 1, 540, y1 + 1]);
  const doc = redact(reopen(save(makePage())), { boxes: lines });
  doc.subsetFonts();
  return save(doc);
};

// H: text removed, but a clickable /Link (/URI mailto:) annotation left over the first bar.
export const linkOverBar = () => {
  const doc = redact(reopen(save(makePage())));
  const pageObj = doc.findPage(0);
  const [x0, y0, x1, y1] = secretRects()[0];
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
  pageObj.put('Annots', annots);
  return save(doc);
};

// I: bold header label («**Von:** ███ EFV; ███@estv.admin.ch») + repeated bar of equal width,
// plus a 22-char prose clause redacted on line 3.
export const headerAndRepeatedBars = () => {
  const reg = arial(), bold = arialBold();
  const doc = new mupdf.PDFDocument();
  const res = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put('F1', doc.addFont(reg));
  fonts.put('F2', doc.addFont(bold));
  res.put('Font', fonts);
  const hex = (f, s) => [...s].map(c => f.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('');
  const stream = [
    'BT 14 TL 72 760 Td',
    `/F2 11 Tf <${hex(bold, 'Von: ')}> Tj /F1 11 Tf <${hex(reg, 'Zoe Quax EFV; Mail: zoe.quax@estv.admin.ch')}> Tj T*`,
    `/F1 11 Tf <${hex(reg, 'Kopie an Zoe Quax zur Kenntnisnahme.')}> Tj T*`,
    `/F1 11 Tf <${hex(reg, 'Wir senden heute eine kurze Stellungnahme dazu.')}> Tj`,
    'ET',
  ].join(' ');
  doc.insertPage(-1, doc.addPage(BOX, 0, res, stream));
  doc.subsetFonts();
  const d2 = reopen(save(doc));
  const p = d2.loadPage(0);
  const quadBox = q => [Math.min(q[0], q[4]), Math.min(q[1], q[3]), Math.max(q[2], q[6]), Math.max(q[5], q[7])];
  const boxes = [
    ...p.search('Zoe Quax').map(h => quadBox(h[0])),
    ...p.search('zoe.quax').map(h => quadBox(h[0])),
    ...p.search('eine kurze Stellungnahme').map(h => quadBox(h[0])),
  ];
  p.destroy();
  const out = redact(d2, { boxes });
  out.subsetFonts();
  return save(out);
};

// J: Adobe Acrobat's exact Form-XObject signature ("0 TL", BBox padded by -0.5,
// negated Matrix, inner +0.5 cm, and page Do shifted -1 pt in X and -1 pt in Y
// producing Acrobat's distinctive low redaction bar), with metadata stripped.
export const acrobatLowBarRedaction = () => {
  const font = arial();
  const doc = new mupdf.PDFDocument();
  const res = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put('F1', doc.addFont(font));
  res.put('Font', fonts);
  const hex = s => [...s].map(c => font.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('');
  const [x0, y0, x1, y1] = secretRects()[0];
  const w = x1 - x0, h = y1 - y0;
  const pdfY = 842 - y1;
  const bx0 = x0 - 0.5, by0 = pdfY - 0.5;
  const fmDict = doc.newDictionary();
  fmDict.put('Type', doc.newName('XObject'));
  fmDict.put('Subtype', doc.newName('Form'));
  fmDict.put('FormType', doc.newInteger(1));
  const bbox = doc.newArray();
  for (const v of [bx0, by0, x1 + 0.5, pdfY + h + 0.5]) bbox.push(doc.newReal(v));
  fmDict.put('BBox', bbox);
  const mat = doc.newArray();
  for (const v of [1, 0, 0, 1, -bx0, -by0]) mat.push(doc.newReal(v));
  fmDict.put('Matrix', mat);
  fmDict.put('Resources', doc.newDictionary());
  const fmBody = new TextEncoder().encode(`0 TL\nq\n0 g\nq 1 0 0 1 ${x0} ${pdfY} cm\n0 0 m\n${w} 0 l\n${w} ${h} l\n0 ${h} l\n0 0 l\nf\nQ\nQ\n`);
  const xo = doc.newDictionary();
  xo.put('Fm0', doc.addRawStream(fmBody, fmDict));
  res.put('XObject', xo);

  // Line 1 has "Zoe Quax" excised using exact negative TJ compensation; /Fm0 is placed at (bx0 - 1, by0 - 1).
  const advThous = Math.round((w / 11) * 1000 * 1000) / 1000;
  const text = `BT /F1 11 Tf 14 TL 72 760 Td [<${hex('Kontakt: ')}> -${advThous} <${hex(', Basel')}>] TJ T* <${hex(LINES[2])}> Tj ET`;
  const doFm0 = `q 1 0 0 1 ${bx0 - 1} ${by0 - 1} cm /Fm0 Do Q`;
  doc.insertPage(-1, doc.addPage(BOX, 0, res, `${text} ${doFm0}`));
  doc.subsetFonts();
  return save(doc);
};

// K: Pdftools / 3-Heights Security Shell Form-XObject signature (wspe_X0 with
// 2.5 mm = 7.09 pt padded BBox and `1 1 1 RG 0 0 0 rg x y w h re f` body),
// with metadata stripped.
export const pdftoolsWspeRedaction = () => {
  const font = arial();
  const doc = new mupdf.PDFDocument();
  const res = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put('F1', doc.addFont(font));
  res.put('Font', fonts);
  const hex = s => [...s].map(c => font.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('');
  const [x0, y0, x1, y1] = secretRects()[0];
  const w = x1 - x0, h = y1 - y0;
  const pdfY = 842 - y1;
  const pad = 7.087;
  const fmDict = doc.newDictionary();
  fmDict.put('Type', doc.newName('XObject'));
  fmDict.put('Subtype', doc.newName('Form'));
  const bbox = doc.newArray();
  for (const v of [x0 - pad, pdfY - pad, x1 + pad, pdfY + h + pad]) bbox.push(doc.newReal(v));
  fmDict.put('BBox', bbox);
  fmDict.put('Resources', doc.newDictionary());
  const fmBody = new TextEncoder().encode(`1 1 1 RG 0 0 0 rg ${x0} ${pdfY} ${w} ${h} re f\n`);
  const xo = doc.newDictionary();
  xo.put('wspe_X0', doc.addRawStream(fmBody, fmDict));
  res.put('XObject', xo);

  const advThous = Math.round((w / 11) * 1000 * 1000) / 1000;
  const text = `BT /F1 11 Tf 14 TL 72 760 Td [<${hex('Kontakt: ')}> -${advThous} <${hex(', Basel')}>] TJ T* <${hex(LINES[2])}> Tj ET`;
  doc.insertPage(-1, doc.addPage(BOX, 0, res, `${text} q /wspe_X0 Do Q`));
  doc.subsetFonts();
  return save(doc);
};

export const FIXTURES = {
  coveredText, blackOnBlack, appliedRedaction, markedNotApplied,
  incrementalRedaction, scanWithOcr, withMetadata, cleanRedaction,
  linkOverBar, headerAndRepeatedBars, acrobatLowBarRedaction, pdftoolsWspeRedaction,
};
