// word-plan.js — a story as the Word layouts take it, and what they lay as
// the renderer draws it. Pure functions, no DOM: the page loads this file
// before word-story.js, the node tests import it (globalThis.WordPlan).
//
// The layouts are the writers of engine/word-line.mjs — which program's PDF
// the text is to match — and 'distiller', old Word through Adobe's PDF
// printer, which lays one plain style per paragraph.
(function () {
  const SC = globalThis.StoryCore;

  const WRITERS = ['word', 'classic', 'exact', 'word-1200', 'classic-1200',
    'classic-distiller', 'word-printed', 'classic-printed', 'word-printed-1200', 'word-printed-300'];
  const LAYOUTS = [...WRITERS, 'distiller'];
  const isWord = layout => LAYOUTS.includes(layout);

  // What of a run these layouts know: its face, its look, and where it came from.
  const BASIC = new Set(['fontFamily', 'sizePt', 'bold', 'italic', 'color', 'opacity',
    'underline', 'strike', 'leadingOverride', 'autoKern', 'lang', 'seam', 'gap']);
  // Word's own new documents are kerned and use the font's standard ligatures;
  // its layouts do both, old Word through Distiller neither.
  const LIGATURES = new Set(['ot_liga', 'ot_clig']);
  // Letters that join, stack or run from the right are the shaper's business.
  const SHAPED = /[\u0300-\u036f\u0590-\u08ff\u0900-\u0dff\u200c-\u200f\ud800-\udfff\ufb1d-\ufdff\ufe00-\ufe0f\ufe70-\ufefc]/;

  // Why the layout cannot lay this paragraph, or null.
  function refusal(para, layout) {
    const pa = SC.paraOf(para.attrs), old = layout === 'distiller', known = k => BASIC.has(k) || (!old && LIGATURES.has(k));
    if (para.runs.some(r => (old && SC.charOf(r.attrs).autoKern) || Object.keys(r.attrs).some(k => !known(k))))
      return old ? 'Use plain, unkerned text.' : 'Use plain text.';
    if (pa.list !== 'none' || pa.hyphenate || pa.dropLines || pa.wordSpacing !== 100 || pa.letterSpacing)
      return 'Use default spacing without lists, drop caps or hyphenation.';
    if (layout === 'distiller') return para.runs.length > 1 ? 'Use one plain, unkerned style per paragraph.' : null;
    return SHAPED.test(SC.paraText(para)) ? 'This text needs shaping.' : null;
  }

  // The faces a story is set in: [attributes], one of each.
  const faceKey = a => JSON.stringify([a.fontFamily, !!a.bold, !!a.italic]);
  function facesOf(story) {
    const faces = new Map();
    for (const para of story.paragraphs) for (const r of para.runs) { const a = SC.charOf(r.attrs); faces.set(faceKey(a), a); }
    return [...faces.values()];
  }

  // A paragraph for layParagraph. advanceOf(attributes) → the width of a
  // character in ems, by the face itself, with what the face says of letters
  // side by side (shaping.js, wordFace). A character it lacks is drawn by
  // another face: half an em. A story's tab stops count from the paragraph's
  // left edge, Word's from the margin.
  function paragraphOf(para, advanceOf) {
    const pa = SC.paraOf(para.attrs);
    return {
      align: pa.align, known: pa.knownLines, left: pa.leftIndent, right: pa.rightIndent, first: pa.firstIndent,
      tabs: (pa.tabs || []).map(t => ({ at: t.pos + pa.leftIndent, align: t.align || 'left' })),
      runs: para.runs.filter(r => r.text).map(r => {
        const a = SC.charOf(r.attrs), face = advanceOf(a);
        return { text: r.text, family: a.fontFamily, bold: !!a.bold, italic: !!a.italic, sizePt: a.sizePt, advance: face && (c => face(c) ?? .5),
          ...(a.autoKern && face?.kern ? { kern: a.ot_liga ? face.openKern : face.kern } : {}), ...(a.ot_liga && face?.ligature ? { ligature: face.ligature } : {}),
          underline: a.underline !== 'none', color: a.color, ...(a.seam ? { edit: a.seam } : {}), ...(a.gap != null ? { gap: a.gap } : {}) };
      }),
    };
  }

  // The size a printer grid leaves of the one asked for: 11 pt is 92 of 600
  // to the inch, 11.04 pt.
  const writtenSize = (sizePt, dpi) => (dpi ? Math.round(sizePt * dpi / 72) * 72 / dpi : sizePt);

  // The lines as they are drawn: { text, offset, pens, right, wrapped, parts,
  // ligatures }, parts: { from, to, a, sizePt } within the line, one per run on
  // it. wrapped: the last character is the blank or hyphen the line broke at.
  // ligatures: [[from, to]] within the line, letters the font draws as one.
  function linesOf(para, laid, dpi) {
    const text = SC.paraText(para), runs = [];
    let at = 0;
    for (const r of para.runs) if (r.text) runs.push({ from: at, to: at += r.text.length, a: SC.charOf(r.attrs) });
    return laid.lines.map(line => {
      const parts = runs.filter(r => r.from < line.to && r.to > line.from)
        .map(r => ({ from: Math.max(r.from, line.from) - line.from, to: Math.min(r.to, line.to) - line.from, a: r.a, sizePt: writtenSize(r.a.sizePt, dpi) }));
      if (!parts.length) { const { a } = runs.at(-1); parts.push({ from: 0, to: 0, a, sizePt: writtenSize(a.sizePt, dpi) }); }
      return { text: text.slice(line.from, line.to), offset: line.from, pens: line.pens, right: line.right, wrapped: line.wrapped, parts, ligatures: line.ligatures || [] };
    });
  }

  // What a tab leads with: the leader of the first stop beyond where it
  // starts, as often as it fits, ending before the text it leads to (as Word
  // sets its dots). → { text, xs } in points; text '' without one.
  function leaderDots(para, line, part, i, origin, advanceOf) {
    const x0 = line.pens[i], x1 = line.pens[i + 1] ?? line.right;
    const stop = [...(SC.paraOf(para.attrs).tabs || [])].sort((a, b) => a.pos - b.pos).find(t => t.pos > x0 - origin + 1e-6);
    const wide = stop?.leader ? advanceOf(part.a)?.(stop.leader) * part.sizePt : 0, n = wide > 0 ? Math.max(0, Math.floor((x1 - x0) / wide + 1e-6)) : 0;
    return { text: n ? stop.leader.repeat(n) : '', xs: Array.from({ length: n }, (_, k) => x1 - (n - k) * wide) };
  }

  // A line's letters as a PDF takes them: [{ text, xs (points), a, sizePt }],
  // cut where the style changes and at tabs. A thing in the line and the
  // blank it broke at are not text.
  function textRunsOf(para, line, origin, advanceOf) {
    const out = [], last = line.wrapped && line.text.endsWith(' ') ? line.text.length - 1 : line.text.length;
    for (const part of line.parts) {
      if (part.a.gap != null) continue;
      let run = null;
      for (let i = part.from; i < Math.min(part.to, last); i++) {
        const c = line.text[i];
        if (c !== '\t' && c !== SC.LINE_BREAK) {
          if (!run) out.push(run = { text: '', xs: [], a: part.a, sizePt: part.sizePt });
          run.text += c;
          run.xs.push(line.pens[i]);
          continue;
        }
        run = null;
        const dots = c === '\t' && leaderDots(para, line, part, i, origin, advanceOf);
        if (dots.text) out.push({ ...dots, a: part.a, sizePt: part.sizePt });
      }
    }
    return out;
  }

  globalThis.WordPlan = { WRITERS, LAYOUTS, isWord, refusal, faceKey, facesOf, paragraphOf, linesOf, writtenSize, leaderDots, textRunsOf };
})();
