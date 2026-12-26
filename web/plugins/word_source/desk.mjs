// desk.mjs — what the page asks of the engine, one message at a time. The
// worker answers through it (worker.mjs), and so does the page itself where
// there is no Worker. It keeps what `look` found, and of each page how its
// paragraphs are set: that is what tells where a line starts and ends.
//
//   { type: 'look', pages: [{ w, h, rows }], lines? }   whose pages are these?
//        → { source, why, detail, writer, plain, margins, share }
//          (plain: the letters stand by the font's own widths, by whom nobody knows)
//        margins.look: how letters stand side by side, { kern, ligatures }
//   { type: 'page', rows, page? }                       one page, recovered
//        → { page, paragraphs, lines, exact } — a row keeps its place among the
//          rows sent (index) and, when it came back letter for letter, pens:
//          [[index in the row's text, x in points]]
//   { type: 'try', row, at, texts, run, page?, index? } what may stand under
//        a line's only bar? row as sent for 'page', index: its place among the
//        rows sent then, at: its first glyph behind the bar, run: the hidden
//        text's face → { slack, offs, filled, far }, points (engine/word-source.mjs,
//        tryBar). A bar with letters on one side only (at: 0, or all of them)
//        has its paragraph for the other: far, 'start' or 'end', says so. Where
//        nothing does, a hidden text has no width: { why } — 'ragged' the lines are
//        not filled, 'last' this one is the paragraph's last, 'short' the black ends
//        before the edge the line would fill, 'tab' the letters beside the bar stand
//        behind a tab or too far from the black (side: left, right or both,
//        even in the middle of a line), 'unproven' too few lines bear it
//        out, 'layout' the writer's rule does not hold for this line. null: no writer
//   { type: 'docx', document }                          → { bytes }
//   Any of them may bring faces, what the page's fonts say of the letters side
//   by side in its rows and texts (WordPages.pairsOf). They are kept and added
//   to: with them a document is also tried as a kerned one.
export function openDesk({ recoverDocument, recoverPage, tryBar, lineEnds, facesFrom, docx }) {
  let found = null;
  const tables = {}, faces = facesFrom(tables);
  const keep = more => { for (const [face, lists] of Object.entries(more)) for (const [list, entries] of Object.entries(lists)) Object.assign((tables[face] ??= {})[list] ??= {}, entries); };
  const set = new Map();                                   // page number → its paragraphs, as lineEnds takes them
  return function answer(m) {
    if (m.faces) keep(m.faces);
    if (m.type === 'look') {
      const d = recoverDocument(m.pages, { lines: m.lines ?? null, faces: Object.keys(tables).length ? faces : null });
      const writer = d.writer ?? d.plain ?? null;
      found = d.source || writer ? { writer, margins: d.margins, faces } : null;
      set.clear();
      return { source: d.source, why: d.why, detail: d.detail, writer, plain: !!d.plain, margins: d.margins ?? null, share: d.share ?? 0 };
    }
    if (m.type === 'page') {
      if (!found) throw new Error('nothing to recover a page by');
      // (by number: a page that was moved since has its letters where the writer had them by now)
      const r = recoverPage(m.rows.map((row, index) => ({ ...row, index })), found), indexOf = q => q.row.index;
      // (what a line's neighbours have to say of it, for 'try')
      if (m.page != null) set.set(m.page, r.paragraphs.map(({ align, left, right, first, rows, kern }) => ({ align, left, right, first, kern,
        rows: rows.map(({ exact, plain, starts, ends, barStart, listStart, blanks, counted, row, hard }, i) => {
          // A short word might be tied to the next by a nonbreaking space.
          // Rely on the inferred break only when the entire next line is
          // one visible, fully placed word with no possible split at a dash.
          const next = rows[i + 1];
          const manual = hard && next?.exact && next.row.whole !== false && !next.row.bars?.length &&
            !/[\s\u2013\u2014-]/.test(next.row.text.trim());
          return { exact, plain, starts, ends, barStart, listStart, blanks, counted, index: row.index, manual };
        }) })));
      return { page: r.page, lines: r.lines, exact: r.exact, paragraphs: r.paragraphs.map(p => ({
        align: p.align, filled: p.filled, left: p.left, right: p.right, first: p.first, label: p.label, tabs: p.tabs, y: p.y, lead: p.lead, gap: p.gap, breaks: p.breaks, known: p.known,
        runs: p.runs.map(({ text, family, bold, italic, sizePt, underline, color, edit, gap, kern, ligature }) => ({ text, family, bold, italic, sizePt, underline, color, edit, gap, ...(kern ? { kern: true } : {}), ...(ligature ? { ligatures: true } : {}) })),
        rows: p.rows.map(q => ({ index: indexOf(q), letters: q.letters, placed: q.placed,
          pens: q.pens ? q.row.glyphs.map(g => [g.was ?? g.i, q.pens.get(g.i)]) : null })) })) };
    }
    if (m.type === 'try') {
      if (!found?.writer) return null;
      const paragraph = set.get(m.page)?.find(p => p.rows.some(r => r.index === m.index)), n = paragraph?.rows.findIndex(r => r.index === m.index);
      const { right = 0 } = paragraph ?? {}, far = !m.at ? 'start' : m.at === m.row.glyphs.length ? 'end' : null;
      const ends = paragraph ? lineEnds([...set.values()].flat(), paragraph, n, found.margins.left) : null;
      // a width needs two places: what the letters do not hold, the paragraph has to
      if (far === 'end' && !ends?.edge) return { why: paragraph?.align !== 'justify' ? 'ragged' : n === paragraph.rows.length - 1 ? 'last' : 'unproven' };
      if (far === 'start' && ends?.start == null) return { why: 'unproven' };
      // (justified: a last or a centred line may be a filled one whose paragraph came back in pieces)
      const { blanks = 1, counted = null, listStart, manual } = paragraph?.rows[n] ?? {};
      // Word can move the last visible letters to account for a space
      // at a wrap. A manual break has no such space. Use the paragraph's
      // decision only with a complete next line and both visible sides.
      const broken = found.writer === 'word' && !far && manual ? 0 : blanks;
      const source = paragraph?.kern ? { ...found, margins: { ...found.margins, look: { kern: true } } } : found;
      const got = tryBar(m.row, m.at, m.texts, source, { run: m.run, right, listStart, start: far === 'start' ? ends.start : null, to: ends?.to ?? null, blanks: broken, counted, justified: !!paragraph && paragraph.align !== 'left' });
      if (got?.offs) return { ...got, far };
      if (got?.why) return got;
      return far ? { why: 'layout' } : null;
    }
    if (m.type === 'docx') return { bytes: docx(m.document) };
    throw new Error(`unknown request: ${m.type}`);
  };
}
