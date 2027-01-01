// On text:read, ask a worker whether Word's layout reproduces the page.
// The engine comes from tol0. word-pages.js converts boxes to rows and
// recovered paragraphs back to boxes.
//
// Store precise positions in box.laidCharX for matching lines. Users can
// edit reconstructed paragraphs as Frame text and export changes as DOCX.
// WordSource.fitBar tests whether proposed text preserves the positions
// of the visible letters.
(function () {
  const WP = globalThis.WordPages, $ = id => document.getElementById(id);
  const HOME = 'plugins/word_source/', SAMPLE = 12;       // pages a long document is judged by
  const ws = { seq: 0, name: '', found: null, pages: new Map(), frames: [], busy: false, note: '', looking: null };
  const live = seq => seq === ws.seq;

  // ── the engine ── in its worker, or here where there is none
  const absolute = path => new URL(assetURL(HOME + path), document.baseURI).href;
  const URLS = () => ['desk.mjs', 'engine/word-source.mjs', 'engine/word-docx.mjs'].map(absolute);
  let desk = null, count = 0;
  function engine() {
    return desk ??= new Promise((resolve, reject) => {
      const jobs = new Map(), worker = new Worker(absolute('worker.mjs'), { type: 'module' });
      const fail = e => { reject(e); for (const j of jobs.values()) j.reject(e); jobs.clear(); };
      worker.onerror = e => fail(new Error(e.message || 'the worker did not start'));
      worker.onmessage = ({ data }) => {
        if (data.type === 'ready') return resolve(message => new Promise((ok, no) => { const id = ++count; jobs.set(id, { resolve: ok, reject: no }); worker.postMessage({ id, message }); }));
        if (data.id == null) return fail(new Error(data.error));
        const job = jobs.get(data.id);
        jobs.delete(data.id);
        if (data.error) job?.reject(new Error(data.error)); else job?.resolve(data.result);
      };
      worker.postMessage({ type: 'init', urls: URLS() });
    }).catch(async e => {
      console.warn('Word source: no worker, working on the page —', e?.message || e);
      const [d, source, word] = await Promise.all(URLS().map(u => import(u)));
      const answer = d.openDesk({ ...source, docx: word.docx });
      return async message => answer(message);
    });
  }
  const ask = async message => (await engine())(message);

  // What the page's fonts say of the letters side by side in these rows (or
  // texts, [{ text, run }]), for the worker. Only asked where the plain widths
  // leave lines open: the font files are not small.
  async function facesOf(rows, texts = []) {
    if (typeof Shaping === 'undefined' || !Shaping.wordFace) return null;
    const all = [...WP.textsOf(rows), ...texts], known = new Map();
    for (const { run } of all) { const key = [run.family, run.bold, run.italic].join('|'); if (!known.has(key)) known.set(key, await Shaping.wordFace({ family: run.family, bold: !!run.bold, italic: !!run.italic }).catch(() => null)); }
    return WP.pairsOf(all, run => known.get([run.family, run.bold, run.italic].join('|')));
  }

  // ── looking ──

  // One page as the engine's rows, or null: no text on it (yet).
  async function rowsFor(n) {
    const boxes = utbState.getPageBoxes(n);
    if (!boxes.some(b => b.type === 'ocr' || b.type === 'embedded')) return null;
    const [size, scan] = await Promise.all([Doc.pageSize(n).catch(() => null), Doc.pageImageRect(n).catch(() => null)]);
    const source = size && WP.sourceOf(boxes, { scan: !!scan });
    return source ? WP.rowsOf(boxes, { source, width: size.width, height: size.height, faces: window.OCR_SET_FONTS }) : null;
  }
  const withText = () => [...new Set(utbState.boxes.filter(b => b.type === 'ocr' || b.type === 'embedded').map(b => b.page))].sort((a, b) => a - b);

  const look = () => (ws.looking = lookAll());
  async function lookAll() {
    const seq = ++ws.seq;
    ws.found = null;
    ws.fonts = false;
    ws.pages.clear();
    if (typeof utbState === 'undefined' || !state.numPages) return sync();
    const numbers = withText(), sample = numbers.length <= SAMPLE ? numbers : Array.from({ length: SAMPLE }, (_, k) => numbers[Math.floor(k * numbers.length / SAMPLE)]);
    ws.busy = numbers.length > 0;
    sync();
    try {
      const read = new Map();
      for (const n of sample) { const r = await rowsFor(n); if (!live(seq)) return; if (r?.rows.length) read.set(n, r); }
      if (!read.size) return;
      const pages = [...read.values()].map(({ w, h, rows }) => ({ w, h, rows }));
      let found = await ask({ type: 'look', pages });
      if (!live(seq)) return;
      // A plain-width converter can narrowly beat Word before the font's
      // kerning and ligatures have been measured.
      if (WP.needsFaces(found)) {
        const faces = await facesOf(pages.flatMap(p => p.rows));
        ws.fonts = !!faces;
        if (faces) found = await ask({ type: 'look', pages, faces });
        if (!live(seq)) return;
      }
      ws.found = found;
      sync();
      if (found.source === 'word' || found.plain) for (const n of numbers) { await recover(n, seq, read.get(n)); if (!live(seq)) return; }
      window.PDFHooks?.emit('document:source', { source: found.source, writer: found.plain ? null : WP.WRITER[found.writer] || null, why: found.why || null });
    } catch (e) {
      console.warn('Word source:', e);
      if (live(seq)) ws.note = `Word source: ${e.message}`;
    } finally { if (live(seq)) { ws.busy = false; sync(); } }
  }

  async function recover(n, seq, read = null) {
    read ??= await rowsFor(n);
    if (!live(seq) || !read?.rows.length || read.w !== 816 || read.h !== 1056) return;
    const faces = ws.fonts ? await facesOf(read.rows) : null, page = await ask({ type: 'page', page: n, rows: read.rows, ...(faces ? { faces } : {}) });
    if (!live(seq)) return;
    ws.pages.set(n, { ...page, rows: read.rows.map(({ y }) => ({ y })), refs: read.refs });
    for (const { box, laidCharX } of WP.placesOf(page, read.refs)) {
      if (utbState.getBox(box.id) !== box) continue;
      box.laidCharX = laidCharX;
      window.renderBox?.(box);
    }
    if (n === state.currentPage || ws.pages.size % 25 === 0) sync();
  }

  // ── a bar on a page of Word's ──

  // Which of these texts may stand in a bar's place, blanks and all? Asked by
  // laying the bar's line again with each. left, right: the read boxes beside
  // it, null where the bar opens or closes its line; run: { family, bold,
  // italic, sizePt } of the hidden text; shows: { left, right }, where the hidden
  // text itself shows past the black (rowAround).
  //   → { writer, filled, far, slack, offs, strict, loose } — per text by how much the letter
  //     furthest off is off, page px, + where the text is too wide; it fits up
  //     to the slack. With strict, rounding is already included in it; with loose
  //     it is twice as wide, most open lines of the document not coming back.
  //     null for a text the face has no letters for. far: 'start'
  //     or 'end' where the paragraph stood in for the letters missing on that side.
  //   → { writer, why, side? } when a line end is unknown or a gap rules out
  //     the letters beside the bar, even in the middle of a line (desk.mjs)
  //   With places → per text where its letters stand, if they stand on a printer's grid:
  //     [[each letter …, the end of the last], …], page px, every way the letters before
  //     the bar allow (engine: placesBehind)
  //   → null where that is no line to ask (no writer known, another bar in it, a
  //     letter not read, a line the writer's rule does not hold for)
  async function fitBar(bar, texts, { left, right, run, raster, shows, places }) {
    await ws.looking;
    const seq = ws.seq, read = ws.found?.writer ? await rowsFor(bar.page) : null;
    const where = read && WP.rowAround(read, bar, left, right, !!raster, shows);
    if (raster && (where?.row.whole !== false || ws.found?.writer !== 'word' || ws.found.margins?.place || read.w !== 816 || read.h !== 1056)) return null;
    const at = raster ? await WP.completeCaps(where, raster) : where;
    if (!at || !live(seq)) return null;
    const own = { ...run, family: WP.familyOf(run.family) };
    if (places) return (await ask({ type: 'behind', row: at.row, at: at.at, texts, run: own }))?.map(all => all.map(pens => pens.map(x => x / .75))) ?? null;
    const faces = ws.fonts ? await facesOf([at.row], texts.map(text => ({ text, run: own }))) : null;
    const got = await ask({ type: 'try', page: bar.page, index: at.index, row: at.row, at: at.at, texts, run: own, ...(faces ? { faces } : {}) });
    if (!got || !live(seq)) return null;
    const writer = WP.WRITER[ws.found.plain ? 'plain' : ws.found.writer] || ws.found.writer;
    return got.why ? { writer, ...got } : { writer, filled: got.filled, far: got.far, strict: !!got.strict, loose: !!got.loose, slack: got.slack / .75, offs: got.offs.map(v => (v == null ? null : v / .75)) };
  }

  // Where a text's letters stand on the grid of the printer this document was
  // sent to, in page px (space too: how wide the line's blanks are):
  // { ways: [[0, …, end], …], step }, every way they can. null for any other
  // document (engine: textPlaces).
  async function textPlaces(text, run, space) {
    await ws.looking;
    const seq = ws.seq, got = ws.found?.writer ? await ask({ type: 'places', text, run: { ...run, family: WP.familyOf(run.family) }, space: space * .75 }) : null;
    return got && live(seq) ? { ways: got.ways.map(at => at.map(v => v / .75)), step: got.step / .75 } : null;
  }

  // ── the page as Word text ──

  // Frames the user has not deleted (or has brought back with Redo).
  const framesOf = n => ws.frames.filter(f => f.page === n && utbState.getBox(f.id));
  // The lines a frame stands for are not drawn under it, neither the reader's
  // nor the PDF's own. By a rule, not on the boxes: they stay what they are
  // for everyone who reads them.
  function cover() {
    let style = $('ws-covered');
    if (!style) document.head.appendChild(style = Object.assign(document.createElement('style'), { id: 'ws-covered' }));
    const ids = ws.frames.filter(f => utbState.getBox(f.id)).flatMap(f => WP.coveredBy(utbState.getPageBoxes(f.page), f.rows)).map(b => b.id);
    const rule = ids.length ? `${ids.map(id => `.utb-group[data-id="${id}"]`).join(',')}{display:none}` : '';
    if (style.textContent !== rule) style.textContent = rule;
  }
  // Undo and Redo take frames out and bring them back (the text tool's scripts
  // load after this one, so its stack is watched from the first frame on).
  let watched = false;
  function watchUndo() {
    if (watched || !window.utbUndo) return;
    watched = true;
    window.utbUndo.onChange(() => { cover(); sync(); });
  }
  function edit(n) {
    const page = ws.pages.get(n);
    if (!page) return [];
    watchUndo();
    const boxes = WP.storiesOf(page, ws.found.writer, n, ws.found.margins?.place).flatMap((s, block) => {
      if (s.apart) return [];
      const box = utbState.addBox(new UnifiedTextBox(s.box));
      ws.frames.push({ page: n, id: box.id, block, rows: s.rows.map(k => page.rows[k]) });
      settle(box, s.baselines);
      return [box];
    });
    cover();
    for (const box of boxes) window.renderBox?.(box);
    window.utbUndo?.recordAdd(boxes, 'Word text');
    sync();
    return boxes;
  }
  // Once its faces are there: every paragraph down to where the page has it.
  async function settle(box, baselines) {
    const { story } = box, SC = globalThis.StoryCore;
    await window.WordStory?.ready(box);
    if (utbState.getBox(box.id) !== box || SC.toText(box.story) !== SC.toText(story)) return;     // deleted, or typed into meanwhile
    window.renderBox?.(box);
    const got = window.storyParaBaselines?.(box);
    if (!got?.length) return;
    box.story = WP.fitDown(box.story, got, baselines);
    window.renderBox?.(box);
  }
  function back(n) {
    for (const f of framesOf(n)) window.utbDeleteBox?.(f.id);
    cover();
    sync();
  }

  // ── the Word file ──

  async function documentBytes() {
    const pages = [...ws.pages].sort((a, b) => a[0] - b[0]).filter(([, p]) => p.paragraphs.length).map(([n, p]) => ({ page: p.page,
      // a page being edited goes in as it is edited
      stories: WP.storiesOf(p, ws.found.writer, n, ws.found.margins?.place).map((s, block) => { const f = framesOf(n).find(f => f.block === block); return f ? utbState.getBox(f.id) : s.box; }) }));
    if (!pages.length) return null;
    window.commitStoryEdit?.();
    return (await ask({ type: 'docx', document: WP.docxOf(pages, ws.name.replace(/\.pdf$/i, '')) })).bytes;
  }
  async function save() {
    try {
      const bytes = await documentBytes();
      if (!bytes) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
      a.download = `${ws.name.replace(/\.pdf$/i, '') || 'document'}.docx`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (e) {
      console.warn('Word source:', e);
      ws.note = `The Word file could not be written: ${e.message}`;
      sync();
    }
  }

  // ── the bar ──

  function sync() {
    const n = state.currentPage, page = ws.pages.get(n), frames = framesOf(n), status = $('ws-status'), editButton = $('ws-edit');
    if (status) {
      status.textContent = ws.note || (ws.busy && !ws.found ? 'Looking…' : WP.verdict(ws.found, ws.found?.writer ? WP.tally([...ws.pages.values()], ws.found.writer) : null));
      status.title = status.textContent;
    }
    if (editButton) {
      editButton.disabled = !page?.paragraphs.length;
      editButton.classList.toggle('active', frames.length > 0);
      editButton.title = frames.length ? 'Back to the lines as read' : 'Edit this page as Word text';
    }
    const saveButton = $('ws-save');
    if (saveButton) saveButton.disabled = ws.busy || !ws.pages.size;
    window.setToolUseful?.('toggle-word-source', !!ws.found?.writer || ws.pages.size > 0);
  }

  // ── wiring ── (this script loads after app.js: the bar and its registry are there)
  const button = $('toggle-word-source'), bar = $('word-source-bar');
  if (button && bar) {
    window.registerSubtoolbar?.(button);
    button.addEventListener('click', () => {
      const open = bar.classList.contains('hidden');
      window.openSubtoolbar?.(open ? bar : null, open ? button : null);
      sync();
    });
  }
  $('ws-edit')?.addEventListener('click', () => { const n = state.currentPage; if (framesOf(n).length) back(n); else edit(n); });
  $('ws-save')?.addEventListener('click', save);
  PDFHooks.on('document:opening', e => {
    ws.seq++;
    Object.assign(ws, { name: e?.name || e?.file?.name || '', found: null, frames: [], busy: false, note: '' });
    ws.pages.clear();
    cover();
    sync();
  });
  PDFHooks.on('text:read', () => { ws.note = ''; look(); });
  // The PDF's own text comes page by page, a moment after a page shows.
  let waiting = null;
  PDFHooks.on('page:rendered', () => {
    sync();
    clearTimeout(waiting);
    waiting = setTimeout(async () => {
      const n = state.currentPage;
      if (ws.busy || ws.pages.has(n) || typeof utbState === 'undefined') return;
      if (ws.found?.source === 'word' || ws.found?.plain) { await recover(n, ws.seq).catch(e => console.warn('Word source:', e)); sync(); }
      else if (!ws.found && withText().length) look();
    }, 1500);
  });

  window.WordSource = { look, edit, back, documentBytes, fitBar, textPlaces, state: ws };
})();
