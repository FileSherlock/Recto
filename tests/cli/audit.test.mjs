// tools/cli/ (the audit behind `recto-cli audit`) on redacted PDFs built in
// tests/cli/fixtures.mjs: each way a redaction goes wrong, one done right,
// and the promise that the output never carries what a bar hides.
//
//   node --test "tests/cli/*.test.mjs"

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as fx from './fixtures.mjs';

const { mupdf } = fx;
const hb = await import('../../web/vendor/harfbuzz/index.mjs');
await import('../../web/plugins/webgl_mask/mask-core.js');
const { auditDocument, barContext, countTwoWordPairs } = await import('../../tools/cli/audit.mjs');
const { analyzeDocument, parsePages, producerPath } = await import('../../tools/cli/analyze.mjs');
const { encodedLines } = await import('../../tools/cli/encoded-text.mjs');
const { parseToUnicode } = await import('../../tools/cli/pdf-objects.mjs');
const { readWordlist, loadWordlists } = await import('../../tools/cli/wordlist.mjs');
const { runAudit, runProfile } = await import('../../tools/recto-cli.mjs');

// Two of these are the hidden words; "Mannmuster" has the same letters as one
// of them (so the same width), "Mustermanj" a letter the subset font lacks.
const WORDS = ['Zoe Quax', 'Mustermann', 'Mannmuster', 'Mustermanj', 'Quaxe', 'Basel', 'Dank'];
const audit = bytes => auditDocument({ mupdf, hb, MaskCore: globalThis.MaskCore, bytes, words: WORDS, wordlistNames: ['test'] });
const codes = list => list.map(f => f.code);
const doc = (r, code) => r.result.findings.find(f => f.code === code);

test('A: a box drawn over text leaves the text under it', () => {
  const r = audit(fx.coveredText());
  assert.equal(r.summary.overall, 'critical');
  assert.deepEqual(r.bars.map(b => [b.source, b.risk, b.hiddenText.characters, b.hiddenText.onBar]), [['vector', 'critical', 7, 0], ['vector', 'critical', 10, 0]]);
  for (const b of r.bars) assert.deepEqual(codes(b.findings), ['TEXT_UNDER_BAR']);
  assert.equal(doc(r, 'FONT_SUBSET_RESIDUE'), undefined, 'every letter is still shown');
});

test('A2: dark text printed on a bar is hidden text too', () => {
  const r = audit(fx.blackOnBlack());
  assert.deepEqual(r.bars.map(b => [b.risk, b.hiddenText.characters, b.hiddenText.onBar]), [['critical', 7, 7], ['critical', 10, 10]]);
  assert.equal(r.bars[0].overlayText, null);
  assert.match(r.bars[0].findings[0].detail, /printed on this bar/);
});

test('B: an applied redaction — the width can be measured, the bar fits the words, the subset keeps their letters', () => {
  const r = audit(fx.appliedRedaction());
  const [want1, want2] = fx.secretRects().map(q => q[2] - q[0]);
  assert.equal(r.bars.length, 2);
  for (const [b, want] of [[r.bars[0], want1], [r.bars[1], want2]]) {
    assert.equal(b.hiddenText, null);
    assert.equal(b.measurement.method, 'neighbours');
    assert.ok(Math.abs(b.measurement.widthPt - want) < 0.02, `${b.measurement.widthPt} vs ${want}`);
    assert.equal(b.measurement.edgeOffsetPt, 0, 'MuPDF draws the bar from the first pen position');
    assert.equal(b.line.font.endsWith('+Arial'), true);
    assert.equal(b.fits.tested, WORDS.length);
    assert.equal(b.fits.excludedByAlphabet, 1, 'the subset has no j');
    assert.equal(b.fits.scale, 1);
    assert.deepEqual(codes(b.findings), ['WIDTH_MEASURABLE', 'BAR_FITS_TEXT']);
    assert.equal(b.risk, 'high');
  }
  assert.equal(r.bars[1].measurement.context, 'salutation_name');
  assert.deepEqual(r.bars.map(b => b.fits.fitting), [1, 2]);
  assert.equal(doc(r, 'FONT_SUBSET_RESIDUE').data.characters, fx.RESIDUE);
});

