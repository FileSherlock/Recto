// Handle the same requests in worker.mjs and the main-thread fallback.
// Retain the writer, margins and recovered paragraphs for later requests.
// Any request can add font pair data from WordPages.pairsOf to test kerning.
//
// look { pages: [{ w, h, rows }], lines? }
//   Return { source, why, detail, writer, plain, margins, share }.
//   plain means the font advances fit but the writer is unknown.
//   margins.look records kern and ligatures.
//
// page { rows, page? }
//   Return { page, paragraphs, lines, exact }. Preserve each row's index.
//   For exact lines, pens pairs text indices with x coordinates in points.
//
// try { row, at, texts, run, page?, index? }
//   Test one bar. at is the first glyph after the bar. run describes
//   the hidden text's font. Use the same row index as the page request.
//   Return { slack, offs, filled, far } in points. far is start or end
//   when the paragraph supplies the other anchor. Return null without
//   a writer. Otherwise explain missing widths with why.
//     ragged    Lines do not fill the column.
//     last      This is the final paragraph line.
//     short     The bar stops before the expected boundary.
//     tab       A tab or excessive gap invalidates side (left, right, both).
//     unproven  Too few lines support the measurement.
//     layout    The model cannot reproduce this line.
//
// docx { document } returns { bytes }.
export function openDesk({ recoverDocument, recoverPage, tryBar, textPlaces, placesBehind, lineEnds, facesFrom, docx }) {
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
    if (m.type === 'places') return found?.writer && textPlaces ? textPlaces(m.text, found, m.run, m.space) : null;
    if (m.type === 'behind') return found?.writer && placesBehind ? m.texts.map(t => placesBehind(m.row, m.at, t, found, m.run) ?? []) : null;
    if (m.type === 'docx') return { bytes: docx(m.document) };
    throw new Error(`unknown request: ${m.type}`);
  };
}
