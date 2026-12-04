// pdf_editor + redact_tool end-to-end check in the browser smoke test.

export async function exercise(page, doc, note) {
  if (doc.name !== 'vector') return;
  if (!await page.$('#pe-save-btn')) return;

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