test('R: the original of a mail printed as base64 is reported by pages, size and kind, never by content', () => {
  const r = audit(fx.encodedCopy()), f = doc(r, 'ENCODED_COPY');
  assert.equal(f.severity, 'high');
  assert.deepEqual([f.data.pages, f.data.kind], [[1], 'text']);
  assert.ok(Math.abs(f.data.bytes - fx.ENCODED_MAIL.length) < 0.2 * fx.ENCODED_MAIL.length, `${f.data.bytes} of ${fx.ENCODED_MAIL.length} (the last, short line is not counted)`);
  assert.doesNotMatch(JSON.stringify(r), /quax|Mustermann|example\.org|Ferien|Rm9yb20|RnJvbT/i);
  // a picture: medium; words, a long address line and a table of figures are no code
  let x = 1; const noise = Array.from({ length: 900 }, () => String.fromCharCode((x = (x * 48271) % 2147483647) & 255)).join('');
  assert.deepEqual([doc(audit(fx.encodedCopy({ data: `\xff\xd8\xff\xe0${noise}` })), 'ENCODED_COPY')].map(g => [g.severity, g.data.kind]), [['medium', 'image']]);
  assert.equal(doc(audit(fx.encodedCopy({ data: noise + noise })), 'ENCODED_COPY').data.kind, 'unknown');
  assert.equal(doc(audit(fx.encodedCopy({ data: noise.slice(0, 256) })), 'ENCODED_COPY'), undefined, 'a mail\'s signature copies nothing');
  for (const line of ['DonaudampfschifffahrtsgesellschaftskapitaensmuetzenfabrikantenverbandS1', 'https://www.example.org/a/B7/list?id=12345678&Name=Qwertz12&Seite=9988776655&x=1', '1234567890 1234567890 1234567890 1234567890 1234567890 1234567890'])
    assert.deepEqual(encodedLines([0, 1, 2, 3, 4].flatMap(row => [...line].map((c, i) => ({ c, x: 6 * i, y: 100 + 14 * row, adv: 6, size: 11, horizontal: true, mode: 'fill' })))), [], line);
});

test('S: letters under a bar\'s grey edge are counted; clean paper and a line that runs on are not', () => {
  const r = audit(fx.softEdgedBars()), at = y => r.bars.find(b => Math.abs(b.rect[1] - 0.75 * y) < 3);
  assert.equal(r.bars.filter(b => b.source === 'raster').length, 3);
  assert.deepEqual(at(200).edgeTraces.sides, ['bottom']);
  assert.ok(at(200).edgeTraces.pixels >= 7 && at(200).edgeTraces.pixels <= 14, 'seven dark pixels; the page is drawn a hair wider than its picture');
  assert.equal(at(200).findings.find(f => f.code === 'LETTER_TRACES').severity, at(200).measurement ? 'high' : 'medium');
  for (const y of [100, 300]) { assert.equal(at(y).edgeTraces, undefined); assert.ok(!codes(at(y).findings).includes('LETTER_TRACES')); }
});

test('C: redaction marks never applied', () => {
  const r = audit(fx.markedNotApplied());
  assert.deepEqual(doc(r, 'UNAPPLIED_REDACTION').data, { count: 2, pages: [1] });
  assert.deepEqual(r.bars.map(b => [b.source, b.hiddenText.characters]), [['redact_annotation', 7], ['redact_annotation', 10]]);
});

test('D: a redaction saved as an incremental update keeps the version before it', () => {
  const r = audit(fx.incrementalRedaction());
  assert.equal(r.result.pdf.versions, 2);
  assert.deepEqual(doc(r, 'PRIOR_REVISION_TEXT').data, { versions: 2, characters: 17, pages: [1] });
  assert.ok(doc(r, 'PRIOR_REVISIONS'));
  assert.equal(r.summary.overall, 'critical');
  assert.equal(r.result.findings[0].code, 'PRIOR_REVISION_TEXT', 'worst first');
});

