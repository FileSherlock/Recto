// desk.mjs — what the page asks of the engine, one message at a time. The
// worker answers through it (worker.mjs), and so does the page itself where
// there is no Worker; it keeps nothing of the page but what `look` found.
//
//   { type: 'look', pages: [{ w, h, rows }], lines? }   whose pages are these?
//        → { source, why, detail, writer, margins, share }
//   { type: 'page', rows }                              one page, recovered
//        → { page, paragraphs, lines, exact } — a row keeps its place among the
//          rows sent (index) and, when it came back letter for letter, pens:
//          [[index in the row's text, x in points]]
//   { type: 'try', row, at, texts, run, right?, blanks? } what may stand under
//        a line's only bar? row as sent for 'page', at: its first glyph behind
//        the bar, run: the hidden text's face → { slack, offs, filled } or
//        null, points (engine/word-source.mjs, tryBar)
//   { type: 'docx', document }                          → { bytes }
export function openDesk({ recoverDocument, recoverPage, tryBar, docx }) {
  let found = null;
  return function answer(m) {
    if (m.type === 'look') {
      const d = recoverDocument(m.pages, { lines: m.lines ?? null });
      found = d.source ? { writer: d.writer, margins: d.margins } : null;
      return { source: d.source, why: d.why, detail: d.detail, writer: d.writer ?? null, margins: d.margins ?? null, share: d.share ?? 0 };
    }
    if (m.type === 'page') {
      if (!found) throw new Error('nothing to recover a page by');
      const index = new Map(m.rows.map((r, k) => [r.y + '|' + r.glyphs[0]?.x, k])), r = recoverPage(m.rows, found);
      return { page: r.page, lines: r.lines, exact: r.exact, paragraphs: r.paragraphs.map(p => ({
        align: p.align, left: p.left, right: p.right, first: p.first, label: p.label, tabs: p.tabs, y: p.y, lead: p.lead, gap: p.gap, breaks: p.breaks,
        runs: p.runs.map(({ text, family, bold, italic, sizePt, underline, color, edit, gap }) => ({ text, family, bold, italic, sizePt, underline, color, edit, gap })),
        rows: p.rows.map(q => ({ index: index.get(q.row.y + '|' + q.row.glyphs[0].x), letters: q.letters, placed: q.placed,
          pens: q.pens ? q.row.glyphs.map(g => [g.was ?? g.i, q.pens.get(g.i)]) : null })) })) };
    }
    if (m.type === 'try') return found?.writer ? tryBar(m.row, m.at, m.texts, found, { run: m.run, right: m.right, blanks: m.blanks }) : null;
    if (m.type === 'docx') return { bytes: docx(m.document) };
    throw new Error(`unknown request: ${m.type}`);
  };
}
