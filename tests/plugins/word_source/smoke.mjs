// The Word document behind a page, in the real app: a PDF with letters where
// Word put them is opened, recognised, laid as Frame text, typed into, taken
// back and written as a Word file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..', '..');
const [document] = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'pages.json'), 'utf8')).documents;

// The fixture's page as a PDF: every letter at its own place, in the standard
// Times faces, and the bars as black rectangles.
function pdfOf(rows) {
  const FACE = { '': 'F1', b: 'F2', i: 'F3' }, hex = c => ({ '\u2019': '92', '\u2018': '91', '\u201c': '93', '\u201d': '94', '\u2022': '95', '\u2013': '96', '\u2014': '97' })[c] ?? c.charCodeAt(0).toString(16).padStart(2, '0');
  const ops = [];
  for (const row of rows) {
    row.at.forEach((i, k) => {
      const [, size, style] = row.runs.findLast(([from]) => from <= k)[1].split('|');
      ops.push(`BT /${FACE[style]} ${size} Tf 1 0 0 1 ${row.x[k]} ${792 - row.y} Tm <${hex(row.text[i])}> Tj ET`);
    });
    for (const [x0, x1] of row.bars || []) ops.push(`${x0} ${792 - row.y - 3} ${x1 - x0} 13 re f`);
  }
  const stream = ops.join('\n'), font = name => `<</Type/Font/Subtype/Type1/BaseFont/${name}/Encoding/WinAnsiEncoding>>`;
  const objects = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R/F2 6 0 R/F3 7 0 R>>>>>>',
    `<</Length ${stream.length}>>stream\n${stream}\nendstream`, font('Times-Roman'), font('Times-Bold'), font('Times-Italic')];
  let out = '%PDF-1.4\n';
  const at = objects.map((o, k) => { const here = out.length; out += `${k + 1} 0 obj\n${o}\nendobj\n`; return here; }), xref = out.length;
  return `${out}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map(a => `${String(a).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
}

export async function exercise(page, doc, note) {
  if (doc.name !== 'vector') return;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'recto-word-')), 'a typed page.pdf'), rows = document.pages[0], was = doc.sha256;
  fs.writeFileSync(file, pdfOf(rows), 'latin1');
  try {
    await (await page.$('#pdf-file')).uploadFile(file);
    await page.waitForFunction(old => state.docHash && state.docHash !== old && window.WordSource?.state.pages.has(1) && !WordSource.state.busy, { timeout: 60000 }, was);
    // the reader comes later with its own lines, and is asked again: wait it out
    if (await page.evaluate(() => !!window.OCRTool)) await page.waitForFunction(() => OCRTool.state.autoDone && WordSource.state.pages.has(1) && !WordSource.state.busy, { timeout: 90000 });
    const result = await page.evaluate(async rows => {
      const px = GEO.docPxPerPt(), { found, pages } = WordSource.state, bar = document.getElementById('word-source-bar'), button = document.getElementById('ws-edit');
      if (found.writer !== 'word' || pages.get(1).exact !== rows.length) throw Error(`found ${found.writer}, ${pages.get(1).exact} of ${rows.length} lines`);
      document.getElementById('toggle-word-source').click();
      if (bar.classList.contains('hidden') || button.disabled || !/36 of 36/.test(document.getElementById('ws-status').textContent)) throw Error('bar: ' + document.getElementById('ws-status').textContent);
      // (one of the two text layers, read and embedded, is off already)
      const hidden = () => utbState.boxes.filter(b => b.page === 1 && ['ocr', 'embedded'].includes(b.type) && document.querySelector(`.utb-group[data-id="${b.id}"]`) && getComputedStyle(document.querySelector(`.utb-group[data-id="${b.id}"]`)).display === 'none').length, before = hidden();
      button.click();
      const frames = utbState.boxes.filter(b => b.type === 'harfbuzz' && b.textMode === 'frame');
      if (frames.length !== 1 || !button.classList.contains('active')) throw Error(`${frames.length} frames`);
      const [box] = frames;
      await WordStory.ready(box);
      await new Promise(r => setTimeout(r, 300));
      // what the PDF writer would write: every letter where Word had it (the
      // height of the PDF's own text is the text tool's estimate, to a pixel)
      const laid = await storyWordLines(box);
      const lines = new Map();
      for (const r of laid) { const y = Math.round(r.baselineY); if (!lines.has(y)) lines.set(y, []); [...r.text].forEach((c, i) => { if (c !== ' ' && c !== '.') lines.get(y).push([c, r.xs[i] / px]); }); }
      const mine = [...lines.values()], own = rows.map(r => r.at.map((i, n) => [r.text[i], r.x[n]]).filter(([c]) => c !== '.'));
      if (mine.length !== own.length) throw Error(`${mine.length} lines, not ${own.length}`);
      let same = 0, letters = 0;
      own.forEach((row, k) => row.forEach(([c, x], n) => { const [d, at] = mine[k][n]; if (c !== d || Math.abs(at - x) > .13) throw Error(`line ${k} "${c}" at ${x}: "${d}" at ${at}`); letters++; if (Math.abs(at - x) < .001) same++; }));
      const baselines = [...lines.keys()];
      baselines.forEach((y, k) => { if (Math.abs(y - rows[k].y * px) > 1.5) throw Error(`line ${k} stands at ${y}, not ${rows[k].y * px}`); });
      // the lines it stands for are not drawn below it, and come back with it gone
      if (hidden() <= before) throw Error('nothing covered');
      // typing goes on as Word would: the paragraph grows, no line leaves the column
      const at = box.story.paragraphs.findIndex(p => p.runs.length === 1 && p.runs[0].text.length > 200);
      box.story = StoryCore.insertText(box.story, { p: at, o: 5 }, 'typed here and never in Word, long enough to push the rest of it down ').story;
      renderBox(box);
      const more = await storyWordLines(box), edge = box.x + box.w;
      if (!more.map(r => r.text).join('').includes('typed here') || more.some(r => r.xs.at(-1) > edge)) throw Error('typed text');
      const bytes = await WordSource.documentBytes();
      if (!(bytes?.length > 5000) || bytes[0] !== 80 || !new TextDecoder().decode(bytes).includes('typed here and never in Word')) throw Error('Word file');
      button.click();
      if (hidden() !== before || utbState.getBox(box.id) || button.classList.contains('active')) throw Error('not taken back');
      utbUndo.undo();
      if (hidden() <= before || !utbState.getBox(box.id)) throw Error(`undo: ${hidden()} hidden, ${before} before, box ${!!utbState.getBox(box.id)}, stack ${JSON.stringify(utbUndo.peek())}`);
      utbUndo.redo();
      document.getElementById('toggle-word-source').click();
      return `Word source: ${same} of ${letters} letters in place, .docx ${bytes.length} B`;
    }, rows);
    note.push(result);
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    // the document the smoke test is at
    await (await page.$('#pdf-file')).uploadFile(path.join(ROOT, doc.source));
    await page.waitForFunction(hash => state.docHash === hash && Doc.info?.pdfFonts && window.document.getElementById('page1')?.naturalWidth > 0, {}, was);
  }
}