test('E: a scan with burnt-in bars and an OCR layer under them', () => {
  const r = audit(fx.scanWithOcr());
  assert.deepEqual(r.result.pages.kinds, { scan_ocr: 1 });
  assert.equal(r.result.producer.path, 'scan_with_ocr');
  // the two bars touch (2 pt padding, lines 14 pt apart): still two bars, not their bounding box
  assert.equal(r.bars.length, 2);
  for (const b of r.bars) {
    assert.equal(b.source, 'raster');
    assert.equal(b.hiddenText.invisible, b.hiddenText.characters);
    assert.equal(b.fits, null, 'no fit count on scans');
  }
  // the first bar also covers the comma after the name
  assert.deepEqual(r.bars.map(b => b.hiddenText.characters), [8, 10]);
  assert.ok(doc(r, 'OCR_LAYER'));
});

test('F: document properties are named, not quoted', () => {
  const r = audit(fx.withMetadata());
  const m = doc(r, 'METADATA');
  assert.deepEqual(m.data.keys, ['Author', 'Title']);
  assert.doesNotMatch(JSON.stringify(m), /Jane Example/);
});

test('G: a redaction done right raises nothing above low', () => {
  const r = audit(fx.cleanRedaction());
  assert.equal(r.summary.overall, 'low');
  assert.deepEqual(r.result.findings, []);
  for (const b of r.bars) { assert.equal(b.risk, 'low'); assert.equal(b.measurement, null); assert.deepEqual(b.findings, []); }
  assert.deepEqual(r.fixes, []);
});

test('H: a clickable Link /URI annotation left over a bar is critical and never quotes the URI', () => {
  const r = audit(fx.linkOverBar());
  assert.equal(r.summary.overall, 'critical');
  assert.equal(r.bars[0].hiddenText, null);
  assert.deepEqual(r.bars[0].linkUnderBar, { count: 1, uriLength: 27, mailto: true });
  assert.equal(r.bars[0].findings[0].code, 'LINK_UNDER_BAR');
  assert.equal(r.bars[0].findings[0].severity, 'critical');
  assert.doesNotMatch(JSON.stringify(r), /zoe\.quax|example\.org/i);
});

test('I: bold header label picks regular value font; contexts and sameWidthBars; two-word phraseFitting', () => {
  // Build a pool of 2,197 11-letter words from the page's remaining subset letters: 0 single words fit, >20k two-word pairs fit
  const baseLetters = ['s', 'e', 'n', 'd', 'h', 'u', 't', 'r', 'z', 'a', 'i', 'm', 'o'];
  const pool = [];
  for (const a of baseLetters) for (const b of baseLetters) for (const c of baseLetters) pool.push(`${a}${b}it${c}en${a}r${b}e`);
  const bytes = fx.headerAndRepeatedBars();
  const r = auditDocument({ mupdf, hb, MaskCore: globalThis.MaskCore, bytes, words: pool, wordlistNames: ['pool'] });
  assert.equal(r.bars.length, 4);
  const [bOrg, bMail, bRepeat, bProse] = r.bars;

  // Bar 1 («**Von:** ███ EFV;»): prefers regular Arial over Arial-Bold, tags org_member, links to p1_b3
  assert.equal(bOrg.line.font.endsWith('+Arial'), true, `expected regular Arial, got ${bOrg.line.font}`);
  assert.equal(bOrg.measurement.context, 'org_member');
  assert.deepEqual(bOrg.measurement.sameWidthBars, ['p1_b3']);
  assert.equal(bOrg.risk, 'high');

  // Bar 2 («Mail: ███@estv.admin.ch»): email_localpart stays high even if words fit, and skips phraseFitting
  assert.equal(bMail.measurement.context, 'email_localpart');
  assert.equal(bMail.fits.phraseFitting, undefined);
  assert.equal(bMail.risk, 'high');

  // Bar 3 («Kopie an ███ zur Kenntnisnahme.»): links back to p1_b1 via sameWidthBars
  assert.deepEqual(bRepeat.measurement.sameWidthBars, ['p1_b1']);

  // Bar 4 («Wir senden heute ███ dazu.»): 24-char prose span has >500 two-word pairs, so WIDTH_MEASURABLE drops to low
  assert.ok(bProse.fits.phraseFitting > 500, `expected >500 two-word pairs, got ${bProse.fits.phraseFitting}`);
  const wm = bProse.findings.find(f => f.code === 'WIDTH_MEASURABLE');
  assert.equal(wm.severity, 'low');
});

