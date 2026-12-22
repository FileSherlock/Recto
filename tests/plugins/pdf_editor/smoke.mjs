// pdf_editor + redact_tool end-to-end check in the browser smoke test.

export async function exercise(page, doc, note) {
  if (doc.name !== 'vector') return;
  if (!await page.$('#pe-save-btn')) return;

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
