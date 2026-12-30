// readlookup.js — a page read by the font lookup first, for the app.
//
//   1. THE LOOKUP. The page's fonts are looked up and the page is read with
//      those only, at tolerance 0 (lookup.js). A page that lacks grays may be
//      looked at a second time, through the map of the grays it has. Rows whose
//      letters all touch show no font: they are read with the page's fonts.
//   2. THE TOLERANT RUNGS, for what stays open. Faces of which the library holds
//      another build are a level or two off (Calibri, Cambria, DejaVu): these
//      rungs of blindocr.js read whole pages of them. On a page whose fonts were
//      found a row with a □ or two gains nothing from them, and on a scan they
//      cost minutes for nothing. So a few rows are asked first, of all sets, and
//      the rest only if those read.
//      The exact rungs are not asked: they hold the same sets the index holds,
//      and the lookup itself asks all of a size for the last sign of a row.
//   3. MERGE, row by row. A certified exact line always stays.
//
// EVERY LINE SAYS HOW IT WAS READ: `tol` (0, 1, 2), `quant` (through the page's
// palette map), `union` (with a pool of sets). The page's `pass` is the weakest
// of them and no line's certificate.
(function (root) {
  'use strict';

  const node = typeof module !== 'undefined' && module.exports;
  const Engine = node ? require('./ocr-engine.js') : root.OCREngine;
  const Blind = node ? require('./blindocr.js') : root.BlindOCR;
  const Lookup = node ? require('./lookup.js') : root.OCRLookup;

  const FEW_GRAYS = 200;                // a page of plain gray text shows more levels than this
  const MAX_POOLS = 60;                 // pools of sets kept between pages; each is some MB
  const REST = [{ tol: 1 }, { tol: 2 }, { tol: 2, union: true }];
  const POOR = 6;                       // a row is poor with a □ to six letters or more
  const SAMPLE = 4;                     // so many poor rows are asked first
  const SAMPLE_MS = 10000;              // …and have this long together
  const READS = 12;                     // letters, less three for each □, that show a sample reads
  const LATE = new Error('the sample is over its time');

  // ---- small words about lines ----
  const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
  const lettersIn = lines => sum(lines, L => L.glyphs.length);
  const certified = L => !!L.set && L.clean;
  // what is unread on a line: its □, and one for a row nobody read
  const unread = L => Blind.unreadIn([L]);
  const unreadIn = Blind.unreadIn;
  // a row of colour taken off, or of what the cleanup masked: no rung brings it back
  const isLost = L => L.wiped || (L.unsaid && !L.set);
  const onBand = (L, [top, bot]) => L.top < bot && L.bot > top;
  const say = (L, tol, quant) => { L.tol = tol; L.quant = quant; L.union = !!L.set?.parts; };

  /**
   * readPageAuto(page, library, opts) → { res, pass, report }
   * page: as BlindOCR.whitenColored leaves it. library: OCRLibrary's { index, bundle, setOf, all, unions };
   * a set is unpacked only when a read needs it.
   * opts: { progress(pass, done, total): called before and within every read; what it throws ends the page (Stop),
   *   carry: an object the caller keeps over one document: which sizes read its pages at a tolerance,
   *   onPass(pass, { lines, objects }, ms, report), sampleMs: Infinity for an answer that no clock has a part in,
   *   rest: other tolerant rungs, [] for none, sample: rows asked first, 0 to ask all at once }.
   * res: { lines, objects, spaceAdv, spaceAdvBySet }, as BlindOCR.readPage gives it. report: the lookup's own.
   */
  async function readPageAuto(page, library, opts = {}) {
    // (the colours of a page of more than 256 are its own too: gray and blue words are read through them)
    const seen = page.rgb || !page.shown ? page : { ...page, rgb: page.shown };
    const exact = await readExact(seen, library, opts);
    exact.lines = await readTouching(seen, library, exact, opts);
    for (const L of exact.lines) if (L.tol == null) say(L, 0, !!exact.quant);
    const better = await readTolerant(seen, library, exact.lines, opts);
    const lines = better.size ? mergeSafely(seen, exact, better) : exact.lines;
    for (const L of lines) if (L.tol == null) say(L, 0, !!exact.quant);      // (a row the account of all ink adds)
    const pass = { tol: Math.max(0, ...lines.map(L => L.tol)), quant: lines.some(L => L.quant), union: lines.some(L => L.union), lookup: true };
    // one font is read by several pools: its spaces are the font's, not the pool's
    return { res: Blind.shape(lines, exact.objects, L => L.font), pass, report: exact.report };
  }

  // -------------------------------------------------------- 1. the lookup ----
  async function readExact(page, library, opts) {
    if (library.unions.size >= MAX_POOLS) library.unions.clear();
    const look = async quant => {
      const pass = { tol: 0, quant: !!quant, union: true, lookup: true }, progress = progressOf(opts, pass);
      await pause(progress, page._det?.bands.length ?? 1);
      const t = Date.now();
      const { lines, objects, report } = await Lookup.readPage(library.index, page, {
        quant, sets: name => library.setOf(name), unions: library.unions, progress,
        formFields: true });               // (a form's value a row or two off its label: EFTA00173953 p1)
      opts.onPass?.(pass, { lines, objects }, Date.now() - t, report);
      return { lines, objects, report, quant };
    };
    const first = await look(page.rgbQuant ?? null);
    if (!maybeMapped(page, first)) return first;
    // the map of the grays the page has: the one the app's pixel view rebuilds. Asked where it certifies more letters
    const again = await look(Blind.quantMap(page)), sure = lines => lettersIn(lines.filter(certified));
    if (sure(again.lines) <= sure(first.lines)) return first;
    // Row by row: a row keeps its first look where the second does not have every line it certified, whole. Taken for the page,
    // the second look cost lines that only the first had, and made two certified lines, `T '` and `om s`, of one
    const bands = page._det.bands, over = (L, [top, bot]) => Math.min(L.bot, bot) - Math.max(L.top, top);
    const byBand = lines => { const of = bands.map(() => []); for (const L of lines) of[bands.reduce((a, b, i) => (over(L, b) > over(L, bands[a]) ? i : a), 0)].push(L); return of; };
    const has = (R, L) => R.some(M => certified(M) && Math.abs(M.baseline - L.baseline) <= 1 && L.glyphs.every(g => M.glyphs.some(q => q.ch === g.ch && q.pen === g.pen)));
    const olds = byBand(first.lines), news = byBand(again.lines);
    const lines = bands.flatMap((_, i) => {
      const was = olds[i], now = news[i], better = now.length > 0 && sure(now) >= sure(was) && was.filter(certified).every(L => has(now, L));
      for (const L of better ? now : was) say(L, 0, better);
      return better ? now : was;
    });
    return { ...again, lines: accountAgain(page, lines, again.objects) };
  }

  // Pages that show no colour to tell their map by, though one was used:
  // - reduced to a few grays. A page of more than 256 colours was not: a photograph took 24 s here (EFTA00244556);
  // - of nearly all grays, but without 127 and 128 between 126 and 129. The linear producer leaves them out, and
  //   where its page was drawn upon and saved again a letter of another face has 129 for its 128 (Recto's startup
  //   document, p2). The map moves those two grays only. blindocr.js (observedSets) knows such a page by the same gap.
  function maybeMapped(page, { lines, report, quant }) {
    if (quant || page.shown || page.converted || !unreadIn(lines)) return false;
    return (report.levels > 2 && report.levels < FEW_GRAYS) || linearGap(page.gray);
  }

  const linearGap = gray => !gray.includes(127) && !gray.includes(128) && gray.includes(126) && gray.includes(129);

  /**
   * Rows of touching letters: `AAAArwAA` in Times, a row of A's in base64. No glyph stands free there, so the lookup
   * finds no font and does not read them. They are read, at tolerance 0, with the fonts of the page's certified lines.
   */
  async function readTouching(page, library, { lines, objects, quant }, opts) {
    const det = page._det, fonts = new Set(lines.filter(certified).flatMap(L => L.glyphs.map(g => g.src ?? L.font)));
    const rows = det.bands.filter(b => {
      const its = lines.filter(L => onBand(L, b));
      return its.length && its.every(L => !L.set && !L.fragOnly && !isLost(L)) && textLike(page, det.mask, b);
    });
    if (!fonts.size || !rows.length) return lines;
    const pass = { tol: 0, quant: !!quant, union: false, lookup: true }, progress = progressOf(opts, pass);
    await pause(progress, rows.length);
    const sets = [...library.bundle.dir.keys()].filter(n => fonts.has(n)).map(n => library.setOf(n)), t = Date.now();
    const r = await Blind.readPage({ ...page, _det: { ...det, bands: rows, part: true } }, sets, { tol: 0, quant, progress });
    opts.onPass?.(pass, r, Date.now() - t);
    const best = new Map(); for (const b of rows) keepBest(best, b, r.lines.filter(L => onBand(L, b)));
    return best.size ? accountAgain(page, merge(lines, best), objects) : lines;
  }

  const progressOf = (opts, pass) => opts.progress && ((done, total) => opts.progress(pass, done, total));
  // Before every read: a Stop is seen here, also where the read has too few rows to come to the engine's own pause
  async function pause(progress, total) {
    if (progress) { progress(0, total); await new Promise(r => setTimeout(r, 0)); }
  }

  // -------------------------------------------------- 2. the tolerant rungs ----
  /** → Map(band → { lines, worth }): for each open row that a tolerant rung reads, its best reading */
  async function readTolerant(page, library, lines, opts) {
    const best = new Map(), rungs = opts.rest ?? REST, det = page._det;
    const rowsOf = band => lines.filter(L => !isLost(L) && onBand(L, band));
    const open = det.bands.filter(b => unreadIn(rowsOf(b)) > 0 && textLike(page, det.mask, b));
    const poor = open.filter(b => unreadIn(rowsOf(b)) * POOR > lettersIn(rowsOf(b)));
    // Asked only where such rows are half as many as the lines read whole, or more: on other pages they brought nothing
    if (!rungs.length || !poor.length || 2 * poor.length < lines.filter(certified).length) return best;

    const read = tolerantReader(page, library, opts);
    const sizes = opts.sample === 0 ? null : await sampleSizes(poor, library, read, opts);
    if (sizes && !sizes.size) return best;               // the sample read nothing
    let left = open;
    const ask = async (pass, sets) => {
      const got = await read(pass, left, sets);
      for (const b of left) keepBest(best, b, got.filter(L => onBand(L, b)));
      // (a row without a □ but with ink left over is not done: ±2 certifies some that ±1 leaves so)
      left = left.filter(b => !best.has(b) || best.get(b).lines.some(L => unread(L) || (L.set && !L.clean)));
    };
    for (const pass of rungs) if (left.length) await ask(pass, sizes ? setsOf(library, sizes) : library.all());
    // a heading or a stamp in another size: what is open still, once more, of all sets, if most of the page did read
    if (sizes && left.length && 2 * left.length <= open.length) await ask(rungs[rungs.length - 1], library.all());
    return best;
  }

  function keepBest(best, band, lines) {
    const worth = lettersIn(lines) - unreadIn(lines) + lines.filter(certified).length / 1000;      // (of two alike, the certified one)
    if (lines.some(L => L.set) && worth > (best.get(band)?.worth ?? 0)) best.set(band, { lines, worth });
  }

  /** read(pass, bands, sets, halt): these rows of the page at a tolerance, each line saying so */
  function tolerantReader(page, library, opts) {
    return async (pass, bands, sets, halt) => {
      const progress = progressOf(opts, pass);
      await pause(progress, bands.length);
      const t = Date.now(), part = { ...page, _det: { ...page._det, bands, part: true } };
      const r = await Blind.readPage(part, sets, { tol: pass.tol, union: pass.union, progress, halt });
      opts.onPass?.(pass, r, Date.now() - t);
      for (const L of r.lines) say(L, pass.tol, false);
      return r.lines;
    };
  }

  // the library's sets of these sizes, in its order, which decides ties; only they are unpacked
  const setsOf = (library, sizes) => [...library.bundle.dir].filter(([, d]) => sizes.has(d.sizePx)).map(([name]) => library.setOf(name));

  /**
   * A few of the poor rows at ±2, of all sets → the sizes (Set) that read them; empty if the page does not read.
   *
   * One row after the other: a page that reads shows it after one or two. After two pages of a document that did not,
   * one row is asked of each. A row reads if it has three letters to a □: a scan or another face gives a few letters
   * among many. The sizes that read the document's pages before are asked first.
   *
   * On noise, a JPEG's or a scan's, a row takes 3 to 40 s, so the sample has a time limit. Time, and no count of work,
   * because no certified line hangs on it.
   */
  async function sampleSizes(poor, library, read, opts) {
    const doc = opts.carry ? opts.carry.lookup ??= {} : {}, until = Date.now() + (opts.sampleMs ?? SAMPLE_MS);
    let calls = 0; const halt = () => { if ((++calls & 15) === 0 && Date.now() > until) throw LATE; };
    const known = doc.sizes && setsOf(library, doc.sizes), good = new Set(); let score = 0;
    const askRow = async band => {
      for (const sets of known ? [known, null] : [null]) {
        const lines = await read({ tol: 2 }, [band], sets ?? library.all(), halt), n = lettersIn(lines) - 3 * unreadIn(lines);
        if (n > 0) for (const L of lines) if (L.set && L.glyphs.length > 3 * L.fails.length) good.add(L.set.sizePx);
        if (n > 0 || !sets) { score += Math.max(n, -READS / 2); return; }
      }
    };
    try {
      for (const band of spread(poor, doc.misses > 1 ? 1 : opts.sample ?? SAMPLE)) { await askRow(band); if (score >= READS) break; }
    } catch (e) { if (e !== LATE) throw e; }
    const reads = score > 0 && good.size > 0;
    doc.misses = reads ? 0 : (doc.misses ?? 0) + 1;
    if (reads) doc.sizes = good;
    return reads ? good : new Set();
  }

  // n of a list, evenly over its length
  const spread = (list, n) => (list.length <= n ? list : Array.from({ length: n }, (_, k) => list[Math.floor((k + 0.5) * list.length / n)]));

  /**
   * Does a row look like text? 6 to 60 px high, twice as wide as high, and a fifth of it paper, bars apart.
   * Bold capitals leave a third to a half, a gray panel nothing: one such row kept a tolerant rung busy for
   * minutes (EFTA00162963 p2; the head of a table, EFTA00173953 p9).
   */
  function textLike(page, mask, [top, bot]) {
    const { w, gray } = page, high = bot - top;
    if (high < 6 || high > 60) return false;
    let x0 = w, x1 = -1, paper = 0, bar = 0;
    for (let y = top; y < bot; y++) for (let x = 0, i = y * w; x < w; x++, i++)
      if (gray[i] < 255 && !mask[i]) { if (x < x0) x0 = x; if (x > x1) x1 = x; }
    for (let y = top; y < bot; y++) for (let x = x0, i = y * w + x0; x <= x1; x++, i++)
      if (mask[i] === 2) bar++; else if (gray[i] === 255) paper++;
    return x1 - x0 >= 2 * high && 5 * paper >= (x1 - x0 + 1) * high - bar;
  }

  // ------------------------------------------------------------- 3. merge ----
  // two lines on one row that have a letter's width in common: the same ink
  function sameInk(L, M) {
    if (Math.abs(L.baseline - M.baseline) >= 8) return false;
    return L.glyphs.some(g => M.glyphs.some(q => Math.min(g.pen + g.adv, q.pen + q.adv) - Math.max(g.pen, q.pen) > 1));
  }

  /**
   * The rows' tolerant lines take the place of their open ones. A certified line stays, and a tolerant line
   * over its letters goes: it is the same ink. An exact line with a □ gives way only to as many letters and fewer □.
   */
  function merge(lines, best) {
    let out = [...lines];
    for (const [band, { lines: tolerant }] of best) {
      const its = out.filter(L => !isLost(L) && onBand(L, band)), sure = out.filter(certified);
      const add = tolerant.filter(M => !M.set || !sure.some(L => sameInk(L, M))), read = add.filter(M => M.set);
      if (!read.length) continue;
      const open = its.filter(L => L.set && !L.clean);
      if (open.length && !(lettersIn(read) >= lettersIn(open) && unreadIn(add) < unreadIn(open))) continue;
      const gone = new Set(its.filter(L => !certified(L)));
      out = out.filter(L => !gone.has(L));
      for (const M of add) insert(out, M);
    }
    return out;
  }

  /**
   * merge, and the account of all ink over it. A tolerant reading that costs a certified exact line its certificate is not taken: it left
   * ink out that the row's open lines had, and the account then puts that ink to the line beside it (two close columns).
   */
  function mergeSafely(page, { lines, objects }, best) {
    const sure = lines.filter(certified), was = [...lines, ...[...best.values()].flatMap(b => b.lines)].map(L => [L, { ...L }]), left = new Map(best);
    while (left.size) {
      const out = accountAgain(page, merge(lines, left), objects), hurt = sure.filter(L => !L.clean);
      if (!hurt.length) return out;
      // (the lines as they were, for the next try)
      for (const [L, old] of was) { for (const k of Object.keys(L)) if (!(k in old)) delete L[k]; Object.assign(L, old); }
      const near = [...left.keys()].filter(([top, bot]) => hurt.some(L => L.top < bot + 8 && L.bot > top - 8));
      for (const b of near.length ? near : [...left.keys()]) left.delete(b);
    }
    return lines;
  }

  // a line at its place, from top to bottom: by its baseline, a row nobody read by its top
  function insert(lines, M) {
    const y = L => (L.set ? L.baseline : L.top), at = lines.findIndex(L => (L.set ? L.baseline : L.top) > y(M));
    lines.splice(at < 0 ? lines.length : at, 0, M);
  }

  /**
   * The rows of colour taken off and the account of all ink, asked again with the new lines. What the account had
   * against an exact line stands: a tolerant letter beside it proves nothing for it.
   */
  function accountAgain(page, lines, objects) {
    const doubts = lines.filter(L => L.tol === 0 && L.set && L.unsaid).map(L => ({ L, unsaid: L.unsaid, ink: L.unsaidInk }));
    const read = lines.filter(L => !L.wiped);
    const out = Engine.withAccount(page, Engine.withWiped(read, Engine.wipedRows(page, page._det, read)), objects);
    for (const { L, unsaid, ink } of doubts) if (L.clean) { L.unsaid = unsaid; L.unsaidInk = ink; L.residual += ink; L.clean = false; }
    return out;
  }

  const api = { readPageAuto, merge, textLike };
  if (node) module.exports = api;
  else root.OCRReadLookup = api;
})(typeof self !== 'undefined' ? self : this);