test('barContext and countTwoWordPairs and parseCMap noncharacter filtering', () => {
  assert.equal(barContext('Kontakt: ', '@swica.ch ist zuständig'), 'email_localpart');
  assert.equal(barContext('Sehr geehrte Frau ', ', besten Dank'), 'salutation_name');
  assert.equal(barContext('Von: ', ' EFV; Muster Hans ESTV'), 'org_member');
  assert.equal(barContext('', ' BAG'), 'org_member');
  assert.equal(barContext('Betrag: ', ' CHF netto'), null, 'currency is not an org tag');
  assert.equal(barContext('Firma: ', ' AG Basel'), null, 'legal form is not an org tag');

  const u = Float64Array.from([10, 20, 30, 40]);
  assert.equal(countTwoWordPairs(u, 49, 51), 4, '(10,40),(20,30),(30,20),(40,10)');

  const cmap = '1 begincodespacerange <0000> <FFFF> endcodespacerange 2 beginbfchar <0001> <FFFF> <0041> <0061> endbfchar';
  const m = parseToUnicode(cmap);
  assert.equal(m.get(1), undefined, 'U+FFFF noncharacter dropped');
  assert.equal(m.get(0x41), 'a');
});

test('fixes: one per finding code, worst first', () => {
  const r = audit(fx.incrementalRedaction());
  assert.deepEqual(r.fixes.map(f => f.code), ['PRIOR_REVISION_TEXT', 'WIDTH_MEASURABLE', 'PRIOR_REVISIONS', 'FONT_SUBSET_RESIDUE', 'BAR_FITS_TEXT']);
});

test('German output: same codes and fields, German prose, and null estChars omitted cleanly', async () => {
  const { finding } = await import('../../tools/cli/findings.mjs');
  const r = auditDocument({ mupdf, hb, MaskCore: globalThis.MaskCore, bytes: fx.coveredText(), lang: 'de' });
  assert.equal(r.bars[0].findings[0].code, 'TEXT_UNDER_BAR');
  assert.equal(r.bars[0].findings[0].title, 'Unter dem Balken liegt noch Text');
  for (const l of ['en', 'de']) {
    const wm = finding('WIDTH_MEASURABLE', { method: 'box_edges', widthPt: 216, estChars: null }, { lang: l });
    assert.doesNotMatch(wm.detail, /null/);
  }
});

