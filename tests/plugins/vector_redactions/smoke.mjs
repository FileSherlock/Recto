// vector_redactions's steps in the browser smoke test (tests/smoke/smoke.mjs).

export async function exercise(page, doc, note) {
  if (doc.name !== 'vector') return;
  const info = await page.evaluate(async () => {
    if (typeof VectorRedactions === 'undefined' || typeof utbState === 'undefined') return null;
    await VectorRedactions.detectPage(1);
    VectorRedactions.yieldSupersededBoxes();
    const reds = utbState.boxes.filter(b => b.page === 1 && b.type === 'redaction');
    // Verify no two redaction boxes stack over the same bar
    let dupes = 0;
    for (let i = 0; i < reds.length; i++) {
      for (let j = i + 1; j < reds.length; j++) {
        if (VectorRedactionsCore.overlapShare(reds[i], reds[j]) > 0.45) dupes++;
      }
    }
    return { count: reds.length, dupes, ran: VectorRedactions.state.donePages.has(1) || VectorRedactions.state.inflightPages.has(1) };
  });
  if (!info) return;
  if (!info.ran) throw new Error('vector_redactions did not look at vector.pdf page 1 (the mask core did not load?)');
  if (info.count < 1) throw new Error('vector_redactions detected 0 bars on vector.pdf page 1');
  if (info.dupes > 0) throw new Error(`vector_redactions left ${info.dupes} stacked duplicate box(es) on vector.pdf`);
  // what the PDF itself says of them, where a reader of it is installed: edges and letters, or nothing — never half
  const said = await page.evaluate(async () => {
    if (typeof RedactionAudit === 'undefined') return null;
    const n = await VectorRedactions.measurePage(1);
    const bars = utbState.boxes.filter(b => b.refineInfo?.source === 'pdf');
    return { n, bars: bars.length, dumb: bars.filter(b => !pdfMeasureWidths(b, ['a', 'n'])?.widths.some(w => w > 0)).length };
  });
  if (said && (said.n > said.bars || said.dumb)) throw new Error(`vector_redactions: ${JSON.stringify(said)}`);
  note.push(`vector bars ${info.count}${said ? `, ${said.bars} measured from the PDF` : ''}`);
}
