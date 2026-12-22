// Adapter for the optional layout of newly authored text. The portable
// engine and numeric tables load only when a Word layout is requested.
(function () {
  const SC = globalThis.StoryCore;
  const faces = new Map(), messages = new WeakMap(), pending = new WeakMap();
  const key = a => JSON.stringify([a.fontFamily, a.bold, a.italic]);
  const applied = new WeakSet();
  const enabled = box => ['word', 'distiller'].includes(box?.frame?.layout);
  const active = box => enabled(box) && applied.has(box);
  let engine;

  function face(a) {
    const id = key(a);
    if (!faces.has(id)) {
      const request = { family: a.fontFamily, bold: a.bold, italic: a.italic };
      const entry = {};
      engine ??= import(new URL(assetURL('plugins/text_tool/engine/word-text.mjs'), document.baseURI).href);
      entry.ready = Promise.all([engine, Shaping.wordFace(request)])
        .then(([mod, advance]) => { entry.layout = mod.wordParagraph; entry.advance = advance; })
        .catch(() => { entry.error = true; });
      faces.set(id, entry);
    }
    return faces.get(id);
  }

  function report(box, message, result = null) {
    if (result) applied.add(box);
    else applied.delete(box);
    if (messages.get(box) !== message) {
      messages.set(box, message);
      window.TextPanel?.sync();
    }
    return result;
  }

  const fallback = (box, why) => report(box, 'Using HarfBuzz for this box. ' + why);
  const basic = new Set(['fontFamily', 'sizePt', 'bold', 'italic', 'color', 'opacity',
    'underline', 'strike', 'leadingOverride', 'autoKern', 'lang']);

  function plan(box, pxPerPt) {
    if (!enabled(box)) return null;
    const frame = SC.frameOf(box.frame), fixed = box.textMode === 'frame';
    if (fixed && (frame.columns !== 1 || frame.valign !== 'top'))
      return fallback(box, 'Choose one top-aligned column.');
    const origin = box.x / pxPerPt + (fixed ? frame.insetLeft : 0);
    const width = fixed ? box.w / pxPerPt - frame.insetLeft - frame.insetRight : Infinity;
    const paragraphs = [];
    let previous = null, estimated = false, uncalibrated = false;
    for (const para of box.story.paragraphs) {
      const a = SC.charOf(para.runs[0].attrs), pa = SC.paraOf(para.attrs);
      if (para.runs.length !== 1 || a.autoKern || Object.keys(para.runs[0].attrs).some(k => !basic.has(k)))
        return fallback(box, 'Use one plain, unkerned style per paragraph.');
      if (pa.list !== 'none' || pa.hyphenate || pa.dropLines || pa.wordSpacing !== 100 || pa.letterSpacing)
        return fallback(box, 'Use default spacing without lists, drop caps or hyphenation.');
      const f = face(a);
      if (f.error) return fallback(box, 'Could not load the layout engine or font.');
      if (!f.layout) {
        if (pending.get(box) !== f) {
          pending.set(box, f);
          f.ready.then(() => {
            if (pending.get(box) !== f) return;
            pending.delete(box);
            if (enabled(box) && utbState.getBox(box.id) === box) window.renderBox(box);
          });
        }
        return report(box, 'Loading Word spacing…');
      }
      if (!f.advance) return fallback(box, 'Supply the selected TrueType face and style.');
      const result = f.layout({
        mode: frame.layout, printerJustification: frame.printerJustification,
        family: a.fontFamily, bold: a.bold, italic: a.italic,
        sizePt: a.sizePt, advance: f.advance, text: SC.paraText(para),
        origin: origin + pa.leftIndent, firstIndent: pa.firstIndent, align: pa.align,
        width: width - pa.leftIndent - pa.rightIndent, previous,
      });
      if (result.status !== 'predicted') return fallback(box, result.reason);
      previous = result.previous;
      estimated ||= result.estimated;
      uncalibrated ||= result.uncalibrated;
      paragraphs.push({ a, lines: result.lines, origin: origin + pa.leftIndent });
    }
    const message = frame.layout === 'word'
      ? (estimated ? 'Estimated widths for this font or size.' : 'Word spacing at 600 dpi.')
      : uncalibrated ? 'Approximate spacing. Best with regular 12 pt Times New Roman starting at 72 or 108 pt.'
      : frame.printerJustification && fixed ? 'Classic widths at 1200 dpi. Line breaks are estimated.'
      : 'Classic widths at 1200 dpi. Line endings may differ.';
    return report(box, message, paragraphs);
  }

  function note(box, mode) {
    const hint = mode === 'word' ? 'One unkerned style per paragraph.' : 'Times New Roman, Arial or Courier New, 8 to 14 pt. Best with regular 12 pt Times New Roman at 72 or 108 pt from the left.';
    return 'Experimental · ' + (messages.get(box) || hint);
  }

  async function ready(box) {
    if (enabled(box)) await Promise.all(box.story.paragraphs.map(p => face(SC.charOf(p.runs[0].attrs)).ready));
  }
  window.WordStory = { enabled, active, plan, ready, note };
})();