test('the output never carries what a bar hides', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recto-cli-'));
  try {
    const words = path.join(dir, 'words.txt');
    fs.writeFileSync(words, WORDS.join('\n'));
    for (const [name, make] of Object.entries(fx.FIXTURES)) {
      const file = path.join(dir, `${name}.pdf`);
      fs.writeFileSync(file, make());
      for (const out of [await runAudit(file, { wordlist: words }), await runAudit(file, {}), await runProfile(file, {})]) {
        const text = JSON.stringify(out);
        for (const w of [...fx.SECRETS, 'Zoe', 'Quax', 'zoe.quax', 'eine kurze Stellungnahme', 'Mannmuster', 'Mustermanj'])
          assert.equal(text.includes(w), false, `${name}: "${w}" in the output`);
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('profile: the document side alone', () => {
  const r = analyzeDocument({ mupdf, hb, bytes: fx.appliedRedaction() });
  assert.equal(r.pdf.pages, 1);
  assert.deepEqual(r.pages.kinds, { text: 1 });
  const font = r.fonts.find(f => f.name.endsWith('+Arial'));
  assert.equal(font.subset, true);
  assert.equal(font.subsetEvidence, 'tag');
  assert.equal(font.alphabetVerified, true);
  assert.equal(font.residue, fx.RESIDUE);
});

test('producer path: what the producer strings say, else what the file shows', () => {
  const base = { info: {}, xmp: null, gridShare: 0, gridSamples: 0, kinds: { text: 2 }, pageCount: 2, fonts: [] };
  assert.equal(producerPath(base).path, 'unknown');
  assert.equal(producerPath({ ...base, info: { Producer: 'Microsoft® Word für Microsoft 365' } }).path, 'ms_word_export');
  assert.equal(producerPath({ ...base, fonts: [{ name: 'BCDEEE+Calibri' }, { name: 'BCDFEE+Calibri-Bold' }] }).path, 'ms_word_export');
  assert.equal(producerPath({ ...base, fonts: [{ name: 'CIDFont+F1' }] }).path, 'ms_print_to_pdf');
  assert.equal(producerPath({ ...base, gridShare: 0.97, gridSamples: 400 }).path, 'gdi_printer_600dpi');
  assert.equal(producerPath({ ...base, kinds: { scan_ocr: 2 } }).path, 'scan_with_ocr');
  assert.equal(producerPath({ ...base, info: { Producer: 'LibreOffice 7.6' }, fonts: [{ name: 'CIDFont+F1' }] }).path, 'libreoffice_export', 'the producer string wins');
});

test('parsePages', () => {
  assert.equal(parsePages(null, 9), null);
  assert.deepEqual(parsePages('1-3,7', 9), [1, 2, 3, 7]);
  assert.deepEqual(parsePages('8-', 9), [8, 9]);
  assert.deepEqual(parsePages('5, 2', 9), [2, 5]);
  assert.throws(() => parsePages('x', 9), e => e.code === 'USAGE');
  assert.throws(() => parsePages('12', 9), e => e.code === 'USAGE');
});

test('word lists: comments, hunspell flags and counts dropped; Latin-1 read; capitalised forms added', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recto-cli-'));
  try {
    const a = path.join(dir, 'a.dic');
    fs.writeFileSync(a, '3\nhaus/SN\n# a comment\nstrasse\nZürich\n');
    const b = path.join(dir, 'b.txt');
    fs.writeFileSync(b, Buffer.from('gr\xfcn\n', 'latin1'));
    assert.deepEqual(readWordlist(a), ['haus', 'strasse', 'Zürich']);
    assert.deepEqual(readWordlist(b), ['grün']);
    const wl = loadWordlists([a, b]);
    assert.deepEqual(wl.words.sort(), ['Grün', 'Haus', 'Strasse', 'Zürich', 'grün', 'haus', 'strasse'].sort());
    assert.deepEqual(wl.names, ['a.dic', 'b.txt']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('J/K: modular redactor fingerprinting (Acrobat low bar + Pdftools wspe) and zero-text triage', async () => {
  const { runTriage } = await import('../../tools/recto-cli.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recto-cli-'));
  try {
    const file = path.join(dir, 'acrobat.pdf');
    fs.writeFileSync(file, fx.acrobatLowBarRedaction());
    const r = await runAudit(file, { 'no-wordlist': true, 'no-context': true });
    assert.equal(r.redactor.tool, 'adobe_acrobat');
    assert.equal(r.redactor.label, 'Adobe Acrobat');
    assert.equal(r.redactor.confidence, 'high');
    assert.equal(r.bars.length, 1);
    assert.equal(r.bars[0].vertical.lowBar, true);
    assert.equal(r.bars[0].measurement.edgeOffsetPt, 1);
    assert.equal(r.bars[0].line.before, undefined, '--no-context omits visible text');
    assert.equal(r.bars[0].anchors.left.char, null, '--no-context omits anchor chars');

    const rDe = await runAudit(file, { 'no-wordlist': true, 'no-context': true, lang: 'de' });
    assert.equal(rDe.redactor.tool, 'adobe_acrobat');
    assert.ok(rDe.redactor.evidence.some(e => e.includes('Form-XObject') || e.includes('Grundlinie')), 'German localized evidence');

    const t = await runTriage(file, {});
    assert.equal(t.summary.vulnerable, true);
    assert.equal(t.summary.widthIntact, true);
    assert.equal(t.redactor.tool, 'adobe_acrobat');
    assert.equal(t.counts.cleanWidthMeasurableBars, 1);
    assert.equal(t.counts.lowBars, 1);
    for (const visibleWord of ['Kontakt', ', Basel', 'Grüssen'])
      assert.equal(JSON.stringify(t).includes(visibleWord), false, `triage never quotes visible prose (${visibleWord})`);

    const pdftoolsFile = path.join(dir, 'pdftools.pdf');
    fs.writeFileSync(pdftoolsFile, fx.pdftoolsWspeRedaction());
    const tp = await runTriage(pdftoolsFile, {});
    assert.equal(tp.redactor.tool, 'pdftools_3heights');
    assert.equal(tp.redactor.confidence, 'high');
    assert.equal(tp.summary.widthIntact, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('L: Bates-stamped scan with OCR keeps scan_with_ocr, avoids false PRIOR_REVISION_TEXT, and takes no bar for a measurement', () => {
  const r = audit(fx.batesStampedScanHeaderBars());
  assert.deepEqual(r.result.pages.kinds, { scan_ocr: 1 });
  assert.equal(r.result.producer.path, 'scan_with_ocr');
  assert.ok(doc(r, 'OCR_LAYER'));
  assert.equal(doc(r, 'PRIOR_REVISION_TEXT'), undefined, 'persistent OCR noise char from rev 1 was not removed in rev 2');
  assert.equal(r.bars.length, 3);
  // nothing printed to the bars' right: their length is a remark, no measurement
  for (const b of r.bars.slice(0, 2)) {
    assert.equal(b.measurement, null);
    assert.equal(b.risk, 'low');
    assert.deepEqual(codes(b.findings), ['BAR_LENGTH']);
  }
  assert.equal(r.bars[2].hiddenText.characters, 1);
});

test('M: bold header label at end of line resolves page regular value font instead of bold label subset', () => {
  const r = audit(fx.boldHeaderLineEnd());
  assert.equal(r.bars.length, 1);
  const b = r.bars[0];
  assert.equal(b.line.font.endsWith('+Arial'), true, `expected regular Arial, got ${b.line.font}`);
  assert.equal(b.line.fontFrom, 'page');
  assert.equal(b.measurement.context, 'mail_header');
  assert.equal(b.risk, 'high');
});

test('N: mid-paragraph bar extended to a justified paragraph right margin still leaks exact width; new contexts match', () => {
  const r = audit(fx.justifiedParagraphLineEnd());
  assert.equal(r.bars.length, 1);
  const b = r.bars[0];
  assert.equal(b.anchors.right?.kind, 'margin');
  assert.equal(b.measurement?.method, 'neighbours');
  assert.equal(b.measurement?.context, 'salutation_name');
  assert.equal(b.risk, 'high');

  assert.equal(barContext('From: Jane <', '>'), 'email_address');
  assert.equal(barContext('Contact mailto:', ''), 'email_address');
  assert.equal(barContext('Dear ', ','), 'salutation_name');
  assert.equal(barContext('From: ', ''), 'mail_header');
});

test('O: bars of one length over whole fields, as the fix asks for, raise nothing', () => {
  const r = audit(fx.uniformFieldBars());
  assert.equal(r.bars.length, 3);
  for (const b of r.bars) { assert.equal(b.measurement, null); assert.equal(b.risk, 'low'); assert.deepEqual(codes(b.findings), []); }
  assert.equal(r.summary.overall, 'low');
});

test('P: a tab between a label and the bar is no part of the hidden text', () => {
  const r = audit(fx.tabbedField());
  assert.equal(r.bars.length, 1);
  assert.equal(r.bars[0].measurement, null);
  assert.equal(r.bars[0].fits, null);
  assert.equal(r.bars[0].risk, 'low');
});

test('Q: quotes printed round a scanned bar fix its text at both ends, though the OCR missed them', () => {
  const r = audit(fx.quotedScanBar());
  const [quoted, open, boxed] = r.bars;
  assert.equal(r.bars.length, 3);
  assert.equal(quoted.measurement.method, 'neighbours');
  assert.deepEqual([quoted.anchors.left.kind, quoted.anchors.right.kind], ['ink', 'ink']);
  assert.ok(Math.abs(quoted.measurement.widthPt - 114) <= 1.6, `${quoted.measurement.widthPt} pt`);
  assert.equal(quoted.risk, 'high');
  assert.equal(open.measurement, null, 'a quote on one side only');
  assert.equal(boxed.measurement, null, 'the borders of a table cell are no text');
});
