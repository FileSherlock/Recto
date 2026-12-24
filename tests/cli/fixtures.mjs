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

// L: a scanned page with short burnt-in mail-header bars, an invisible post-redaction
// OCR layer (including 1 OCR noise char already inside bar 3), and a visible 12-char
// Bates number added in an incremental save.
export const batesStampedScanHeaderBars = () => {
  const font = arial();
  const doc = new mupdf.PDFDocument();
  const res = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put('F1', doc.addFont(font));
  res.put('Font', fonts);
  const burnt = [
    [115, 72, 225, 84],   // From: [110 pt tight bar]
    [115, 88, 225, 100],  // To:   [110 pt tight bar] (same width)
    [115, 104, 205, 116], // Cc:   [90 pt bar with 1 persistent OCR noise char]
  ];
  const imgDict = doc.newDictionary();
  imgDict.put('Type', doc.newName('XObject'));
  imgDict.put('Subtype', doc.newName('Image'));
  imgDict.put('Width', doc.newInteger(595));
  imgDict.put('Height', doc.newInteger(842));
  imgDict.put('BitsPerComponent', doc.newInteger(8));
  imgDict.put('ColorSpace', doc.newName('DeviceGray'));
  const px = new Uint8Array(595 * 842).fill(255);
  for (const [x0, y0, x1, y1] of burnt)
    for (let y = y0; y < y1; y++) px.fill(0, y * 595 + x0, y * 595 + x1);
  const xo = doc.newDictionary();
  xo.put('Im0', doc.addRawStream(px, imgDict));
  res.put('XObject', xo);

  const hex = s => [...s].map(c => font.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('');
  const ocrLines = [
    [72, 842 - 82, 'From: '],
    [72, 842 - 98, 'To: '],
    [72, 842 - 114, 'Cc: '],
    [130, 842 - 114, '|'],
    [72, 842 - 142, 'Sehr geehrte Damen und Herren, wir bestätigen den Eingang des Schreibens.'],
    [72, 842 - 158, 'Für Rückfragen stehen wir Ihnen jederzeit gerne schriftlich zur Verfügung.'],
  ];
  const ocrStream = ocrLines.map(([x, y, s]) => `BT 3 Tr /F1 11 Tf 1 0 0 1 ${x} ${y} Tm <${hex(s)}> Tj ET`).join(' ');
  doc.insertPage(-1, doc.addPage(BOX, 0, res, `q 595 0 0 842 0 0 cm /Im0 Do Q ${ocrStream}`));
  const rev1 = save(doc);

  // Revision 2 (incremental): append a visible 12-char Bates footer stamp without removing any text
  const d2 = reopen(rev1);
  const pageObj = d2.findPage(0);
  const stampStream = d2.addStream(` BT 0 Tr /F1 9 Tf 1 0 0 1 480 28 Tm <${hex('BATES0000001')}> Tj ET`);
  const prevContents = pageObj.get('Contents');
  const arr = d2.newArray();
  if (prevContents.isArray()) {
    for (let i = 0; i < prevContents.length; i++) arr.push(prevContents.get(i));
  } else {
    arr.push(prevContents);
  }
  arr.push(stampStream);
  pageObj.put('Contents', arr);
  return save(d2, 'incremental');
};

// M: bold header label («**Von:** ███») at the end of line 1 with nothing to its
// right, while body lines on the page use regular Arial 11 pt.
export const boldHeaderLineEnd = () => {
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
    `/F2 11 Tf <${hex(bold, 'Von: ')}> Tj /F1 11 Tf <${hex(reg, 'Zoe Quax')}> Tj T*`,
    `/F1 11 Tf <${hex(reg, 'Mit freundlichen Grüssen aus Basel und Dank für den Bericht.')}> Tj`,
    'ET',
  ].join(' ');
  doc.insertPage(-1, doc.addPage(BOX, 0, res, stream));
  doc.subsetFonts();
  const d2 = reopen(save(doc));
  const p = d2.loadPage(0);
  const q = p.search('Zoe Quax')[0][0];
  const r = [Math.min(q[0], q[4]), Math.min(q[1], q[3]), Math.max(q[2], q[6]), Math.max(q[5], q[7])];
  p.destroy();
  const out = redact(d2, { boxes: [r] });
  out.subsetFonts();
  return save(out);
};

