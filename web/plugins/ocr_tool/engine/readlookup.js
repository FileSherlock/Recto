// Start with exact font lookup. Retry unresolved rows at ±1 or ±2 gray levels because builds
// of the same face can differ slightly. Sample first to avoid spending minutes on scans.
// Keep certified exact lines. Check each line's tol, quant (palette map) and union (pooled
// sets). The page pass combines the highest tolerance and any use of either option. It
// cannot certify a line.
(function (root) {
  'use strict';

  const node = typeof module !== 'undefined' && module.exports;
  const Engine = node ? require('./ocr-engine.js') : root.OCREngine;
  const Blind = node ? require('./blindocr.js') : root.BlindOCR;
  const Lookup = node ? require('./lookup.js') : root.OCRLookup;

  const FEW_GRAYS = 200;                // Plain gray text usually has more levels.
  const MAX_POOLS = 60;                 // Limit cached pools because each takes several MB.
  const REST = [{ tol: 1 }, { tol: 2 }, { tol: 2, union: true }];
  const POOR = 6;                       // Poor means more than one unread item per six letters.
  const SAMPLE = 4;                     // Initial number of poor rows to sample
  const SAMPLE_MS = 10000;              // Sampling budget in ms. At 6000 a busy machine lost EFTA00588907 p1.
  const READS = 12;                     // Stop sampling early at this score.
  const LATE = new Error('the sample is over its time');

  const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
  const lettersIn = lines => sum(lines, L => L.glyphs.length);
  const certified = L => !!L.set && L.clean;
  // Count each failure plus one per unread nonfragment row. Skip wiped rows and unassigned
  // ink without a set.
  const unread = L => Blind.unreadIn([L]);
  const unreadIn = Blind.unreadIn;
  // A font change cannot recover pixels removed during cleanup.
  const isLost = L => L.wiped || (L.unsaid && !L.set);
  const onBand = (L, [top, bot]) => L.top < bot && L.bot > top;
  const say = (L, tol, quant) => { L.tol = tol; L.quant = quant; L.union = !!L.set?.parts; };

  /**
   * readPageAuto(page, library, opts) → { res, pass, report }. Use a page from
   * BlindOCR.whitenColored and an OCRLibrary with index, bundle, setOf, all and unions. res
   * contains lines, objects, spaceAdv and spaceAdvBySet. report comes from lookup.
   *
   * Throw in progress(pass, done, total) to stop. onPass(pass, { lines, objects }, ms,
   * report) receives report only for lookup passes.
   *
   * Reuse carry within one document. Set sampleMs to Infinity for repeatable tests, sample
   * to 0 to try all rows or rest to [] to disable tolerant passes.
   */
  async function readPageAuto(page, library, opts = {}) {
    // Keep original colours for gray and blue text even above 256 colours.
    const seen = page.rgb || !page.shown ? page : { ...page, rgb: page.shown };
    const exact = await readExact(seen, library, opts);
    exact.lines = await readTouching(seen, library, exact, opts);
    for (const L of exact.lines) if (L.tol == null) say(L, 0, !!exact.quant);
    const better = await readTolerant(seen, library, exact.lines, opts);
    const lines = better.size ? mergeSafely(seen, exact, better) : exact.lines;
    for (const L of lines) if (L.tol == null) say(L, 0, !!exact.quant);      // Include rows added by ink accounting.
    const pass = { tol: Math.max(0, ...lines.map(L => L.tol)), quant: lines.some(L => L.quant), union: lines.some(L => L.union), lookup: true };
    // Space advances belong to the font, which may appear in several pools.
    return { res: Blind.shape(lines, exact.objects, L => L.font), pass, report: exact.report };
  }

  // Exact lookup
  async function readExact(page, library, opts) {
    if (library.unions.size >= MAX_POOLS) library.unions.clear();
    const look = async quant => {
      const pass = { tol: 0, quant: !!quant, union: true, lookup: true }, progress = progressOf(opts, pass);
      await pause(progress, page._det?.bands.length ?? 1);
      const t = Date.now();
      const { lines, objects, report } = await Lookup.readPage(library.index, page, {
        quant, sets: name => library.setOf(name), unions: library.unions, progress,
        formFields: true });               // Values may sit 1–2 rows off their labels (EFTA00173953 p1).
      opts.onPass?.(pass, { lines, objects }, Date.now() - t, report);
      return { lines, objects, report, quant };
    };
    const first = await look(page.rgbQuant ?? null);
    if (!maybeMapped(page, first)) return first;
    // Keep the mapped retry only if it certifies more letters.
    const again = await look(Blind.quantMap(page)), sure = lines => lettersIn(lines.filter(certified));
    if (sure(again.lines) <= sure(first.lines)) return first;
    // Keep the first reading of a band unless each certified line survives intact within 1
    // px of its baseline. Replacing the whole page could split a word into two certified
    // fragments.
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

  // Retry unmapped pages with 3–199 levels or the linear producer's gap at 127 and 128
  // between 126 and 129. A resaved glyph can have 129 instead of 128 (Recto startup, p2).
  // Skip pages with more than 256 colours (page.shown holds their RGB). A photo took 24 s
  // (EFTA00244556).
  function maybeMapped(page, { lines, report, quant }) {
    if (quant || page.shown || page.converted || !unreadIn(lines)) return false;
    return (report.levels > 2 && report.levels < FEW_GRAYS) || linearGap(page.gray);
  }

  const linearGap = gray => !gray.includes(127) && !gray.includes(128) && gray.includes(126) && gray.includes(129);

  /** Touching letters such as repeated base64 A's give no isolated sample. Retry at zero
   * tolerance with fonts from certified lines. */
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
  // Check Stop even on pages too short for the engine to pause.
  async function pause(progress, total) {
    if (progress) { progress(0, total); await new Promise(r => setTimeout(r, 0)); }
  }

  // Tolerant passes
  /** Return a Map from each improved band to { lines, worth }. */
  async function readTolerant(page, library, lines, opts) {
    const best = new Map(), rungs = opts.rest ?? REST, det = page._det;
    const rowsOf = band => lines.filter(L => !isLost(L) && onBand(L, band));
    const open = det.bands.filter(b => unreadIn(rowsOf(b)) > 0 && textLike(page, det.mask, b));
    const poor = open.filter(b => unreadIn(rowsOf(b)) * POOR > lettersIn(rowsOf(b)));
    // Retry only when poor rows number at least half the certified lines. Smaller groups
    // showed no gain.
    if (!rungs.length || !poor.length || 2 * poor.length < lines.filter(certified).length) return best;
    if (opts.sample !== 0 && !typeset(page, det.mask)) return best;

    const read = tolerantReader(page, library, opts);
    const sizes = opts.sample === 0 ? null : await sampleSizes(poor, library, read, opts);
    if (sizes && !sizes.size) return best;               // No size qualified.
    let left = open;
    const ask = async (pass, sets) => {
      const got = await read(pass, left, sets);
      for (const b of left) keepBest(best, b, got.filter(L => onBand(L, b)));
      // A line without □ can still have unexplained ink at ±1 that resolves at ±2.
      left = left.filter(b => !best.has(b) || best.get(b).lines.some(L => unread(L) || (L.set && !L.clean)));
    };
    for (const pass of rungs) if (left.length) await ask(pass, sizes ? setsOf(library, sizes) : library.all());
    // If at least half the open bands cleared, try all sizes for headings or stamps.
    if (sizes && left.length && 2 * left.length <= open.length) await ask(rungs[rungs.length - 1], library.all());
    return best;
  }

  function keepBest(best, band, lines) {
    const worth = lettersIn(lines) - unreadIn(lines) + lines.filter(certified).length / 1000;      // Prefer more certified lines on a tie.
    if (lines.some(L => L.set) && worth > (best.get(band)?.worth ?? 0)) best.set(band, { lines, worth });
  }

  /** read(pass, bands, sets, halt) returns lines marked with the tolerance used. */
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

  // Preserve library order to break ties. Unpack only matching sizes.
  const setsOf = (library, sizes) => [...library.bundle.dir].filter(([, d]) => sizes.has(d.sizePx)).map(([name]) => library.setOf(name));

  /**
   * Sample poor rows at ±2 gray levels, trying previous sizes first. Return the successful
   * sizes as a Set.
   *
   * Each unread item costs three letters. A row can lose at most six points. Stop early at
   * 12 points, but accept any positive total with a qualifying size. A size qualifies on a
   * positive row if a line has more than three letters per □.
   *
   * After two consecutive misses sample one row per page. A noisy row can take 3–40 s, so
   * limit sampling time. Exact certificates do not depend on this choice.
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

  // Spread n samples across the list.
  const spread = (list, n) => (list.length <= n ? list : Array.from({ length: n }, (_, k) => list[Math.floor((k + 0.5) * list.length / n)]));

  /** Look for text 6–60 px high with a horizontal span at least twice its height and at least
   * 20% paper outside bars. Bold capitals leave roughly ⅓–½ paper. A solid gray panel took
   * minutes to try (EFTA00162963 p2). */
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

  /** Tell typeset text from scans and pictures before the slow passes. Typeset letters stand
   * on pure white and return with the same pixels. Return false if under 60% of the paper 2–3
   * px beside black ink is pure white, or if under 5% of at least 100 letter-sized shapes
   * repeat. Shorter texts can lack repeats. The 1,103 mostly certified pages among 1,684
   * (seeds 424243 and 70001) had at least 67% and 7%. The rule met 111 pages, none of them
   * helped by a tolerance. White on the whole page says little: 235 of 309 pages without a
   * certified line have over 90%. */
  function typeset(page, mask) {
    const { w, h, gray } = page, n = w * h;
    let beside = 0, white = 0;
    for (let y = 0; y < h; y++) for (let x = 3, i = y * w + 3; x < w - 3; x++, i++) {
      if (gray[i] >= 128 || mask[i]) continue;
      for (const d of [-3, -2, 2, 3]) if (gray[i + d] >= 200 && !mask[i + d]) { beside++; if (gray[i + d] === 255) white++; }
    }
    if (white < 0.6 * beside) return false;

    const seen = new Uint8Array(n), count = new Map(), px = [];
    let shapes = 0;
    for (let s = 0; s < n; s++) {
      if (gray[s] === 255 || seen[s] || mask[s]) continue;
      let x0 = w, x1 = 0, y0 = h, y1 = 0;
      px.length = 0; px.push(s); seen[s] = 1;
      for (let k = 0; k < px.length; k++) {
        const x = px[k] % w, y = (px[k] - x) / w;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
        for (let v = Math.max(0, y - 1); v <= Math.min(h - 1, y + 1); v++) for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 1); u++) {
          const j = v * w + u;
          if (!seen[j] && gray[j] !== 255 && !mask[j]) { seen[j] = 1; px.push(j); }
        }
      }
      const wide = x1 - x0 + 1, high = y1 - y0 + 1;
      if (high < 6 || high > 60 || wide < 3 || wide > 200 || px.length < 20) continue;
      shapes++;
      let key = wide * 64 + high;
      for (const i of px.sort((a, b) => a - b)) key = Math.imul(key ^ ((i / w | 0) - y0) * 211 + i % w - x0, 16777619) ^ gray[i];
      count.set(key, (count.get(key) ?? 0) + 1);
    }
    let again = 0; for (const k of count.values()) if (k > 1) again += k;
    return shapes < 100 || again >= 0.05 * shapes;
  }

  // Assume two lines reuse ink if their baselines differ by under 8 px and glyph advances
  // overlap by more than 1 px.
  function sameInk(L, M) {
    if (Math.abs(L.baseline - M.baseline) >= 8) return false;
    return L.glyphs.some(g => M.glyphs.some(q => Math.min(g.pen + g.adv, q.pen + q.adv) - Math.max(g.pen, q.pen) > 1));
  }

  /** Keep certified lines and reject readings that repeat their ink. To replace open lines
   * with a matched set, keep at least as many letters and reduce the unread count. A band
   * with no matched open line needs only a new reading. */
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

  /** Recheck all ink after merging. In close columns missing ink can invalidate a
   * neighbouring certificate. Retry without replacements within 8 px of affected lines. */
  function mergeSafely(page, { lines, objects }, best) {
    const sure = lines.filter(certified), was = [...lines, ...[...best.values()].flatMap(b => b.lines)].map(L => [L, { ...L }]), left = new Map(best);
    while (left.size) {
      const out = accountAgain(page, merge(lines, left), objects), hurt = sure.filter(L => !L.clean);
      if (!hurt.length) return out;
      // Restore the original line fields before retrying.
      for (const [L, old] of was) { for (const k of Object.keys(L)) if (!(k in old)) delete L[k]; Object.assign(L, old); }
      const near = [...left.keys()].filter(([top, bot]) => hurt.some(L => L.top < bot + 8 && L.bot > top - 8));
      for (const b of near.length ? near : [...left.keys()]) left.delete(b);
    }
    return lines;
  }

  // Sort by baseline, using the row top when no font matched.
  function insert(lines, M) {
    const y = L => (L.set ? L.baseline : L.top), at = lines.findIndex(L => (L.set ? L.baseline : L.top) > y(M));
    lines.splice(at < 0 ? lines.length : at, 0, M);
  }

  /** Recheck removed colours and unexplained ink. A tolerant neighbour cannot clear an
   * earlier objection to an exact line. */
  function accountAgain(page, lines, objects) {
    const doubts = lines.filter(L => L.tol === 0 && L.set && L.unsaid).map(L => ({ L, unsaid: L.unsaid, ink: L.unsaidInk }));
    const read = lines.filter(L => !L.wiped);
    const out = Engine.withAccount(page, Engine.withWiped(read, Engine.wipedRows(page, page._det, read)), objects);
    for (const { L, unsaid, ink } of doubts) if (L.clean) { L.unsaid = unsaid; L.unsaidInk = ink; L.residual += ink; L.clean = false; }
    return out;
  }

  const api = { readPageAuto, merge, textLike, typeset };
  if (node) module.exports = api;
  else root.OCRReadLookup = api;
})(typeof self !== 'undefined' ? self : this);
