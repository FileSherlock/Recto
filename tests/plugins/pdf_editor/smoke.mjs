// pdf_editor + redact_tool end-to-end check in the browser smoke test.

export async function exercise(page, doc, note) {
  if (!await page.$('#pe-save-btn')) return;
  if (doc.name === 'image-png') {
    const output = await page.evaluate(async () => {
      if (!window.RedactTool) return null;
      const { width, height } = await Doc.pageSize(1);
      const mark = RedactTool.addMark(1, { x: width / 2, y: height / 2, w: 50, h: 20 }, 'line_end');
      try { return Array.from(await PDFEditor.buildPdfBytes()); }
      finally { RedactTool.removeMark(mark.id); }
    });
    if (!output) return;
    const { mupdf } = await import('../../cli/fixtures.mjs');
    const { walkPage } = await import('../../../tools/cli/page-walk.mjs');
    const pdf = new mupdf.PDFDocument(Uint8Array.from(output));
    const savedPage = pdf.loadPage(0);
    try {
      const { width, height, fills } = walkPage(mupdf, savedPage);
      const atCentre = fills.some(({ rect, lum }) => rect && lum === 0 &&
        Math.abs(rect[0] - width / 2) < 0.5 && Math.abs(rect[1] - height / 2) < 0.01);
      if (!atCentre) throw new Error('pdf_editor: image mark moved on export');
      note.push('image mark in place');
    } finally { savedPage.destroy(); pdf.destroy(); }
    return;
  }
  if (doc.name !== 'vector') return;

  // a line opened in Edit mode and left as it was is no change, and the page
  // stays where it is; put down, the mode leaves the text layer's switch alone
  const looked = await page.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const layer = () => document.body.classList.contains('hide-embedded-text');
    const top = () => Math.round(document.getElementById('viewer-container').getBoundingClientRect().top);
    const line = utbState.boxes.find(b => b.page === 1 && b.type === 'embedded' && b.text.length > 4);
    if (!line) return null;
    const before = { layer: layer(), top: top() };
    window.PDFEditor.setEditMode(true);
    document.querySelector(`.utb-group[data-id="${line.id}"] .utb-text`).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await wait(100);
    const opened = utbState.editingId === line.id, moved = top() - before.top;
    commitInlineEdit();
    await wait(100);
    const changed = !!document.querySelector(`.utb-group[data-id="${line.id}"][data-pe-edited]`);
    window.PDFEditor.setEditMode(false);
    return { opened, moved, changed, layerKept: layer() === before.layer, tool: state.activeTool };
  });
  if (looked && (!looked.opened || looked.moved || looked.changed || !looked.layerKept || looked.tool))
    throw new Error(`pdf_editor: looking at a line: ${JSON.stringify(looked)}`);

  // a mark on a bar the page already has runs to the line's end in every mode;
  // one on free paper keeps the mode chosen
  const onBar = await page.evaluate(() => {
    const T = window.RedactTool;
    const bar = typeof utbState !== 'undefined' && utbState.boxes.find(b => b.page === 1 && b.type === 'redaction');
    if (!T || !bar) return null;
    const rect = { x: bar.x, y: bar.y, w: bar.w, h: bar.h };
    const before = T.state.mode;
    const modes = ['random', 'replace', 'line_end'].map(m => T.addMark(1, rect, m).mode);
    T.setMode('random');
    T.state.selectedId = T.state.marks[0].id;
    document.getElementById('rt-mode-replace').click();
    const kept = T.state.marks[0].mode;
    const free = T.addMark(1, { x: 5, y: 5, w: 20, h: 10 }, 'random').mode;
    T.clearMarks();
    T.setMode(before);
    return { modes, kept, free };
  });
  if (onBar) {
    if (onBar.modes.some(m => m !== 'line_end') || onBar.kept !== 'line_end' || onBar.free !== 'random')
      throw new Error(`redact_tool: a mark on a bar: ${JSON.stringify(onBar)}`);
    note.push('mark on a bar runs to the line end');
  }

  const check = await page.evaluate(async () => {
    const emb = typeof utbState !== 'undefined'
      ? utbState.boxes.find(b => b.page === 1 && b.type === 'embedded' && b.text.length > 4)
      : null;
    const prevText = emb ? emb.text : null;
    if (emb) emb.text = 'Edited in Recto';

    let mark = null;
    if (window.RedactTool) {
      window.RedactTool.setMode('replace');
      mark = window.RedactTool.addMark(1, { x: 96, y: 215, w: 72, h: 16 }, 'replace');
    }

    const out = await window.PDFEditor.buildPdfBytes({ forceClean: true });
    const header = String.fromCharCode(...out.slice(0, 5));

    // Restore live model so subsequent smoke steps see original vector.pdf
    if (emb) emb.text = prevText;
    if (mark && window.RedactTool) window.RedactTool.clearMarks();
    window.PDFEditor.notifyChange();

    return { bytes: out.byteLength, header };
  });

  if (check.header !== '%PDF-' || check.bytes < 500) {
    throw new Error(`pdf_editor worker returned invalid PDF (${check.header}, ${check.bytes} B)`);
  }
  note.push(`pdf write ${check.bytes} B`);
}