// N: a justified paragraph whose lines all end at x = 500 pt, with a mid-paragraph
// bar on line 2 extended to x = 500 pt (Line-end mode) while line 3 continues the paragraph.
export const justifiedParagraphLineEnd = () => {
  const reg = arial();
  const doc = new mupdf.PDFDocument();
  const res = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put('F1', doc.addFont(reg));
  res.put('Font', fonts);
  const hex = s => [...s].map(c => reg.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('');
  const widthOf = s => [...s].reduce((sum, c) => sum + reg.advanceGlyph(reg.encodeCharacter(c.codePointAt(0)), 0) * 11, 0);
  const justifiedLine = (yPdf, leftStr, rightStr, targetEnd = 500) => {
    const rx = targetEnd - widthOf(rightStr);
    return `BT /F1 11 Tf 1 0 0 1 72 ${yPdf} Tm <${hex(leftStr)}> Tj 1 0 0 1 ${rx.toFixed(3)} ${yPdf} Tm <${hex(rightStr)}> Tj ET`;
  };
  const prefix2 = 'Wir informieren heute zeitnah unseren zuständigen Abteilungsleiter Herrn ';
  const stream = [
    justifiedLine(760, 'Dieser erste Absatz ist im Blocksatz gesetzt und reicht genau bis zum', 'Rand.'),
    `BT /F1 11 Tf 1 0 0 1 72 746 Tm <${hex(prefix2)}> Tj ET`,
    justifiedLine(732, 'Auch diese dritte Zeile setzt den laufenden Absatz bündig fort bis zum', 'Rand.'),
    justifiedLine(718, 'Ebenso schliesst die vierte Zeile exakt an derselben rechten Kante am', 'Rand.'),
  ].join(' ');
  const barX0 = 72 + widthOf(prefix2);
  const bar = box([barX0, 842 - 746 - 10, 500, 842 - 746 + 2]);
  doc.insertPage(-1, doc.addPage(BOX, 0, res, `${stream} ${bar}`));
  doc.subsetFonts();
  return save(doc);
};

// A page of Arial 11 pt lines [x, y (up), text], with black boxes [x0, y0, x1, y1] (y up).
function linesAndBars(items, bars) {
  const font = arial();
  const doc = new mupdf.PDFDocument();
  const res = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put('F1', doc.addFont(font));
  res.put('Font', fonts);
  const hex = s => [...s].map(c => font.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('');
  const text = items.map(([x, y, s]) => `BT /F1 11 Tf 1 0 0 1 ${x} ${y} Tm <${hex(s)}> Tj ET`).join(' ');
  doc.insertPage(-1, doc.addPage(BOX, 0, res, `${text} ${bars.map(([x0, y0, x1, y1]) => box([x0, 842 - y1, x1, 842 - y0])).join(' ')}`));
  doc.subsetFonts();
  return save(doc);
}
const BODY = [0, 1, 2, 3, 4].map(i => [72, 600 - 14 * i, 'Eine ganz normale Zeile mit genug Text bis fast zum Rand der Seite hin']);

// O: three header fields covered by bars of one length, padded.
export const uniformFieldBars = () => linesAndBars(
  [[72, 760, 'From:'], [72, 740, 'To:'], [72, 720, 'Cc:'], ...BODY],
  [[110, 757, 260, 769], [110, 737, 260, 749], [110, 717, 260, 729]]);

// P: a label, a tab, a covered name, a tab, a town: 14 pt either side of the bar.
export const tabbedField = () => {
  const font = arial();
  const x0 = 72 + [...'Name'].reduce((sum, c) => sum + font.advanceGlyph(font.encodeCharacter(c.codePointAt(0)), 0) * 11, 0) + 14;
  return linesAndBars([[72, 760, 'Name'], [x0 + 75, 760, 'Basel'], ...BODY], [[x0, 757, x0 + 61, 769]]);
};

// Q: a scan with three bars: one between two printed quotes, one with a quote
// on its left only, one in a table cell; the OCR layer has none of the quotes.
export const quotedScanBar = () => {
  const W = 1190, H = 1684, k = 2;                                             // the page at 144 dpi
  const px = new Uint8Array(W * H).fill(255);
  const black = (x0, y0, x1, y1) => { for (let y = y0 * k; y < y1 * k; y++) px.fill(0, y * W + x0 * k, y * W + x1 * k); };
  const shift = dy => (x0, y0, x1, y1) => black(x0, y0 + dy, x1, y1 + dy);
  const [a, b, c] = [shift(100), shift(140), shift(180)];
  const quote = (at, x) => { at(x, 73, x + 1, 77); at(x + 2, 73, x + 3, 77); };
  a(120, 72, 230, 84); quote(a, 115); quote(a, 232);                           // the quotes 114 pt apart
  b(120, 72, 230, 84); quote(b, 115);
  c(120, 72, 230, 84); c(115, 60, 117, 96); c(233, 60, 235, 96);
  return save(makePage({
    render: 3,
    image: doc => {
      const dict = doc.newDictionary();
      for (const [key, name] of [['Type', 'XObject'], ['Subtype', 'Image'], ['ColorSpace', 'DeviceGray']]) dict.put(key, doc.newName(name));
      for (const [key, n] of [['Width', W], ['Height', H], ['BitsPerComponent', 8]]) dict.put(key, doc.newInteger(n));
      return doc.addRawStream(px, dict);
    },
  }));
};

// S: a scan at 96 dpi with three bars whose last row is grey: over clean paper,
// over the tails of four letters, and over a ruled line that runs on outside.
export const softEdgedBars = ({ waver = 0 } = {}) => {
  const W = 793, H = 1123, px = new Uint8Array(W * H).fill(255);
  const bar = (y, under) => {
    for (let r = y; r < y + 18; r++) px.fill(0, r * W + 160, r * W + 360);
    for (let x = 160; x < 360; x++) px[(y + 18) * W + x] = 153 + waver * ((x * 7) % 3 - 1);
    for (const x of under) px[(y + 18) * W + x] = 60;
  };
  bar(100, []); bar(200, [190, 191, 230, 231, 262, 300, 301]); bar(300, []);
  for (let r = 300; r < 340; r++) px[r * W + 250] = Math.min(px[r * W + 250], 70);
  return save(makePage({
    render: 3,
    image: doc => {
      const dict = doc.newDictionary();
      for (const [key, name] of [['Type', 'XObject'], ['Subtype', 'Image'], ['ColorSpace', 'DeviceGray']]) dict.put(key, doc.newName(name));
      for (const [key, n] of [['Width', W], ['Height', H], ['BitsPerComponent', 8]]) dict.put(key, doc.newInteger(n));
      return doc.addRawStream(px, dict);
    },
  }));
};

// R: a reply whose header is redacted and whose original stands below it as
// base64, one letter in every third line lost (as an OCR loses them); `data`
// overrides what is encoded.
export const ENCODED_MAIL = 'From: "Zoe Quax" <zoe.quax@example.org>\r\nTo: Max Mustermann\r\nSubject: Ferien\r\n\r\nIch bin ab Montag wieder im Haus und melde mich dann bei allen, die geschrieben haben.\r\n'.repeat(3);
export const encodedCopy = ({ data = ENCODED_MAIL, before = '> ' } = {}) => {
  const code = Buffer.from(data, 'latin1').toString('base64').match(/.{1,76}/g)
    .map((l, i) => before + (i % 3 === 1 ? l.slice(0, 20) + l.slice(21) : l));
  return linesAndBars([[72, 760, 'From:'], [72, 740, 'Ich bin nicht im Haus.'], ...code.slice(0, 40).map((l, i) => [40, 700 - 14 * i, l])], [[110, 757, 260, 769]]);
};

// Copies a bar leaves behind (found by Astra and Carbon, 2026-12): each page has
// its bar, and the words live on somewhere else in the file.
let coder = null;
const latinText = s => `<${[...s].map(c => (coder ??= arial()).encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('')}>`;
function besideBar({ over = '', props = null, crop = null, after = null, image = null } = {}) {
  const font = arial(), doc = new mupdf.PDFDocument(), res = doc.newDictionary(), fonts = doc.newDictionary();
  fonts.put('F1', doc.addFont(font)); res.put('Font', fonts);
  if (props) { const p = doc.newDictionary(), d = doc.newDictionary(); d.put('ActualText', doc.newString(props)); p.put('MC0', d); res.put('Properties', p); }
  if (image) { const xo = doc.newDictionary(); xo.put('Im0', image(doc)); res.put('XObject', xo); }
  const body = `BT /F1 11 Tf 72 700 Td ${latinText('Kontakt und Zeugnis stehen hier offen im Text der Seite.')} Tj ET`;
  const page = doc.addPage(BOX, 0, res, `${image ? 'q 595 0 0 842 0 0 cm /Im0 Do Q' : body} ${over}`);
  if (crop) { const c = doc.newArray(); for (const v of crop) c.push(doc.newReal(v)); page.put('CropBox', c); }
  doc.insertPage(-1, page);
  doc.subsetFonts();
  after?.(doc);
  return save(doc);
}
const BAR = 'q 0 g 60 734 480 20 re f Q';
const secretAt = (x, y, more = '') => `BT ${more} /F1 11 Tf ${x} ${y} Td ${latinText(`Zeugnis ${SECRETS[0]}`)} Tj ET`;
const scanOf = lines => doc => {
  const src = new mupdf.PDFDocument(makePageOf(lines)), p = src.loadPage(0);
  const pix = p.toPixmap([2, 0, 0, 2, 0, 0], mupdf.ColorSpace.DeviceGray, false, true), img = new mupdf.Image(pix);
  const ref = doc.addImage(img);
  img.destroy(); pix.destroy(); p.destroy(); src.destroy();
  return ref;
};
const makePageOf = over => besideBar({ over });
const onRow = (x, text) => `BT /F1 11 Tf ${x} 740 Td ${latinText(text)} Tj ET`;
const markedRow = [onRow(60, 'Here'), onRow(100, SECRETS[0]), onRow(200, SECRETS[1]), onRow(275, 'End')].join(' ');
export const HIDDEN_COPIES = {
  neighbouringMarks: () => besideBar({ over: markedRow, after: doc => {
    const page = doc.loadPage(0);
    try {
      for (const rect of [[96, 90, 158, 106], [198, 90, 270, 106]]) {
        const mark = page.createAnnotation('Redact');
        try { mark.setRect(rect); } finally { mark.destroy(); }
      }
    } finally { page.destroy(); }
  } }),
  adjacentWhiteOut: () => besideBar({ over: `${markedRow} q 0 g 96 736 104 16 re f 1 g 200 736 70 16 re f Q` }),
  labelledBar: () => besideBar({ over: `${onRow(100, SECRETS[0])} q 0 g 96 736 90 16 re f 1 g ${onRow(100, 'PRIVATE')} Q` }),
  designOnly: () => besideBar({ over: `q 0 g 96 736 90 16 re f 1 g ${onRow(100, 'PRIVATE')} Q` }),
  incrementalWhiteOut: () => {
    const doc = reopen(HIDDEN_COPIES.whiteOut());
    doc.setMetaData('info:Title', 'Fixture');
    return save(doc, 'incremental');
  },
  barOverScan: () => besideBar({ image: scanOf(secretAt(72, 740)), over: BAR }),
  barOverPaper: () => besideBar({ image: scanOf(''), over: BAR }),
  barOverBurntBar: () => besideBar({ image: scanOf('q 0 g 80 737 100 14 re f 200 737 90 14 re f Q'), over: BAR }),
  whiteOut: () => besideBar({ over: `${secretAt(72, 740)} q 1 g 60 734 300 20 re f Q` }),
  whiteOutClippedAway: () => besideBar({ over: `${secretAt(72, 740)} q 60 100 20 20 re W n 1 g 0 0 595 842 re f Q` }),
  whiteUnderText: () => besideBar({ over: `q 1 g 60 734 300 20 re f Q ${secretAt(72, 740)}` }),
  cropped: () => besideBar({ over: `${secretAt(72, 800)} ${BAR}`, crop: [0, 80, 595, 760] }),
  stencilText: () => besideBar({ over: `q ${secretAt(72, 740, '7 Tr')} 0 g 60 734 300 20 re f Q ${BAR}` }),
  stencilOnly: () => besideBar({ over: `q ${secretAt(72, 740, '7 Tr')} 0 g 60 734 300 20 re f Q` }),
  upTheMargin: () => besideBar({ over: `BT /F1 11 Tf 0 1 -1 0 100 500 Tm ${latinText(SECRETS[1])} Tj ET q 0 g 89 492 16 138 re f Q` }),
  frame: () => besideBar({ over: `q 0 G 6 w 60 300 300 200 re S Q ${secretAt(80, 400)}` }),
  replacement: () => besideBar({ props: `Zeugnis ${SECRETS[0]}`, over: `/Span /MC0 BDC BT /F1 11 Tf 72 740 Td ${latinText(' ')} Tj ET EMC ${BAR}` }),
  replacementInline: () => besideBar({ over: `/Span <</ActualText (Zeugnis \\132oe Quax)>> BDC BT /F1 11 Tf 72 740 Td ${latinText(' ')} Tj ET EMC ${BAR}` }),
  replacementSame: () => besideBar({ over: `/Span <</ActualText (Zeugnis)>> BDC BT /F1 11 Tf 72 680 Td ${latinText('Zeugnis')} Tj ET EMC ${BAR}` }),
  bookmark: (title = `Zeugnis ${SECRETS[0]}`, over = BAR) => besideBar({ over, after: doc => {
    const item = doc.newDictionary(), ref = doc.addObject(item), out = doc.newDictionary(), dest = doc.newArray();
    dest.push(doc.findPage(0)); dest.push(doc.newName('Fit'));
    item.put('Title', doc.newString(title)); item.put('Dest', dest);
    out.put('First', ref); out.put('Last', ref); out.put('Count', doc.newInteger(1));
    const o = doc.addObject(out); item.put('Parent', o);
    doc.getTrailer().get('Root').put('Outlines', o);
  } }),
  xmpTitle: (title = `Zeugnis ${SECRETS[0]}`, over = BAR) => besideBar({ over, after: doc => {
    const d = doc.newDictionary(); d.put('Type', doc.newName('Metadata')); d.put('Subtype', doc.newName('XML'));
    doc.getTrailer().get('Root').put('Metadata', doc.addStream(`<x><dc:title><rdf:Alt><rdf:li xml:lang="x-default">${title}</rdf:li></rdf:Alt></dc:title></x>`, d));
  } }),
  evenMargin: (pads = [1.5, 1.5]) => {
    const f = arial(), wide = s => [...s].reduce((n, c) => n + f.advanceGlyph(f.encodeCharacter(c.codePointAt(0)), 0) * 11, 0);
    return besideBar({ over: [['From: ', SECRETS[0], 760], ['To: ', SECRETS[1], 744]].map(([label, name, y], i) =>
      `BT /F1 11 Tf 72 ${y} Td ${latinText(label)} Tj ET q 0 g ${72 + wide(label) - pads[i]} ${y - 2} ${wide(name) + 2 * pads[i]} 12 re f Q`).join(' ') });
  },
  tonerBar: ({ level = 12, x = 200, w = 120, h = 16, photo = false } = {}) => besideBar({ image: doc => {
    const W = 794, H = 1123, pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, W, H], false);
    pix.clear(255);
    const px = pix.getPixels(), stride = pix.getStride();
    if (photo) for (let y = 150; y < 350; y++) for (let i = 100; i < 500; i++) px[y * stride + i] = 60 + (i * 7 + y * 3) % 40;
    for (let y = 200; y < 200 + h; y++) for (let i = x; i < x + w; i++) px[y * stride + i] = level;
    const img = new mupdf.Image(pix), ref = doc.addImage(img);
    img.destroy(); pix.destroy();
    return ref;
  } }),
};

export const FIXTURES = {
  ...HIDDEN_COPIES,
  coveredText, blackOnBlack, appliedRedaction, markedNotApplied,
  incrementalRedaction, scanWithOcr, withMetadata, cleanRedaction,
  linkOverBar, headerAndRepeatedBars, acrobatLowBarRedaction, pdftoolsWspeRedaction,
  batesStampedScanHeaderBars, boldHeaderLineEnd, justifiedParagraphLineEnd,
  uniformFieldBars, tabbedField, quotedScanBar, encodedCopy, softEdgedBars,
};
