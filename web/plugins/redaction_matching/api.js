/* redaction_matching — candidate names against redaction bars, by measured
   width in the bar's own face.

   Which names fit a bar, the reading each bar is labelled with, and the panel
   that lists the selected bar's fits and holds its formats (the pill editor),
   its filter and the name lists. What fits and why: guide/plugins/redaction-matching/README.md.

   A `scripts_before_viewer` entry: it runs after the core (state.js defines
   `state` and `els`) and before pdf-viewer.js, with the panel's markup
   already parsed — so at load it sees only the core and its own markup, and
   every other plugin is reached at call time, behind a guard. No IIFE: its
   top-level functions are globals, and Recto calls some of them by name
   (createNewRedaction, calculateWidthsForRedaction, calculateAllWidths,
   selectRedaction, updateAllMatchesView, renderCandidates,
   syncNameSettingsUI): keep those names and signatures. Every other plugin's
   globals share the page, hence the distinctive names (`rm…` for the panel). */

// ── The engine ──────────────────────────────────────────────
//
// The matcher itself is Rust, compiled to WebAssembly: engine.wasm in this
// folder, built from engine/ by tools/build-engine.mjs. It holds the name
// lists and every rule — which names a format writes, whose edges a bar has,
// what fits it, how the readings rank, what a bar is labelled with. This
// script is its host: it owns the page (text_tool's boxes, the panel, the
// measuring and the pixel tests, which are other plugins' and asynchronous)
// and asks the engine by name, `rm('fit_range', …)`.
//
// The boxes are the host's objects, changed by every other plugin without a
// word, so the engine keeps none of them. A question is about one bar, whose
// view goes with it (rmBarView: what the matcher reads of a box, no more);
// whatever else the answer needs — the other bars of its page, the letters on
// its row, the document's bars — the engine *pulls* while it works (rmPull),
// and only what it needs. So every answer is about the page as it is now.
// Many questions asked in one go, with nothing between them that could change
// the page, are one look at it (rmLook): what is pulled is pulled once.
//
// The wire: a request is JSON, `{ f, a, ppp, look, me }` (the look it belongs
// to, and the bar's place on its page where that is known); beside it go the doubles that
// would be too many to spell (a bar's widths, one per candidate name), which
// the arguments name by [offset, length]. An answer is JSON. A number that
// JSON cannot say crosses as 'NaN', 'Infinity', '-Infinity' or '-0' (rmNum /
// rmNumOf): `JSON.stringify(NaN)` is null, and null is "not there".
// engine/src/abi.rs is the other end.
//
// The engine is fetched like the lists (assetURL: its URL carries its hash)
// and is there a moment after this script ran. Until then nothing is asked:
// the panel is drawn and the lists' names are read once it is
// (rmEngineReady), and what Recto calls before that waits for it or does what
// needs no matcher (a bar is selected; a list's file is kept for the plugins
// that read it). Should it fall over, a new one is started (rmEngineRestart).
const rmEngine = { x: null, error: null, defs: null, module: null, restarts: 0, coming: null };
const rmText = { enc: typeof TextEncoder === 'function' ? new TextEncoder() : null, dec: typeof TextDecoder === 'function' ? new TextDecoder() : null };

// Half a surrogate pair in a string — a letter a PDF's font map names by one
// half, a reader's letter cut out of a pair, a name pasted broken — is written
// by JSON.stringify as an escape (\ud83d) that a reader of Unicode strings
// refuses, and with it the whole question. It crosses as U+FFFD, which is what
// every UTF-8 the page writes makes of it (TextEncoder): no letter, no digit,
// no space, one unit long, as the half was. (`\\` first: a backslash the text
// itself holds is not the start of such an escape.)
const rmWire = text => (text.includes('\\ud') || text.includes('\\uD')
  ? text.replace(/\\(?:\\|u[dD][89a-fA-F][0-9a-fA-F]{2})/g, m => (m.length === 2 ? m : '\\ufffd')) : text);

/** Ask the engine. `nums`: the doubles beside the request, as one array or
 *  as the pieces of one (`rmPieces`). (An address is read with `>>> 0`: past 2 GiB the engine hands it over
 *  negative. And 0 is no address: the engine has no room left, and a new one
 *  is started.) */
function rm(f, a, nums = null) {
  const x = rmEngine.x;
  if (!x) throw new Error(`[redaction_matching] the matching engine is not loaded${rmEngine.error ? ` (${rmEngine.error})` : ' yet'}`);
  const { look, box } = rmCtx, me = look.id && box ? look.placeOf(box) : undefined;
  const text = rmWire(JSON.stringify({ f, a: a ?? null, ppp: rmNum(+rmPxPerPt()), look: look.id || undefined, me }));
  const cap = text.length * 3;                     // UTF-8 of a UTF-16 unit is three bytes at most
  const n = nums ? nums.length : 0;
  const req = x.rm_alloc(cap) >>> 0, at = n ? x.rm_alloc(n * 8) >>> 0 : 0;
  if (!req || (n && !at)) {
    rmEngineRestart();
    throw new Error(`[redaction_matching] ${f}: the engine has no room left for the question`);
  }
  const { written } = rmText.enc.encodeInto(text, new Uint8Array(x.memory.buffer, req, cap));
  if (n) {
    const room = new Float64Array(x.memory.buffer, at, n);
    if (nums.parts) for (const [part, from] of nums.parts) room.set(part, from);
    else room.set(nums);
  }
  rmPull.failed = null;
  let out;
  try {
    out = x.rm_call(req, written, at, n) >>> 0;
  } catch (e) {
    // A trap: the engine says why if it can, and is then started afresh —
    // a trap gives back neither the stack it stood on nor what it had taken.
    let why = '';
    try {
      const p = x.rm_panic() >>> 0, len = p ? new DataView(x.memory.buffer).getUint32(p, true) : 0;
      why = rmText.dec.decode(new Uint8Array(x.memory.buffer, p + 4, len));
    } catch { /* it cannot say */ }
    rmPull.failed = null;
    rmEngineRestart();
    throw new Error(`[redaction_matching] ${f} failed in the engine: ${why || e.message}`);
  }
  // What the page could not tell the engine while it worked: the answer is
  // made of half a page, and is none. The question fails as it would have
  // where the page is read directly — with the page's own error.
  const failed = rmPull.failed;
  rmPull.failed = null;
  if (failed || !out) rmLookAgain();               // (nothing of a page that could not be read is kept for the next question)
  if (!out || failed?.restart) {
    rmEngineRestart();
    throw failed?.error || new Error(`[redaction_matching] ${f}: the engine has no room left to answer`);
  }
  x.rm_free(req, cap);
  if (n) x.rm_free(at, n * 8);
  const len = new DataView(x.memory.buffer).getUint32(out, true);
  const answer = failed ? null : JSON.parse(rmText.dec.decode(new Uint8Array(x.memory.buffer, out + 4, len)));
  x.rm_free(out, len + 4);
  if (failed) throw failed.error;
  if (answer.err !== undefined) {
    rmLookAgain();
    throw new Error(`[redaction_matching] ${f}: ${answer.err}`);
  }
  return answer.ok;
}

// A number for the wire, and back: what JSON cannot say goes as a word — no
// number, the infinities, and the zero that is negative (JSON.stringify
// writes it 0, and `(-0).toFixed(2)` is "-0.00").
const rmNum = v => (Number.isFinite(v) ? (v === 0 && 1 / v < 0 ? '-0' : v) : Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity');
const rmNumOf = v => (typeof v === 'string' ? Number(v) : v);
// … of what a box holds: `undefined` where it holds nothing (left off the wire).
const rmOpt = v => (v == null ? undefined : rmNum(+v));

/** Doubles to go beside a request: `d.f[i] = v` for a value, `d.miss(i)`
 *  where the host has none — a NaN no arithmetic makes (num::ABSENT_BITS), so
 *  the engine tells "not measured" from a width that is not a number. */
function rmDoubles(n) {
  const f = new Float64Array(n), u = new Uint32Array(f.buffer);
  return { f, miss(i) { u[2 * i] = 0x0a55; u[2 * i + 1] = 0x7ff80000; } };
}

/** Doubles that lie in several arrays, to go beside a request as one:
 *  `add(part)` → where it begins, as the arguments name it ([offset, length]). */
function rmPieces() {
  const all = { length: 0, parts: [], add(part) { const at = [all.length, part.length]; all.parts.push([part, all.length]); all.length += part.length; return at; } };
  return all;
}
/** A double as it is from one array to another — by its bits where it is no
 *  number: a copy by value may lose which NaN it was, and "not there" is one. */
function rmCopyDouble(from, i, to, j) {
  const v = from[i];
  if (v === v) { to[j] = v; return; }
  const a = new Uint32Array(from.buffer, from.byteOffset + i * 8, 2), b = new Uint32Array(to.buffer, to.byteOffset + j * 8, 2);
  b[0] = a[0]; b[1] = a[1];
}
const RM_MISS = (() => { const d = rmDoubles(1); d.miss(0); return new Uint32Array(d.f.buffer); })();
/** Has a slot of such an array no value? */
const rmMissing = (f, i) => {
  if (f[i] === f[i]) return false;
  const u = new Uint32Array(f.buffer, f.byteOffset + i * 8, 2);
  return u[0] === RM_MISS[0] && u[1] === RM_MISS[1];
};

const rmPxPerPt = () => ((typeof GEO !== 'undefined' && typeof GEO.docPxPerPt === 'function') ? GEO.docPxPerPt() : 96 / 72);

// What text_tool's Letter case does to a name, as the engine names it: '' |
// 'all' | 'first' | 'last' (utbApplyCase: anything truthy that is not "all" or
// "first" capitalises the last word; without text_tool, all of it).
const rmCaseOf = box => {
  const m = box?.uppercase;
  if (!m) return '';
  if (typeof utbApplyCase !== 'function') return 'all';
  return m === true || m === 'all' ? 'all' : m === 'first' ? 'first' : 'last';
};

// A page is told to the engine as a token; the host alone compares pages. The
// tokens are a document's own, so that a bar's view can be kept as written
// (rmBarJson): they are forgotten with the document, and where pages are named
// without end.
const rmPages = { of: new Map(), values: [], epoch: 0 };
function rmPageToken(page) {
  // (a page that is no number is no page twice: `page === page` is what the host compares)
  if (page !== page) return rmPages.values.push(page) - 1;
  let k = rmPages.of.get(page);
  if (k === undefined) { k = rmPages.values.push(page) - 1; rmPages.of.set(page, k); }
  return k;
}
function rmForgetPages() {
  rmPages.of = new Map(); rmPages.values = []; rmPages.epoch++;
  rmBarsKept.clear();
}

/** What a bar's view is made of, read off the box. Nothing else of a bar
 *  reaches the engine, and the view is made of these alone (rmBarView) — so a
 *  bar that reads the same here is written the same. */
function rmBarRaw(b) {
  const i = b.refineInfo, how = b.widthHow, ink = b.ink, l = i?.left, r = i?.right;
  return [b.id, b.page, b.x, b.y, b.w, b.h, b.sizePt, !!b.uppercase, b.tolerance, !!b.widthRule, how?.far, how?.lineLimit, !!b.widthFace, !!b.widthLoosePens, b.widthOpenSide,
    !!ink, ink?.x0, ink?.x1,
    !!i, !!i?.exact, i?.x, i?.w, i?.source, i?.tolerance, i?.slack, !!i?.margin?.left, !!i?.margin?.right, !!i?.blocked?.left, !!i?.blocked?.right,
    !!l, l?.kind, !!l?.partial, l?.space, !!r, r?.kind, !!r?.partial, r?.space,
    // (a bar's names are counted only where the answer can turn on it)
    b.nameSettings?.field, !!b.widthError, !!b.widthError && !rmHasWidths(b)];
}

/** A bar as the engine reads it (host::Bar). `me`: the bar a question is about. */
function rmBarView(b, me = false, raw = rmBarRaw(b)) {
  const [id, page, x, y, w, h, sizePt, upper, tolerance, rule, far, lineLimit, face, loose, open, ink, x0, x1,
    refined, exact, rx, rw, source, rtol, slack, ml, mr, bl, br, left, lkind, lpartial, lspace, right, rkind, rpartial, rspace, field, err, bare] = raw;
  const side = (there, kind, partial, space) => (there ? { kind: typeof kind === 'string' ? kind : undefined, partial: partial || undefined, space: rmOpt(space) } : undefined);
  return {
    id: String(id), me: me || undefined, page: rmPageToken(page),
    x: rmNum(+x), y: rmNum(+y), w: rmNum(+w), h: rmNum(+h),
    size: sizePt ? rmNum(+sizePt) : undefined,
    upper: upper || undefined,
    tol: rmOpt(tolerance),
    rule: rule || undefined,
    far: far ? String(far) : undefined,
    limit: rmOpt(lineLimit),
    face: face || undefined, loose: loose || undefined,
    open: open ? String(open) : undefined,
    ink: ink ? { x0: rmNum(+x0), x1: rmNum(+x1) } : undefined,
    ri: refined ? {
      exact: exact || undefined,
      x: typeof rx === 'number' ? rmNum(rx) : undefined, w: typeof rw === 'number' ? rmNum(rw) : undefined,
      source: source ? String(source) : undefined,
      tol: rmOpt(rtol), slack: slack == null ? undefined : rmNum(typeof slack === 'number' ? slack : NaN),
      ml: ml || undefined, mr: mr || undefined, bl: bl || undefined, br: br || undefined,
      left: side(left, lkind, lpartial, lspace), right: side(right, rkind, rpartial, rspace),
    } : undefined,
    field: field ? String(field) : undefined,
    err: err || undefined, bare: bare || undefined,
  };
}

// A page's bars are pulled with nearly every look at one of them: on a page of
// 300 bars, 300 views several times a bar in one pass. So a bar's view is
// written once and kept while the bar reads the same (rmBarRaw, value for
// value), and a list's bytes while each of its bars does. Which of them the
// question is about goes beside the bytes, not in them.
const rmBarJsons = new WeakMap();      // bar → { raw, json, epoch }
function rmBarJson(b) {
  const raw = rmBarRaw(b), kept = rmBarJsons.get(b);
  if (raw[1] !== raw[1]) return rmWire(JSON.stringify(rmBarView(b, false, raw)));      // (… and has a token of its own each time)
  if (kept && kept.epoch === rmPages.epoch) {
    let same = kept.raw.length === raw.length;
    // (the same value — a zero by its sign too — or both no number)
    for (let k = 0; same && k < raw.length; k++) { const was = kept.raw[k], is = raw[k]; same = was === is ? was !== 0 || 1 / was === 1 / is : was !== was && is !== is; }
    if (same) return kept.json;
  }
  const json = rmWire(JSON.stringify(rmBarView(b, false, raw)));
  rmBarJsons.set(b, { raw, json, epoch: rmPages.epoch });
  return json;
}
const rmBarsKept = new Map();          // what was pulled → { jsons, bytes }
/** A list of bars as a pull's answer: its bytes, and the place of the bar the question is about (+ 1; 0: not among them). */
function rmBarsPulled(what, list, me) {
  const jsons = list.map(rmBarJson);
  let kept = rmBarsKept.get(what), same = !!kept && kept.jsons.length === jsons.length;
  for (let k = 0; same && k < jsons.length; k++) same = kept.jsons[k] === jsons[k];
  if (!same) rmBarsKept.set(what, kept = { jsons, bytes: rmText.enc.encode(`[${jsons.join(',')}]`) });
  return { bytes: kept.bytes, beside: me ? list.indexOf(me) + 1 : 0 };
}

/** Text boxes as a pull's answer (host::TextWire): a reader's lines or the
 *  PDF's own spans, each with its letters where `letters(box)` says so — their
 *  characters in the JSON, as one string where each is one UTF-16 unit (half a
 *  surrogate pair is told by itself), their places as doubles behind it, `x`
 *  and `w` a letter: a document's letters are a million, and spelling two
 *  numbers for each was most of the time a whole document took. */
function rmTextsPulled(boxes, letters, text = false) {
  const views = [], from = [];
  let n = 0;
  for (const t of boxes) {
    const chars = letters(t) ? t.baseCharPositions : null;
    const view = { ocr: t.type === 'ocr', page: rmPageToken(t.page), x: rmNum(+t.x), y: rmNum(+t.y), w: rmNum(+t.w), h: rmNum(+t.h), text: text && t.text ? String(t.text) : undefined };
    if (chars?.length) {
      let cs = '';
      for (let k = 0; k < chars.length; k++) {
        const c = chars[k].c, code = typeof c === 'string' && c.length === 1 ? c.charCodeAt(0) : 0xd800;
        if (code >= 0xd800 && code <= 0xdfff) { cs = null; break; }
        cs += c;
      }
      if (cs === null) view.cl = Array.from(chars, p => (p.c == null ? null : String(p.c)));
      else view.cs = cs;
      from.push(chars);
      n += chars.length;
    }
    views.push(view);
  }
  const json = rmText.enc.encode(rmWire(JSON.stringify(views))), head = Math.ceil(json.length / 8) * 8;
  const bytes = new Uint8Array(head + n * 16), d = { f: new Float64Array(bytes.buffer, head, 2 * n), u: new Uint32Array(bytes.buffer, head, 4 * n) };
  bytes.set(json);
  let k = 0;
  for (const chars of from)
    for (let i = 0; i < chars.length; i++, k += 2) {
      const p = chars[i];
      d.f[k] = +p.x;
      if (p.w == null) { d.u[2 * k + 2] = RM_MISS[0]; d.u[2 * k + 3] = RM_MISS[1]; } else d.f[k + 1] = +p.w;
    }
  return { bytes, beside: json.length };
}

// May two boxes share a row? Never narrower than the engine's own test
// (link::same_row): the host hands over what could matter, the engine decides.
const rmMayShareRow = (a, b) => Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) >= Math.min(0, 0.5 * Math.min(a.h, b.h));
const rmIsText = b => b.type === 'ocr' || b.type === 'embedded';

/** A look at the page: the boxes the engine may ask for — `boxes` where the
 *  caller named some (linkFor, barLine), else text_tool's — grouped by page
 *  once, and what was asked about the bars in it. It is good for as long as
 *  nothing but this script runs and this script changes nothing a bar's view is
 *  made of (rmBarRaw): for one question, or for a run of them (rmLook). Under
 *  its number (`id`) the engine keeps what it pulled for it (abi.rs, "A look"). */
let rmLooks = 0;
function rmLookAt(boxes = null, { id = (rmLooks = (rmLooks + 1) % 0xffffffff) + 1, whole = false, pages = new Map() } = {}) {
  const all = typeof utbState !== 'undefined' ? utbState.boxes : [];
  if (rmPages.values.length > 4096 && !pages.size) rmForgetPages();      // (pages that are kept are kept by their tokens)
  const look = {
    id, whole, pages, boxes: boxes || all, all, byPage: null, bars: null,
    facts: new Map(), relations: new Map(), names: new Map(), labels: new Map(), drawn: [],
    // the boxes of a page (by its token), and its bars, in the host's order
    page(token) {
      let p = id ? pages.get(token) : null;
      if (!p) {
        const page = rmPages.values[token];
        if (look.whole && !look.byPage) {
          look.byPage = new Map();
          for (const b of look.boxes) { const here = look.byPage.get(b.page); if (here) here.push(b); else look.byPage.set(b.page, [b]); }
        }
        // (a page that is no number is no box's page)
        const here = page !== page ? [] : look.whole ? look.byPage.get(page) || [] : look.boxes.filter(b => b.page === page);
        pages.set(token, p = { boxes: here, bars: here.filter(b => b.type === 'redaction'), places: null, related: false });
      }
      return p;
    },
    // a bar's place among the bars of its page, where the page was looked at already (else the engine asks for the page, and is told then)
    placeOf(box) {
      const p = pages.get(rmPages.of.get(box.page));
      if (!p) return undefined;
      let at;
      if (look.whole) {
        if (!p.places) { p.places = new Map(); p.bars.forEach((b, i) => { if (!p.places.has(b)) p.places.set(b, i); }); }
        at = p.places.get(box) ?? -1;
      } else at = p.bars.indexOf(box);
      return at < 0 ? undefined : at;
    },
  };
  return look;
}
let rmOpen = null;                    // the look a run of questions shares (rmLook)
/** Ask a run of questions about the page as it stands: `fn` runs at once and
 *  calls nothing but this script. What it draws (rmDraw) is drawn when the run
 *  is over — another plugin's function may change a box. `whole`: the run is
 *  about the bars of the whole document, so that what can be asked of a page or
 *  of all of them at once is. A run inside a run is part of it. */
function rmLook(fn, whole = false) {
  if (rmOpen) { rmOpen.whole ||= whole; return fn(); }
  const drawn = [];
  rmOpen = rmLookAt(null, { whole });
  rmOpen.drawn = drawn;
  try { return fn(); } finally {
    rmOpen = null;
    if (typeof renderBox === 'function') for (const box of drawn) renderBox(box);
  }
}
/** Something a bar's view is made of is another now: the run goes on with a new
 *  look. (Which boxes there are and on which pages they stand this script does
 *  not change: that need not be gone through again.) */
function rmLookAgain() {
  if (!rmOpen) return;
  const { whole, drawn, pages } = rmOpen;
  for (const p of pages.values()) p.related = false;
  rmOpen = rmLookAt(null, { whole, pages });
  rmOpen.drawn = drawn;
}
function rmDraw(box) {
  if (rmOpen) rmOpen.drawn.push(box);
  else if (typeof renderBox === 'function') renderBox(box);
}
/** The box with an id, as `utbState.getBox` finds it — by looking first where it
 *  was found the last time: a document has a box for every line of text, and
 *  each bar is looked for several times while it is measured. */
const rmWhere = new Map();             // id → its place in utbState.boxes
function rmBox(id) {
  if (typeof utbState === 'undefined') return null;
  const at = rmWhere.get(id), there = at === undefined ? null : utbState.boxes[at];
  if (there && there.id === id) return there;
  const box = utbState.getBox(id);
  if (box) rmWhere.set(id, utbState.boxes.indexOf(box));
  return box;
}

// The bar the question being asked is about, and the look it is asked in. (A
// question that is about no page belongs to none: nothing is kept for it.)
let rmCtx = { box: null, look: rmLookAt(null, { id: 0 }) };
// … and the last question about a bar: an answer names another bar by its
// place among the bars of that page (rmBarOf).
let rmAsked = rmCtx;
const rmBarOf = (box, ref) => (ref ? rmAsked.look.page(rmPageToken(box.page)).bars[ref.i] ?? null : null);

/** Ask the engine about a bar: its view goes with the question, and the page
 *  it stands on answers what the engine pulls. */
function rmAsk(f, box, a = null, { boxes = null, nums = null } = {}) {
  const was = rmCtx;
  rmCtx = rmAsked = { box, look: boxes ? rmLookAt(boxes) : rmOpen || rmLookAt() };
  try {
    return rm(f, box ? { ...a, bar: rmBarView(box, true) } : a, nums);
  } finally {
    rmCtx = was;
  }
}

// What the engine pulls (abi.rs: PULL_…), answered from the page as it is.
const RM_PULL = { PAGE_BARS: 1, ALL_BARS: 2, PADS: 3, ROW_TEXTS: 4, PAGE_KINDS: 5, DOC_TEXTS: 6, PAGE_TEXTS: 7 };
const RM_PAD = { NUMS: 10, INK: 1, RI: 2, EXACT: 4, OPEN: 8, LEFT: 16, LEFT_COLUMN: 32, RIGHT: 64 };
function rmPulled(kind, a, b) {
  const { look, box } = rmCtx, bars = () => (look.id && look.bars) || (look.bars = getRedactionBoxes());
  switch (kind) {
    case RM_PULL.PAGE_BARS:
      return rmBarsPulled(a, look.page(a).bars, box);
    case RM_PULL.ALL_BARS:
      return rmBarsPulled('all', bars(), null);
    case RM_PULL.PADS: {
      // the document's bars as the padding census reads them (host::PadRow), ten
      // doubles a bar — those it could count: a refiner is sure of both edges and the black is known
      const list = bars().filter(x => x.ink && x.refineInfo?.exact), d = rmDoubles(list.length * RM_PAD.NUMS), { f } = d;
      const num = (j, v) => { if (typeof v === 'number') f[j] = v; else if (v == null) d.miss(j); else f[j] = +v; };
      let o = 0;
      for (const x of list) {
        const i = x.refineInfo, { left, right } = i;
        f[o] = +x.x; f[o + 1] = +x.w; f[o + 2] = +x.ink.x0; f[o + 3] = +x.ink.x1;
        // (`i.x === b.x`: only a number is the bar's own)
        num(o + 4, typeof i.x === 'number' ? i.x : null); num(o + 5, typeof i.w === 'number' ? i.w : null); num(o + 7, left?.space); num(o + 8, right?.space);
        f[o + 6] = RM_PAD.INK | RM_PAD.RI | RM_PAD.EXACT | (x.widthOpenSide ? RM_PAD.OPEN : 0)
          | (left ? RM_PAD.LEFT : 0) | (left?.kind === 'column' ? RM_PAD.LEFT_COLUMN : 0) | (right ? RM_PAD.RIGHT : 0);
        o += RM_PAD.NUMS;
      }
      return new Uint8Array(d.f.buffer);
    }
    case RM_PULL.ROW_TEXTS: {
      // the text boxes that may stand on a bar's row: bar `b` of page `a`, or (−1) the bar asked about
      const page = look.page(a), bar = b < 0 ? box : page.bars[b];
      return rmTextsPulled(bar ? page.boxes.filter(t => rmIsText(t) && rmMayShareRow(t, bar)) : [], () => true);
    }
    case RM_PULL.PAGE_KINDS:
      return rmPageKinds(a);
    case RM_PULL.DOC_TEXTS: {
      // every box that shows text, with its letters where a bar of its page may share its row
      const all = typeof utbState !== 'undefined' ? utbState.boxes : [], byPage = new Map();
      for (const x of all) if (x.type === 'redaction') { if (!byPage.has(x.page)) byPage.set(x.page, []); byPage.get(x.page).push(x); }
      return rmTextsPulled(all.filter(t => rmIsText(t) && t.text), t => !!byPage.get(t.page)?.some(x => rmMayShareRow(t, x)), true);
    }
    case RM_PULL.PAGE_TEXTS: {
      // … of one page
      const page = look.page(a);
      return rmTextsPulled(page.boxes.filter(t => rmIsText(t) && t.text), t => page.bars.some(x => rmMayShareRow(t, x)), true);
    }
  }
  return null;
}
// Which kinds of text a page has (host::PageKinds), by its token.
function rmPageKinds(token) {
  const { look } = rmCtx, page = rmPages.values[token];
  let embedded = false, ocr = false;
  for (const x of look.boxes === look.all ? look.page(token).boxes : look.all) if (x.page === page) { if (x.type === 'embedded') embedded = true; else if (x.type === 'ocr') ocr = true; }
  return { embedded, ocr };
}
/** The import the engine calls: the answer written into its memory as
 *  [len: u32][beside: u32][bytes] — JSON, or the census's doubles, or both
 *  (rmTextsPulled); beside a list of bars, the place of the one the question is
 *  about (+ 1) — or 0.
 *  Where the page cannot be read (a box that throws when it is looked at) or
 *  the engine has no room for the answer, the engine is told "nothing" and
 *  works on — and the question that made it ask fails when it returns
 *  (rmPull.failed, read by rm): "nothing there" and "could not look" are not
 *  the same, and a pin must not be dropped for the second. */
function rmPull(kind, a, b) {
  const x = rmEngine.x;
  let bytes, beside = 0;
  try {
    const v = rmPulled(kind, a, b);
    if (v == null) bytes = null;
    else if (ArrayBuffer.isView(v)) bytes = v;
    else if (ArrayBuffer.isView(v.bytes)) ({ bytes, beside } = v);
    else bytes = rmText.enc.encode(rmWire(JSON.stringify(v)));
  } catch (e) {
    rmPull.failed ??= { error: e };
    return 0;
  }
  if (!bytes) return 0;
  const at = x.rm_alloc(bytes.length + 8) >>> 0;
  if (!at) {
    rmPull.failed ??= { error: new Error('[redaction_matching] the engine has no room left for what the page answers'), restart: true };
    return 0;
  }
  const head = new DataView(x.memory.buffer);
  head.setUint32(at, bytes.length, true);
  head.setUint32(at + 4, beside, true);
  new Uint8Array(x.memory.buffer, at + 8, bytes.length).set(bytes);
  return at;
}
rmPull.failed = null;

/** After a trap: a new engine from the module the first was made of — its
 *  memory and stack its own, nothing of the fallen one's left in it. What the
 *  engine held is the lists, and those are sent again when next asked for
 *  (rmLists). Where a browser will not start one at once, the fallen engine
 *  goes on as far as it can (rm_reset). */
function rmEngineRestart() {
  const fallen = rmEngine.x;
  rmEngine.restarts++;
  try {
    rmEngine.x = new WebAssembly.Instance(rmEngine.module, RM_IMPORTS).exports;
    rmListsSent.clear();
    rmListsEpoch++;
  } catch (e) {
    // (a browser may refuse to start one at once on the main thread: the fallen
    // engine goes on, the call it stood in forgotten, until one started in the
    // browser's own time takes its place — every fall costs it stack it never gets back)
    console.warn('[redaction_matching] the engine could not be started again at once', e);
    try { fallen.rm_reset(); } catch { /* nothing to forget */ }
    rmEngine.coming ||= WebAssembly.instantiate(rmEngine.module, RM_IMPORTS).then(instance => {
      rmEngine.x = instance.exports;
      rmListsSent.clear();
      rmListsEpoch++;
    }, late => console.warn('[redaction_matching] the engine could not be started again', late)).finally(() => { rmEngine.coming = null; });
  }
}

/** The engine, fetched and started: resolves true once it answers — false,
 *  with the reason said on the page, if it cannot be had. */
const RM_IMPORTS = { rm: { pull: rmPull } };
const rmEngineReady = (async () => {
  const file = 'engine.wasm';
  try {
    if (typeof WebAssembly !== 'object' || !rmText.enc) throw new Error('this browser has no WebAssembly');
    const resp = await fetch(assetURL(`plugins/redaction_matching/${file}`));
    if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText || ''}`.trim());
    const { module, instance } = await WebAssembly.instantiate(await resp.arrayBuffer(), RM_IMPORTS);
    rmEngine.module = module;
    rmEngine.x = instance.exports;
    const defs = rmEngine.defs = rm('defs');
    NAME_PART_DEFS = Object.fromEntries(defs.parts.map(p => [p.field, p]));
    NAME_FIELDS = Object.fromEntries(defs.fields.map(f => [f.key, f]));
    NAME_WIKI_LIST = defs.links.wiki;
    NAME_ADDRESS_BOOK = defs.links.book;
    // (names typed before it was there)
    if (state.customCandidates?.length) rmFillYours();
    return true;
  } catch (e) {
    rmEngine.x = null;
    rmEngine.error = e.message;
    console.error(`[redaction_matching] ${file} failed to load:`, e);
    if (typeof document !== 'undefined' && document.body) showNamesLoadError(`${file}: ${e.message}`, 'The name matcher');
    return false;
  }
})();

// ── Name lists ──────────────────────────────────────────────
//
// A shipped list is a JSON file in this folder, fetched through assetURL (its
// URL carries the file's hash). It holds entries { first: [...], middle,
// last: [...], prefix, suffix, nickname, gender, email: [...], note, links }
// — names.json's shape: a person's first spelling is their own, the others
// are aliases; `middle` is a middle name or initial, `gender` 'f' or 'm',
// `email` their addresses, `links` where the entry was read and where to read
// more (nameEntryLinks), each null or empty where the list does not know it
// — or plain strings, which every format writes as they stand (an e-mail
// address). Adding a list is a file and a line here; `on` is whether bars
// are matched against it from the start. The lists are the whole document's;
// Your names are typed or pasted.
const NAME_LISTS = [
  { id: 'people',     label: 'People',     file: 'names.json',               on: true },
  { id: 'businesses', label: 'Businesses', file: 'contacts-businesses.json', on: false },
];
const YOUR_NAMES = 'yours';

// ── Formats ─────────────────────────────────────────────────
//
// How a bar writes a name: a pattern of the name's parts and the characters
// between them — `{First} {Last}`, `{LAST}, {First}`, `{F}. {Last}`,
// `{first}.{last}`. A part is written the way it comes out: {LAST} in
// capitals, {last} in lowercase, {Last} as the list spells it; {F}, {M} and
// {L} are the initials. A part only some entries have — {Middle}, {Title},
// {Suffix}, {Nick}, an e-mail address, {Mr} for a man or {Ms} for a woman —
// writes nothing for an entry without it, and so neither does the format. A
// missing first or last name drops out with the characters before it, so an
// entry with one name — a business, "Abby" — reads the same under every
// format (though never as a lone initial).
//
// Two signs make one pattern several: [ … ] is optional — names are made
// with it and without it, `{First}[ {M}.] {Last}` — and {A|B} is either part,
// each with text of its own: `{First|F.} {Last}`, `{Mr|Ms}. {Last}`. A \
// writes the sign after it as it stands. A bar can have several formats on;
// its names are all of theirs. Each bar has its own; with no bar selected the
// panel edits the formats a new bar starts with.

// Every part — the word it is written with (in braces, in any case), how the
// editor offers it, whether only some entries have it — is the engine's to say
// (pattern.rs, PART_DEFS): field → { word, label, kind, own, from }, in the
// order the editor lists them. Filled when the engine is there.
let NAME_PART_DEFS = {};
// (the engine's own default: the state below needs it before the engine is there)
const DEFAULT_NAME_FORMAT = '{First} {Last}';
const NAME_FORMAT_PRESETS = [
  '{First} {Last}', '{Last} {First}', '{Last}, {First}', '{LAST}, {First}', '{First} {LAST}',
  '{FIRST} {LAST}', '{First}', '{Last}', '{F}. {Last}', '{Last}, {F}.', '{Title} {Last}',
  '{Title} {First} {Last}', '{First} {Last} {Suffix}', '{Nick}', '{first}.{last}', '{f}{last}',
  '{First}[ {M}.] {Last}', '[{Title} ]{First} {Last}', '{First|Nick} {Last}', '{First|F.} {Last}',
  '{Mr|Ms}. {Last}', '{Email}', '{User}',
];
// A gender filter's three kinds of entry: recorded as a woman, as a man, or
// neither (most: the lists record few).
const NAME_GENDERS = [['f', 'Women'], ['m', 'Men'], ['x', 'Not recorded']];

// ── Plugin state ────────────────────────────────────────────
// The core declares nothing plugin-specific: this plugin adds its own fields
// to `state` and `els` here, at load, and they go with its folder.
Object.assign(state, {
  nameLists: [
    ...NAME_LISTS.map(l => ({ ...l, raw: [], entries: [], status: 'loading', error: '' })),
    { id: YOUR_NAMES, label: 'Your names', on: true, raw: [], entries: [], status: 'ready', error: '' },
  ],
  namesData: [],             // every entry of the shipped lists, as the files have them (a refiner's vocabulary)
  customCandidates: [],      // Your names, as typed (a refiner reads them too)
  hiddenEntries: new Set(),  // `${list}:${index}` of the entries hidden from every bar
  candidates: [],            // the names a new bar starts with (embedded_text_viewer's capitals test)
  nameSettings: defaultNameSettings(),   // the formats, spellings and filter a new bar starts with
  namesVersion: 0,           // bumped whenever a list changes: every bar's names are made again
});

Object.assign(els, {
  // text_tool's matching controls, in its Text panel (absent without text_tool)
  tol:   document.getElementById('tolerance'),
  kern:  document.getElementById('kerning'),
  upper: document.getElementById('tt-name-case'),   // '' | 'all' | 'first' | 'last' (text_tool's utbCaseMode)
  // this plugin's panel (sidebar_tools.html)
  namesPanel: document.getElementById('tools-sidebar'),
  nameInput:  document.getElementById('name-input'),
});

// The panel's own state: what is open, what is being measured or typed.
// `pill` is the path ("2.1") of the pill whose controls are open; `info` the
// ℹ card's: the fitting name it is about (its key), the ℹ it hangs from,
// whether a click pinned it, and what it shows.
const rmUi = {
  openFormat: null, pill: null, patternOpen: false, nearOpen: false, howOpen: true, allFits: false,
  measuring: new Set(), trySeq: 0, timers: {}, dragged: false,
  settings: null,   // the settings the Format section was drawn from
  info: { key: null, anchor: null, pinned: false, html: '' },
};

// ── Helpers ─────────────────────────────────────────────────

// A name as the bar writes it: the Text panel's Letter case (box.uppercase: false,
// true, 'first' or 'last' — text_tool's utbApplyCase) on top of the format's
// own case. Left at "As typed", the format decides.
const caseName = (box, s) => (typeof utbApplyCase === 'function' ? utbApplyCase(String(s), box?.uppercase)
  : box?.uppercase ? String(s).toUpperCase() : String(s));
const caseMode = value => (typeof utbCaseMode === 'function' ? utbCaseMode(value) : value === 'all');
const caseValue = mode => (typeof utbCaseValue === 'function' ? utbCaseValue(mode) : mode ? 'all' : '');
const escAttr = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const rmNumber = n => Number(n).toLocaleString('en-US');
const rmSigned = d => `${d > 0.004 ? '+' : d < -0.004 ? '−' : '±'}${Math.abs(d).toFixed(2)}`;

/** Every redaction bar (text_tool's boxes of type 'redaction'). */
function getRedactionBoxes() {
  return typeof utbState !== 'undefined' ? utbState.boxes.filter(b => b.type === 'redaction') : [];
}

/** The selected redaction bar, or null. */
function getSelectedRedaction() {
  if (typeof utbState === 'undefined' || !utbState.selectedId) return null;
  const box = utbState.getBox(utbState.selectedId);
  return box && box.type === 'redaction' ? box : null;
}

/** Median of an array of numbers (robust to a stray double space). */
function _median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ── Formats: patterns ───────────────────────────────────────
// A pattern is read into a tree — text, parts with their choices, optional
// groups — and the tree is spelt out into its variants: plain runs of parts
// and the text between them, each of which writes one name per spelling.
// `{First}[ {M}.] {Last}` is `{First} {Last}` and `{First} {M}. {Last}`.
// The editor's pills are the tree, and patternOfNameTree writes it back. The
// reading, the spelling out and every edit are the engine's (pattern.rs).

const _namePatterns = new Map();
/** A pattern read: { tree, variants: [{ parts: [{ field, kase }], lits }] },
 *  with { error } in words when it writes nothing — and no tree when it
 *  cannot be read at all, or nests its groups deeper than a tree is kept
 *  (pattern.rs, NAME_TREE_MAX_DEPTH: 60). A node of the tree is { t: 'text', s } | { t:
 *  'part', alts: [{ pre, word, post, field, kase }] } | { t: 'opt', body }.
 *  Kept: the tree is shared, so an edit works on a copy. */
function parseNamePattern(pattern) {
  const src = String(pattern ?? '');
  let parsed = _namePatterns.get(src);
  if (!parsed) _namePatterns.set(src, parsed = rm('parse_pattern', { src }));
  return parsed;
}

/** A tree written as a pattern — what the pills write back. */
function patternOfNameTree(nodes) {
  return rm('pattern_of_tree', { tree: nodes });
}

/** One spelling of an entry — { first, middle, last, prefix, suffix,
 *  nickname, email, gender }, strings or null — written in one variant of a
 *  pattern; null when the variant has nothing to write for it. */
function nameFromPattern(p, v) {
  return p?.parts ? rm('name_from_pattern', { variant: p, v }) : null;
}

/** Every name a pattern writes for one spelling of an entry: one for each
 *  variant that writes something. */
function namesOfPattern(parsed, v) {
  return rm('names_of_pattern', { variants: parsed?.variants || [], v });
}

const _formatLabels = new Map();
/** A format as the panel names it: its pattern without the braces ("LAST, First"). */
function nameFormatLabel(pattern) {
  const src = String(pattern);
  let label = _formatLabels.get(src);
  if (label === undefined) _formatLabels.set(src, label = rm('format_label', { src }));
  return label;
}

// ── Formats: editing the tree ───────────────────────────────
// What the pills do to a format, on a copy of its tree. A path is a list of
// indices: [2, 1] is the second node of the group that is the third. Each
// edit is the engine's (pattern.rs); what it makes of the tree is put back
// into the very array the pills hold, and the panel writes that back as the
// pattern (patternOfNameTree).

/** The node at a path and the run that holds it — { seq, i, node } — or null. */
function nameTreeAt(tree, path) {
  let seq = tree;
  for (const j of path.slice(0, -1)) {
    if (seq[j]?.t !== 'opt') return null;
    seq = seq[j].body;
  }
  const i = path[path.length - 1];
  return seq[i] ? { seq, i, node: seq[i] } : null;
}

// An edited run, put into the array it was read from.
const rmInto = (seq, now) => { seq.splice(0, seq.length, ...now); };

/** One choice of a part: its word written for a field in a case. */
function nameAltOf(field, kase = 'as', pre = '', post = '') {
  return rm('alt_of', { field, kase, pre, post });
}

// A choice's case as the editor offers it: an initial in capitals is as written.
const nameAltKase = a => rm('alt_kase', { alt: a });

// What "or" offers beside a part's last choice.
function nameAltNext(node) {
  return rm('alt_next', { alts: node.alts }) ?? undefined;
}

/** Put a node into a run at i, a space between it and a part beside it;
 *  returns where it went. */
function nameTreeInsert(seq, i, node) {
  const r = rm('tree_insert', { seq, i, node });
  rmInto(seq, r.seq);
  return r.at;
}

/** Take a node out. A part goes with the text after it — or, last in its
 *  run, the text before it — so what stood around it still reads; a group
 *  left without a part goes too. */
function nameTreeRemove(tree, path) {
  rmInto(tree, rm('tree_remove', { tree, path }).tree);
}

/** Make a node optional: a group around it and the text that goes with it.
 *  A part takes the text before it and the punctuation that clings to its
 *  end (`{First} {M}. {Last}` → `{First}[ {M}.] {Last}`) — or, first in its
 *  run, the text after it (`[{Title} ]{First} {Last}`). Returns its path. */
function nameTreeWrap(tree, path) {
  const r = rm('tree_wrap', { tree, path });
  rmInto(tree, r.tree);
  return r.path;
}

/** Make a group required again: its nodes take its place. */
function nameTreeUnwrap(tree, path) {
  rmInto(tree, rm('tree_unwrap', { tree, path }).tree);
}

/** Move a node one place along its run: a part changes places with the
 *  nearest part that way (the text between stays), text with its
 *  neighbour. Returns its new path. */
function nameTreeStep(tree, path, dir) {
  const r = rm('tree_step', { tree, path, dir });
  rmInto(tree, r.tree);
  return r.path;
}

/** Move to a caret (0 … length). As with the arrows, parts and groups
 *  pass over the separators. Dragging text itself moves it literally. */
function nameTreeMove(seq, from, to) {
  const r = rm('tree_move', { seq, from, to });
  rmInto(seq, r.seq);
  return r.at;
}

/** Add what a palette button stands for — a part (`first`), a choice of
 *  parts (`mr|ms`) or `text` — at `at` (where it was dropped), else where it
 *  usually goes: a title first, a middle initial after the first name, the
 *  rest last. A part only some entries have comes optional, with its
 *  separator, so the format still writes everyone else. Returns its path. */
function nameTreeAdd(tree, key, at = null) {
  const r = rm('tree_add', { tree, key, at });
  rmInto(tree, r.tree);
  return r.path;
}

// ── Name settings: one set per bar ──────────────────────────
// A bar's settings (box.nameSettings) — its formats, whether every spelling
// counts, and its filter — start as a copy of the template
// (state.nameSettings), which the panel edits while no bar is selected.
//
// What stands beside a bar says what it hides: between < and > stands an
// address, in quotes a display name, after "Mr." a last name. So a bar whose
// place is known starts with the formats of that place (settings.field, see
// barField) instead of the template's — until somebody sets a format, on that
// bar or on the template: from then on formats are as set (settings.own).

function defaultNameSettings() {
  return {
    formats: [{ id: 'f1', pattern: DEFAULT_NAME_FORMAT, on: true }],
    // Every spelling a person has, by default: the memos write "Lex Wexner"
    // and "Adriana Mucinska", second aliases in the list, and a name the
    // list holds but never generates is a bar the page pixels are never
    // asked about.
    aliases: { first: true, last: true },
    startsWith: '', endsWith: '',
    gender: { f: true, m: true, x: true },
    field: null, capitals: false, own: false,
  };
}

/** The settings with every field present (filled in place). */
function completeNameSettings(s) {
  if (!s || typeof s !== 'object') return defaultNameSettings();
  const d = defaultNameSettings();
  if (!Array.isArray(s.formats)) s.formats = d.formats;
  if (!s.aliases || typeof s.aliases !== 'object') s.aliases = d.aliases;
  if (typeof s.startsWith !== 'string') s.startsWith = '';
  if (typeof s.endsWith !== 'string') s.endsWith = '';
  if (!s.gender || typeof s.gender !== 'object') s.gender = d.gender;
  return s;
}

// A copy of the formats and spellings — not the filter, which is the bar's own.
const nameFormatCopy = s => ({ formats: s.formats.map(f => ({ ...f })), aliases: { ...s.aliases }, field: s.field || null, capitals: !!s.capitals, own: !!s.own });

/** A bar's settings, a copy of the template's on first use. */
function ensureBoxNameSettings(box) {
  const s = box.nameSettings;
  if (!s || !Array.isArray(s.formats)) {
    box.nameSettings = {
      ...nameFormatCopy(completeNameSettings(state.nameSettings)),
      startsWith: s?.startsWith || '', endsWith: s?.endsWith || '',
      gender: s?.gender ? { ...s.gender } : defaultNameSettings().gender,
    };
  }
  return completeNameSettings(box.nameSettings);
}

// ── The place a bar stands in ───────────────────────────────
// What stands beside a bar says what it hides: between < and > an address, in
// quotes a display name, after "Mr." a last name. The formats of each place
// are the engine's table (place.rs, NAME_FIELDS — counted on the open text of
// 15,000 documents): key → { label, why, on, off }, filled when the engine is
// there. The engine reads the line too, and what the whole document says; the
// host hands it the rows it asks for.
let NAME_FIELDS = {};

/** What the bar's line shows before and after it, another bar as ■. Read from
 *  the text boxes on its row, a reader's before the PDF's own; a letter under a
 *  bar is hidden text and is never looked at. */
function barLine(box, boxes = null) {
  return rmAsk('bar_line', box, null, { boxes });
}

/** The place a line gives a bar in it: a key of NAME_FIELDS, or null for
 *  running text and where nothing says. */
function barField({ before, after }) {
  return rm('bar_field', { before, after });
}

/** Does the document write people by their last name alone, as a filing or a
 *  report does? And does it write last names in capitals after a first name
 *  that is not ("Jeffrey EPSTEIN")? → { alone, capitals } (place.rs,
 *  read_surnames).
 *  The text is read again only when something the answer comes from is another: a
 *  list, a line or where it stands, or any bar, since moving one changes which
 *  letters show — and then the pages where it is. (Every bar measured on its own
 *  asks, and a reader that learned something about a page has each of its bars
 *  measured so: reading a report of 340 pages took 0.1 s each time.) Each page is
 *  told to the engine with a number for the state it is in, a new one whenever it
 *  reads differently, and the engine keeps what it made of a page by it. */
let _surnames = { lists: null, pages: new Map(), says: null };
let rmStates = 0;
function surnameHabit() {
  const lists = state.nameLists.map(l => (l.on ? l.entries : null)), was = _surnames;
  // (until the question is answered nothing is held: one that fails is asked again, of every page)
  _surnames = { lists: null, pages: new Map(), says: null };
  const whole = was.lists?.length === lists.length && lists.every((l, i) => l === was.lists[i]);
  const pages = whole ? was.pages : new Map();
  for (const p of pages.values()) { p.k = 0; p.shows = false; p.changed = false; }
  let nowhere = false;
  // (what a page reads as, value for value, over what it read as before)
  const tell = (p, v) => { if (p.k >= p.from.length || p.from[p.k] !== v) { p.from[p.k] = v; p.changed = true; } p.k++; };
  for (const b of utbState.boxes) {
    const bar = b.type === 'redaction';
    if (!bar && !(rmIsText(b) && b.text)) continue;
    if (b.page !== b.page) { nowhere = true; break; }
    let p = pages.get(b.page);
    if (!p) pages.set(b.page, p = { from: [], k: 0, state: 0, shows: false, changed: true });
    tell(p, b.type); tell(p, b.x); tell(p, b.y); tell(p, b.w); tell(p, b.h);
    if (!bar) { p.shows = true; tell(p, b.text); tell(p, b.baseCharPositions); }
  }
  // (a box of a page that is no number is on no page twice: the document is read whole, and nothing kept)
  if (nowhere) return readSurnames();
  let same = whole && !!was.says;
  for (const [page, p] of pages) {
    if (!p.k) { pages.delete(page); same = false; continue; }
    if (p.k !== p.from.length) { p.from.length = p.k; p.changed = true; }
    if (p.changed) { p.state = rmStates = (rmStates + 1) % 0xffffffff; same = false; }
  }
  const says = same ? was.says : readSurnames([...pages].filter(([, p]) => p.shows).map(([page, p]) => [page, p.state]));
  _surnames = { lists, pages, says };
  return says;
}
/** … of the whole document, or a page at a time: `pages` with the number of its state each. */
function readSurnames(pages = null) {
  const { lists } = rmLists();
  return rmLook(() => rmAsk('read_surnames', null, pages ? { lists, pages: pages.map(([page, n]) => [rmPageToken(page), n]) } : { lists }), true);
}

/** The other bar that hides this bar's text once more — "a@b.org" <a@b.org>
 *  is how a mailer writes an address without a name — or null. Only a text
 *  that fits both fits either. */
function twinBar(box) {
  return rmOpen ? rmRelations(box).twin : rmBarOf(box, rmAsk('twin_bar', box));
}

/** Are the document's bars too narrow for a first and a last name? Counted on
 *  its independent bars in running text. */
function narrowHabit() {
  return rmAsk('narrow_habit', null);
}

/** Give a bar the formats of its place, unless somebody set some. Asked before
 *  every measurement: a line may be read long after its bar was found. `pass`
 *  keeps what the whole document says for one pass over its bars. */
function settleField(box, pass = {}) {
  const s = ensureBoxNameSettings(box);
  if (s.own || typeof utbState === 'undefined') return false;
  // Reuse only within this pass. Moving a bar changes which letters show
  // even when the text boxes and their lengths have not changed.
  const { alone, capitals } = pass.surnames ??= surnameHabit();
  const template = nameFormatCopy(completeNameSettings(state.nameSettings)).formats;
  const r = rmAsk('settle_field', box, {
    // (a place that is no string is no place, and not `null` either: `field === s.field` was never true of it)
    s: { field: typeof s.field === 'string' ? s.field : null, unset: s.field !== null && typeof s.field !== 'string', capitals: !!s.capitals, own: !!s.own },
    alone, capitals, narrow: pass.narrow ?? null,
    template: template.map(f => ({ id: f.id == null ? undefined : String(f.id), pattern: String(f.pattern ?? ''), on: !!f.on })),
  });
  if (r.narrow != null) pass.narrow = r.narrow;
  if (!r.changed) return false;
  // A place's formats are the engine's. Where the place has none they are the
  // template's: the copies of its own objects, whatever they hold, with the
  // pattern the engine wrote where the document writes last names in capitals.
  s.formats = r.field != null && Object.hasOwn(NAME_FIELDS, r.field) ? r.formats.map(f => ({ id: f.id, pattern: f.pattern, on: f.on }))
    : template.map((f, k) => (r.capitals ? Object.assign(f, { pattern: r.formats[k].pattern }) : f));
  s.field = r.field ?? null;
  s.capitals = r.capitals;
  rmLookAgain();                          // (a bar's place is part of its view)
  return true;
}

/** Somebody set a format: the active settings' formats are theirs from now on. */
function ownFormats(s = getActiveNameSettings()) {
  s.own = true;
  s.field = null;
  s.capitals = false;
}

/** A change somebody makes to bars in the panel — their formats, their filter, a pin — as
 *  one step on the host's undo stack (text_tool's utbUndo), like the Text panel's. A
 *  drag's step puts back every field a bar had, so without steps of their own a format
 *  set after a drag went with the drag's Undo, and no Redo returned it. The panel's are
 *  about the one `field` they change — nameSettings or matchPick; the label follows: a
 *  bar pinned while its page was still being read keeps the edges, the face and the
 *  letters found since when the pin is undone. Steps with the same `key` collapse while
 *  they follow each other: a pattern as it is typed is one. */
function rmStep(label, boxes, field, change, key = null) {
  const held = boxes.filter(Boolean);
  for (const b of held) b[field] ??= null;         // (unpinned again is as it was: no step)
  const step = window.utbUndo?.capture?.(held, [field]);
  change();
  if (step) window.utbUndo.commit(step, label, key);
}
/** … to the settings the panel edits. The defaults for new bars are no bar's: no step. */
function rmSettingsStep(label, change, typing = null) {
  const box = getSelectedRedaction(), s = getActiveNameSettings();
  rmStep(label, [box], 'nameSettings', () => change(s), typing && box ? `${typing}:${box.id}` : null);
}

/** The settings the panel edits: the selected bar's, else the template. */
function getActiveNameSettings() {
  const box = getSelectedRedaction();
  return box ? ensureBoxNameSettings(box) : completeNameSettings(state.nameSettings);
}

// Starts-with / ends-with filter: one or more letters each, case-insensitive,
// on the name as written — so for a format that leads with the last name the
// start comes from the last name. Empty fields impose nothing.
function matchesLetterFilter(str, settings) {
  return rm('letter_filter', { s: String(str || ''), sw: String(settings?.startsWith || ''), ew: String(settings?.endsWith || '') });
}

// Gender filter: which entries a bar's names come from — those recorded as
// women, as men, and those with no gender recorded (a typed name, an
// address, most of a list). All three on imposes nothing.
function matchesGenderFilter(e, settings) {
  const g = settings?.gender;
  return rm('gender_filter', { gender: e?.gender == null ? null : String(e.gender), g: g ? [!!g.f, !!g.m, !!g.x] : null });
}

// ── Name lists: entries ─────────────────────────────────────
// What a list's entry is to the matcher, and what it says of its person, are
// the engine's (entry.rs). An entry here is what the engine made of the
// file's: { first: [...], middle: [...], last: [...], prefix, suffix,
// nickname, email: [...], emailCut: [...], gender, note, links } — or
// { text } for what every format writes as it stands.

/** A list file's entry as the matcher reads it, or null for what is not a name. */
function nameEntry(raw) {
  return rm('name_entry', { raw });
}

// A recorded gender: 'f' (f, female, w, woman), 'm' (m, male, man), 'x'
// for anything else recorded, null for none.
function nameGender(g) {
  return rm('name_gender', { raw: g });
}

/** A typed name as an entry: the last word is the last name and the words
 *  before it the first ("Lex Wexner"); one word is a name of its own; an
 *  address with an @ is written as typed. */
function typedNameEntry(s) {
  return rm('typed_entry', { s: String(s) });
}

// ── Name lists: what an entry says about its person ─────────
// The ℹ card beside a fitting name shows these (rmInfoHtml).

// Wikipedia's list, and the address book an `adress-book` page is of: the
// engine's (entry.rs), told when it is there.
let NAME_WIKI_LIST = '', NAME_ADDRESS_BOOK = '';

/** An entry's name as its list records it — title, first, middle, last,
 *  suffix ("Dr Abdul Alianizi", "Jeffrey E. Epstein"); a plain string as it
 *  stands. */
function nameEntryFull(e) {
  return e ? rm('entry_full', { e }) : '';
}

/** The entry's other spellings — each other first name with its last name,
 *  the first name with each other last name — then its nickname, quoted. */
function nameEntryAlso(e) {
  return e && e.text == null ? rm('entry_also', { e }) : [];
}

/** An entry's links to show: { kind, text, href? } — the address-book page
 *  (a link to that page of the book's PDF), the Wikipedia section, and any
 *  other link key: an http(s) address as a link, anything else as text. */
function nameEntryLinks(e) {
  return e ? rm('entry_links', { e }) : [];
}

function nameList(id) {
  return state.nameLists.find(l => l.id === id) || null;
}

// The lists live in the engine, which makes the names; the host keeps what a
// file held (`raw`) and the entries the engine read (`entries`) for the panel
// and for other plugins. Which lists are on and which entries are hidden goes
// with every question (rmLists) — and should somebody have put other entries
// on a list than the engine gave, the engine is given those first.
const rmListsSent = new Map();     // list id → the entries array the engine holds
let rmListsEpoch = 0;              // … counted up whenever the engine is given a list (rmNamesMade)
function rmLists() {
  for (const l of state.nameLists)
    if (rmListsSent.get(l.id) !== l.entries) {
      rm('set_entries', { id: l.id, entries: l.entries });
      rmListsSent.set(l.id, l.entries);
      rmListsEpoch++;
    }
  // (only a string is a `list:index`)
  return { lists: state.nameLists.map(l => [l.id, !!l.on]), hidden: [...state.hiddenEntries].filter(h => typeof h === 'string') };
}
// Your names, as typed, read by the engine.
function rmFillYours() {
  const list = nameList(YOUR_NAMES);
  list.raw = state.customCandidates;
  list.entries = rm('set_typed', { id: YOUR_NAMES, names: state.customCandidates.map(String) }).entries;
  rmListsSent.set(YOUR_NAMES, list.entries);
  rmListsEpoch++;
}

/** Fill a shipped list from its file's entries; Your names are filled from
 *  state.customCandidates. Entries keep their file positions (null where an
 *  entry is not a name), so `${list}:${index}` names one for good. */
function rmKeepRaw(list, raw) {
  // What a file held is kept as soon as it is read, engine or none: other
  // plugins read it (state.namesData is a refiner's pool of whole words).
  list.raw = Array.isArray(raw) ? raw : [];
  state.namesData = state.nameLists.filter(l => l.id !== YOUR_NAMES)
    .flatMap(l => l.raw.filter(e => e && typeof e === 'object'));
}
function setNameList(id, raw) {
  const list = nameList(id);
  if (!list) return;
  if (!rmEngine.x) {
    // Until the engine is there, and where it cannot be had: what was given
    // is kept (the typed names are in state.customCandidates already) and
    // read by the engine when it comes — nothing is half done, nothing thrown.
    if (id !== YOUR_NAMES) {
      rmKeepRaw(list, raw);
      const kept = list.raw;
      rmEngineReady.then(ok => { if (ok && list.raw === kept && rmListsSent.get(id) !== list.entries) setNameList(id, kept); });
    }
    return;
  }
  if (id === YOUR_NAMES) {
    rmFillYours();
  } else {
    rmKeepRaw(list, raw);
    list.entries = rm('set_list', { id, raw: list.raw }).entries;
    rmListsSent.set(id, list.entries);
    rmListsEpoch++;
    list.status = 'ready';
    list.error = '';
  }
  if (list.on) namesChanged();
  else rmRenderNames();
}

/** A list was filled, switched, or an entry hidden: every bar's names are
 *  made again and measured. */
function namesChanged() {
  state.namesVersion++;
  rebuildTemplateUnion();
  rmRenderNames();
  calculateAllWidths();
}

/** The names count of a list: its entries, less the hidden. */
function nameListCount(list) {
  let n = 0;
  list.entries.forEach((e, i) => { if (e && !state.hiddenEntries.has(`${list.id}:${i}`)) n++; });
  return n;
}

// Names come one per line or comma-separated, typed or pasted: a comma is
// always a separator, never part of a name.
const splitNames = text => rm('split_names', { s: String(text) });

/** Add names to Your names (shared by every bar); returns how many were new. */
function addCustomNames(names) {
  let added = 0;
  // (a set, not a search of the list per name: 60,000 pasted names took 50 s)
  const have = new Set(state.customCandidates);
  for (const n of names) {
    if (have.has(n)) continue;
    have.add(n);
    state.customCandidates.push(n);
    added++;
  }
  if (added) {
    nameList(YOUR_NAMES).on = true;   // a name just typed is meant to be matched
    setNameList(YOUR_NAMES);
  }
  return added;
}

/** Hide entries from every bar — a whole person, with all their spellings;
 *  a typed name leaves Your names. */
function hideNameEntries(origins) {
  const typed = new Set();
  for (const o of origins || []) {
    if (o.list === YOUR_NAMES) typed.add(o.index);
    else state.hiddenEntries.add(`${o.list}:${o.index}`);
  }
  if (typed.size) {
    state.customCandidates = state.customCandidates.filter((_, i) => !typed.has(i));
    rmFillYours();
  }
  namesChanged();
}

// A pair's name on this bar is only half of the reading. Its origins refer
// to the whole name, including when several lists supplied the same pair.
const readingOrigins = (box, e) => e.kind === 'pair'
  ? e.origins || [e.origin] : barNames(box).names.get(e.name) || [];

/** Hide the entries behind one of a bar's readings (a name, or a pair). */
function hideMatch(boxId, key) {
  const box = typeof utbState !== 'undefined' ? utbState.getBox(boxId) : null;
  if (!box) return;
  const info = getBoxMatchInfo(box);
  const e = [...info.entries, ...info.near].find(x => x.key === key);
  hideNameEntries(readingOrigins(box, e || asEntry(key)));
}

async function fetchNameList(file) {
  const resp = await fetch(assetURL(`plugins/redaction_matching/${file}`));
  if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
  const raw = await resp.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch (parseErr) {
    // Pinpoint the offending spot. Chrome reports "...position N...",
    // Firefox "line N column N"; else the raw message.
    let where = '';
    const posM = /position (\d+)/.exec(parseErr.message);
    const lcM = /line (\d+) column (\d+)/.exec(parseErr.message);
    if (posM) {
      const pos = +posM[1];
      const before = raw.slice(0, pos);
      where = ` (line ${before.split('\n').length}, column ${pos - before.lastIndexOf('\n')})`;
    } else if (lcM) {
      where = ` (line ${lcM[1]}, column ${lcM[2]})`;
    }
    throw new Error(`not valid JSON${where}: ${parseErr.message}`);
  }
  if (!Array.isArray(data)) throw new Error('not an array of entries');
  return data;
}

/** A list that fails to load says so, loudly, rather than matching nothing. */
function showNamesLoadError(msg, what = 'A name list') {
  let banner = document.getElementById('names-load-error');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'names-load-error';
    banner.title = 'Click to dismiss';
    banner.addEventListener('click', () => banner.remove());
    document.body.appendChild(banner);
  }
  banner.textContent = `${what} failed to load — ${msg}`;
}

async function loadNameLists() {
  await Promise.all(NAME_LISTS.map(async ({ id, file }) => {
    try {
      const raw = await fetchNameList(file);
      rmKeepRaw(nameList(id), raw);
      // (the names of a list are made by the engine: with it, or not at all)
      if (await rmEngineReady) setNameList(id, raw);
    } catch (e) {
      const list = nameList(id);
      list.status = 'error';
      list.error = e.message;
      console.error(`[redaction_matching] ${file} failed to load:`, e);
      showNamesLoadError(`${file}: ${e.message}`);
      rmRenderNames();
    }
  }));
}

// ── A bar's names ───────────────────────────────────────────

/** An entry's spellings as values for a pattern: every first × last
 *  spelling (or only the first of each), with each middle name and address
 *  the entry has — when the formats write one (`uses`, the fields they
 *  read; null: all). A first-name spelling that writes the middle name
 *  already ("Jeffrey E." beside "Jeffrey", middle E) is not given it again. */
function nameSpellings(e, aliases, uses = null) {
  return rm('spellings', { e, aliases: [rmEvery(aliases.first), rmEvery(aliases.last)], uses: uses ? [...uses] : null });
}
// (a spellings switch that is not there at all means every spelling, as a default parameter took it; null means the first only)
const rmEvery = v => v === undefined || !!v;

// A bar's settings as the engine reads them (names.rs, Settings).
const rmSettings = s => ({
  formats: s.formats.map(f => ({ pattern: String(f.pattern ?? ''), on: !!f.on })),
  af: rmEvery(s.aliases.first), al: rmEvery(s.aliases.last),
  sw: String(s.startsWith || ''), ew: String(s.endsWith || ''),
  g: s.gender ? [!!s.gender.f, !!s.gender.m, !!s.gender.x] : null,
});
// Where a name came from, as the host says it: { list, index }.
const rmOrigins = (origins, ids) => origins.map(([l, index]) => ({ list: ids[l], index }));

/** Every name the settings make: each enabled list's entries (but the
 *  hidden, and those the gender filter leaves out) in each variant of each
 *  format that is on, through the letter filter → Map name → [{ list,
 *  index }], the entries that wrote it. Both a format and the Text panel may
 *  set capitals: one spelling is kept per name as the bar writes it, with
 *  every entry behind it. */
function makeNames(settings, box = null) {
  return new Map(rmMadeNames(settings, box).names);
}
/** … as every bar that asks for the same names shares them: { names: the Map,
 *  list: its names in order, at, own }. Nobody writes on it. */
function rmMadeNames(settings, box = null) {
  const s = completeNameSettings(settings);
  return rmKeptAnswer('make_names', { ...rmLists(), s: rmSettings(s), upper: !!box?.uppercase, case: rmCaseOf(box) }, r => {
    const ids = state.nameLists.map(l => l.id), names = new Map();
    r.names.forEach((name, k) => names.set(name, rmOrigins(r.origins[k], ids)));
    return { names, list: Object.freeze([...names.keys()]), at: null, own: null };
  });
}
// Most bars of a document ask the same question — the same lists, formats,
// filters and letter case — and the engine's answer to it is the same until it
// is given another list: what is made of the answer is kept by the question,
// word for word.
const rmNamesMade = { epoch: -1, by: new Map() };
function rmKeptAnswer(f, a, make) {
  if (rmNamesMade.epoch !== rmListsEpoch || rmNamesMade.by.size >= 64) { rmNamesMade.by.clear(); rmNamesMade.epoch = rmListsEpoch; }
  const asked = f + JSON.stringify(a);
  let made = rmNamesMade.by.get(asked);
  if (!made) rmNamesMade.by.set(asked, made = make(rm(f, a)));
  return made;
}

// A bar's names, made again when its settings or a list change.
const _barNames = new WeakMap();
function barNames(box) {
  const looked = rmOpen?.names.get(box);
  if (looked) return looked;
  const s = ensureBoxNameSettings(box);
  const key = JSON.stringify([state.namesVersion, box.uppercase, s.formats, !!s.aliases.first, !!s.aliases.last,
    s.startsWith, s.endsWith, ...NAME_GENDERS.map(([k]) => !!s.gender[k])]);
  let c = _barNames.get(box);
  if (!c || c.key !== key) {
    const made = rmMadeNames(s, box);
    c = { key, made, names: made.names, list: made.list };
    _barNames.set(box, c);
    box.candidates = c.list;
  }
  rmOpen?.names.set(box, c);
  return c;
}
// A name's place among a bar's candidates, and the places the user's own names
// have: the engine is told of a bar's names by their places.
const rmPlaces = ({ made }) => (made.at ||= new Map(made.list.map((name, i) => [name, i])));
const rmOwnPlaces = ({ made }) => (made.own ||= made.list.flatMap((name, i) => (made.names.get(name).some(o => o.list === YOUR_NAMES) ? [i] : [])));

/** A bar's candidate names. */
function getBoxCandidates(box) {
  return box ? barNames(box).list : [];
}

/** The names a new bar starts with — embedded_text_viewer's capitals test reads them. */
function rebuildTemplateUnion() {
  state.candidates = [...makeNames(state.nameSettings).keys()];
}

/** The active settings changed: the selected bar's names are made again and
 *  measured — or, with no bar selected, the template's. */
function nameSettingsChanged(box = getSelectedRedaction()) {
  cancelSettingsChange(box);
  if (box && !rmLive(box)) return;
  if (box) calculateWidthsForRedaction(box.id);
  else rebuildTemplateUnion();
  if (box !== getSelectedRedaction()) return;
  rmRenderFilterSummary();
  rmRenderFormatSummary();
  rmRenderFormatCounts();
  rmRenderBar();
}

// Each bar and the defaults have their own pause. Switching selection or
// typing on another bar must not redirect or cancel the first edit.
const _settingsSoon = new Map();
function cancelSettingsChange(box) {
  clearTimeout(_settingsSoon.get(box));
  _settingsSoon.delete(box);
}
function nameSettingsChangedSoon() {
  const box = getSelectedRedaction();
  cancelSettingsChange(box);
  _settingsSoon.set(box, setTimeout(() => nameSettingsChanged(box), 250));
}

/** The active formats and spellings go to every bar, and to new ones. */
function applyNameFormatToAll() {
  const src = getActiveNameSettings(), bars = getRedactionBoxes();
  bars.forEach(ensureBoxNameSettings);
  rmStep('formats of all bars', bars, 'nameSettings', () => {
    ownFormats(src);
    Object.assign(completeNameSettings(state.nameSettings), nameFormatCopy(src));
    for (const box of bars) Object.assign(box.nameSettings, nameFormatCopy(src));
  });
  rebuildTemplateUnion();
  rmRenderFormat();
  calculateAllWidths();
}

// A refiner (when installed) announces, per bar, the letters it found
// sticking out of the bar — slivers of the hidden name itself (the exposed
// "S" of "SARAH"). They are the name's own first / last letters, so they
// become that bar's starts-with / ends-with filter, unless the user typed
// one (place.rs, remnant_filters: an explicit edit, including clearing the
// field, overrides later reads). Generic hook, no plugin named; nothing fires
// without a refiner.
window.PDFHooks?.on('redaction:refined', ({ boxId, remnants } = {}) => {
  if (!Array.isArray(remnants) || typeof utbState === 'undefined') return;
  const box = utbState.getBox(boxId);
  if (!box || box.type !== 'redaction') return;
  const read = () => {
    const s = ensureBoxNameSettings(box);
    const told = which => ({ text: String(s[which] ?? ''), auto: s[`${which}Auto`] === false ? false : s[`${which}Auto`] ? true : null });
    const r = rm('remnant_filters', {
      sw: told('startsWith'), ew: told('endsWith'),
      remnants: remnants.map(x => [typeof x.side === 'string' ? x.side : '', x.text == null ? '' : String(x.text)]),
    });
    if (!r.changed) return;
    for (const [which, now] of [['startsWith', r.sw], ['endsWith', r.ew]]) {
      const was = told(which);
      if (now.text === was.text && (now.auto ?? null) === was.auto) continue;
      s[which] = now.text;
      if (now.auto) s[`${which}Auto`] = true;
      else delete s[`${which}Auto`];
    }
    if (utbState.selectedId === box.id) rmRenderFilter();
    calculateWidthsForRedaction(box.id);
  };
  if (rmEngine.x) read();
  else rmEngineReady.then(ok => { if (ok) read(); });
});

// ── Width calculation ───────────────────────────────────────

// A task of its own for each piece of a long job — a bar, a batch of names —
// so the page answers while every bar of a document is measured (200 bars
// with 2,320 names were 11.7 s without a pause).
// (A message to itself, where the page has them: a timer that sets a timer is
// held back 4 ms by the browser — a second in a tab nobody looks at — and a pass
// over the bars was mostly that wait. What waits meanwhile, a click or a
// frame or another plugin's timer, takes its turn all the same.)
const rmYield = (() => {
  if (typeof MessageChannel !== 'function') return () => new Promise(resolve => setTimeout(resolve, 0));
  let ports = null;
  const waiting = [];
  return () => new Promise(resolve => {
    if (!ports) {
      ports = new MessageChannel();
      ports.port1.onmessage = () => { waiting.shift()?.(); if (!waiting.length) ports.port1.unref?.(); };
    }
    if (!waiting.length) ports.port1.ref?.();       // (Node: a port that listens keeps the process; it does while somebody waits)
    waiting.push(resolve);
    ports.port2.postMessage(0);
  });
})();

async function calculateAllWidths() {
  if (!rmEngine.x && !(await rmEngineReady)) return;
  // a newer pass over every bar takes over from an older one; the shown
  // page's bars go first
  const run = calculateAllWidths.run = (calculateAllWidths.run || 0) + 1;
  const page = state.currentPage;
  const pass = {};   // inspect the other bars' lines for narrowHabit only once per pass
  const boxes = getRedactionBoxes().sort((a, b) => (a.page === page ? 0 : 1) - (b.page === page ? 0 : 1));
  for (const box of boxes) {
    await calculateWidthsForRedaction(box.id, { label: false, pass });
    await rmYield();
    if (run !== calculateAllWidths.run) return;
  }
  updateAllMatchesView(null);
}

// The inter-word space of the bar's line, settled once. The font's natural
// space advance (HarfBuzz) is the truth for a line that is not justified —
// exact, where the page's measured spaces carry rounding and coverage noise —
// and justification only ever stretches spaces above it. So: drop measured
// spaces clearly below natural (a space half under the bar reads small: the
// lone 2.7 among ~4.0s), and look at the median of the rest — around natural
// the line is not justified and takes the exact advance; clearly above, it
// is justified and takes the measured median. The natural advance is taken
// at the line's own face and size (from its embedded spans), so a size
// mismatch cannot skew the comparison.
//
// It is settled again when the bar's face, size or line changes (a space set
// here for a 12 pt regular bar stayed after the bar became 14 pt bold); a
// space the user set by hand stays. And the space between a name's words is
// the bar's face's: a bold bar on a regular line takes the bold face's own
// advance, plus whatever justification added to the line's (Verdana's bold
// space is 5.469 px where the regular is 5.625). And a bar somebody put back to
// the font's own space (the Text panel's "Font's") after it was settled keeps
// that: it was settled again at once, and the box could not be ticked.
const _settledSpace = new WeakMap();   // bar → { key, w, font }: the space this plugin set, for what, and whether the font's was chosen since
const spaceKey = box => `${box.lineId}|${box.fontFamily}|${!!box.bold}|${!!box.italic}|${box.sizePt}|${!!box.kerning}`;
// `stale`: the caller's "this measurement is no longer wanted" — another
// document opened meanwhile: nothing is written, nothing drawn.
async function settleSpaceWidth(box, stale = () => !rmLive(box)) {
  if (!box.lineId) return;
  const mine = _settledSpace.get(box);
  if (box.spaceWidth != null && box.defaultSpaceWidth === false) {
    if (!mine || mine.w !== box.spaceWidth || mine.key === spaceKey(box)) return;   // the user's, or still right
  } else if (mine && (mine.font || mine.key === spaceKey(box))) {
    mine.font = true;
    return;
  }
  const lineSpans = utbState.boxes.filter(b => b.lineId === box.lineId && b.type === 'embedded' && b.baseCharPositions);
  const detected = lineSpans
    .flatMap(b => b.baseCharPositions.filter(cp => cp.c === ' '))
    .map(cp => cp.w || 0)
    .filter(w => w > 0);
  if (!detected.length) return;
  // Source sizes are whole points (12 pt); per-span extraction adds
  // sub-point noise (11.8 on one line, 12.0 on the next) that would leak into
  // the natural space and make same-size lines disagree (3.9 vs 4.0) — so the
  // line's size snaps to the nearest point, per line (a heading keeps its
  // own). sizePt stays in POINTS: the shaper applies the DPI scale itself.
  const lineSizePt = _median(lineSpans.map(b => b.sizePt).filter(s => s > 0));
  const rawSizePt = lineSizePt || box.sizePt;
  const sizePt = rawSizePt ? Math.round(rawSizePt) : rawSizePt;
  const span0 = lineSpans[0];
  const lineFont = span0.fontFamily || box.fontFamily;
  const natural = typeof getNaturalSpaceWidth === 'function'
    ? await getNaturalSpaceWidth({ fontFamily: lineFont, bold: !!span0.bold, italic: !!span0.italic, sizePt, kerning: box.kerning })
    : null;
  // the bar's own face, where it is not the line's: its space, at its size
  const sameFace = lineFont === box.fontFamily && !!span0.bold === !!box.bold && !!span0.italic === !!box.italic;
  const sameSize = !(box.sizePt > 0) || !(rawSizePt > 0) || Math.abs(box.sizePt - rawSizePt) < 0.5;
  const own = natural == null || (sameFace && sameSize) ? natural
    : await getNaturalSpaceWidth({ fontFamily: box.fontFamily, bold: !!box.bold, italic: !!box.italic,
        sizePt: Math.round(box.sizePt), kerning: box.kerning });
  // the bar's face's own space and what justification added to the line's —
  // or, with no font to go by, the line's median (fit.rs, space_width)
  const settled = rm('space_width', { detected: detected.map(w => rmNum(+w)), natural: rmOpt(natural) ?? null, own: rmOpt(own) ?? null });
  const spaceW = rmNumOf(settled.space);
  if (stale()) return;
  box.spaceWidth = spaceW;
  box.defaultSpaceWidth = false;
  box.nativeSpaceWidth = rmNumOf(settled.native);
  _settledSpace.set(box, { key: spaceKey(box), w: spaceW });
  if (typeof renderBox === 'function') renderBox(box);
  if (typeof syncToolbarToBox === 'function' && utbState.selectedId === box.id) syncToolbarToBox(box);
}

// Names are measured by HarfBuzz (text_tool's Shaping.widths) in the bar's
// face, size and style, in image px like box.w — the deterministic shaper
// text_tool draws with (the browser's getBBox() reports fallback-font
// metrics until the page font has laid out). Without ligatures: a producer
// that set none (Word, by default) laid "Groff" at f + f, and HarfBuzz's
// ff / tt ligatures would put such a name half a pixel short of its bar.
// Then, where a reader has read the row, the optional ocrMeasureWidths lays
// the names out in the face that drew the page, and its widths win. A name
// its glyph set cannot draw keeps the HarfBuzz width only when the reader
// measures plain advances. A name gets no width
// rather than a wrong one: the shaper's 0 for a name it could not measure
// fitted every bar narrower than the redactor's padding (a 5.5 px bar fitted
// all 2,885 names), and a font that failed to load said "No name fits" on
// every bar. The shaper says which face measured (`shaped`: a substitute
// when the bar's family or style is not installed — Garamond measured in
// Times New Roman said nothing) and which characters it has no glyph for: a
// name it cannot draw gets no width ("王小明" in Times "fitted" at the
// placeholder's 37.34 px). → { widths, face, rule, how, error, shaped, unshaped }
// `rule`: where the reader did not measure a width at all but laid each name
// into the bar's line, by the rule the page was laid with — a width it gives
// is then the bar's own and how far the name is from fitting.
// Before either: a bar whose edges and letters the PDF itself gives
// (window.pdfMeasureWidths(box, strings) → { widths, face, lacking } or null).
// Its widths are the font's own in the file; a name with a letter that font
// lacks gets none, and no other font is asked.
const RM_SHAPE_BATCH = 1500;   // names per shaping call: a task of ~40 ms where every name has to be shaped
async function measureNames(box, strings) {
  const { w, odd, ...said } = await rmMeasure(box, rmStringsOf(strings));
  return { widths: odd || rmWidthsObject(strings, w), ...said };
}
/** … as numbers: { w: the widths in the strings' order, as doubles (a miss
 *  where a name has none), … }. `odd`: the widths as an object instead, where a
 *  provider gave one that is no number. `pass` keeps what the shaper said for
 *  one pass over the bars: most of them ask for the same names in the same face. */
async function rmMeasure(box, strings, pass = null) {
  const all = strings.all;
  const none = () => { const d = rmDoubles(all.length); for (let i = 0; i < all.length; i++) d.miss(i); return d; };
  let d = null, lacking = new Set();   // lacking: the names that got no width: a letter the face does not have, or a line they cannot be laid into
  let face = null, rule = null, how = null, loosePens = false, open = null, openSide = null, pitch = 0, error = null, shaped = null;
  if (!all.length) return { w: none().f, face, rule, how, loosePens, open, openSide, pitch, error, shaped, unshaped: 0 };
  let odd = null;
  const put = (i, v) => { if (typeof v !== 'number') odd ||= {}; d.f[i] = v; if (odd) odd[i] = v; };
  // (the odd widths by their names, over the others)
  const oddly = () => odd && Object.assign(rmWidthsObject(all, d.f), Object.fromEntries(Object.entries(odd).filter(([i]) => !rmMissing(d.f, +i)).map(([i, v]) => [all[i], v])));
  const given = typeof pdfMeasureWidths === 'function' ? pdfMeasureWidths(box, all.map(c => caseName(box, c))) : null;
  if (given) {
    d = none();
    all.forEach((_, i) => { if (given.widths[i] > 0) put(i, given.widths[i]); });
    return { w: d.f, odd: oddly(), face: given.face, rule, how, loosePens, open, openSide, pitch, error, shaped: { family: given.face, style: 'regular' }, unshaped: given.lacking };
  }
  // letter-spacing (rare on redactions) adds a fixed advance between every
  // pair of glyphs; the shaper does not model it, so it is folded in
  const lsPx = box.letterSpacing ? box.letterSpacing * GEO.docPtToPx(box.sizePt) : 0;
  const spaced = (c, w) => (lsPx ? w + lsPx * Math.max(0, caseName(box, c).length - 1) : w);
  // a manual Space W. replaces the font's own space advance between words
  const manualSpace = box.spaceWidth != null && box.defaultSpaceWidth === false;
  try {
    if (typeof Shaping === 'undefined') error = 'no shaper on the page';
    const asked = error ? null : {
      family: box.fontFamily,
      bold: !!box.bold,
      italic: !!box.italic,
      size: box.sizePt,          // POINTS — the shaper applies the DPI scale
      scale: GEO.docScale(),     // px-per-pt × 100 for this document
      kerning: box.kerning,
      ligatures: false,
      space_width: manualSpace ? box.spaceWidth : null,
      report: true,
      chars: false,              // the widths alone, not where each letter stands
    };
    // (the same strings of the same bar's case in the same face: the shaper has said it in this pass)
    const known = asked && pass && ((pass.shaped ||= new Map()).get(strings) || pass.shaped.set(strings, new Map()).get(strings));
    const as = known && JSON.stringify([asked, lsPx, box.uppercase]), was = known?.get(as);
    if (was) ({ d, lacking, shaped } = was);
    else d = none();
    for (let k = 0; !was && !error && k < all.length; k += RM_SHAPE_BATCH) {
      if (k) await rmYield();
      const part = all.slice(k, k + RM_SHAPE_BATCH);
      const data = await Shaping.widths({ strings: part.map(c => caseName(box, c)), ...asked });   // as the bar writes them
      shaped ||= data?.face || null;
      part.forEach((c, i) => {
        const r = data?.results?.[i], w = r?.width;
        if (r?.error) error ||= String(r.error);
        else if (r?.missing?.length) lacking.add(c);
        else if (Number.isFinite(w) && w > 0) put(k + i, spaced(c, w));
      });
    }
    if (known && !was && !error && !odd) known.set(as, { d, lacking, shaped });
  } catch (e) {
    console.warn('[redaction_matching] candidate widths failed', e);
    error = String(e?.message || e);
  }
  if (typeof ocrMeasureWidths === 'function') {
    try {
      const r = await ocrMeasureWidths(box, all.slice());
      if (r && Array.isArray(r.widths)) {
        // (what the shaper said is kept for the pass: the reader's goes over a copy)
        const said = d;
        d = rmDoubles(all.length);
        if (said) d.f.set(said.f); else for (let i = 0; i < all.length; i++) d.miss(i);
        lacking = new Set(lacking);
        // Every layout rule returns the bar width plus a signed offset.
        // Only plain advances take letter spacing or a HarfBuzz fallback.
        rule = r.rule || null;
        all.forEach((c, i) => {
          if (rule ? Number.isFinite(r.widths[i]) : r.widths[i] != null) {
            put(i, rule ? r.widths[i] : spaced(c, r.widths[i]));
            lacking.delete(c);
          } else if (rule) {
            d.miss(i);
            lacking.add(c);
          }
        });
        face = r.face || null;
        // a page whose letters stand a little off the font's own widths: the reader says so (a printer's grid moved them, by the look of it)
        loosePens = !!r.loosePens;
        // A line end without an anchor, or a neighbour behind a tab.
        open = r.open || null;
        openSide = r.openSide || null;
        pitch = r.pitch || 0;
        // how the reader laid them: the line justified, the readings it tried
        // beside each name, and by which a name fits where not by the first;
        // far: the side with no letters, whose end the paragraph gave
        if (rule) {
          how = { justified: !!r.justified, readings: r.readings || [], reads: {}, ...(r.far ? { far: r.far } : {}) };
          if (Number.isFinite(r.lineLimit) && r.lineLimit >= 0) {
            how.lineLimit = r.lineLimit;
            if (r.loose) how.loose = true;
          }
          all.forEach((c, i) => { if (r.reads?.[i]) how.reads[c] = r.reads[i]; });
        }
      }
    } catch (e) {
      console.warn('[redaction_matching] page-face widths failed', e);
    }
  }
  d ||= none();
  if (error && d.f.some((_, i) => !rmMissing(d.f, i))) error = null;   // what was measured counts; a failure is the case of none
  return { w: d.f, odd: oddly(), face, rule, how, loosePens, open, openSide, pitch, error, shaped, unshaped: lacking.size };
}

// A typed name is tried separately. Use the evidence returned by that call,
// even when the list is empty or still being measured.
function widthFields({ widths, face, rule, how, loosePens, open, openSide, pitch, error, shaped, unshaped }) {
  return { widths, widthFace: face, widthRule: rule, widthHow: how, widthLoosePens: loosePens,
    widthOpen: open, widthOpenSide: openSide, widthPitch: pitch, widthError: error, shapedFace: shaped, unshaped };
}

// The open document's generation: work still running for another document's
// bars (a measurement, a scoring) stops when it finds a newer one, and draws
// nothing — its bar was labelled onto the next document's page 1.
let rmDocGen = 0;
window.PDFHooks?.on('document:opening', () => {
  rmDocGen++;
  rmForgetPages();
  rmWhere.clear();
  rmUi.measuring.clear();
  for (const timer of _measureSoon.values()) clearTimeout(timer);
  _measureSoon.clear();
  for (const box of _settingsSoon.keys()) cancelSettingsChange(box);
});
// a bar still in the model (not another document's, not deleted)
const rmLive = box => typeof utbState === 'undefined' || rmBox(box.id) === box;

const _measurement = new WeakMap();  // bar → its latest request, including while it is in flight
const _scoring = new WeakMap();
const _measuredKey = new WeakMap();   // bar → the names its widths were measured for
// A half can appear or disappear when only the other bar's format, aliases
// or filter changes. The two sides still have separate faces and widths.
function rmWidthsKey(box, link = linkFor(box)) {
  const own = barNames(box).key;
  return link ? JSON.stringify([own, link.role, link.other.id, barNames(link.other).key]) : own;
}
const rmGeometry = b => `${b.page}|${b.x}|${b.y}|${b.w}|${b.h}`;
function rmMoved(box) {
  const here = rmGeometry(box), measured = _measurement.get(box), scored = _scoring.get(box);
  return (measured && measured.geometry !== here) || (scored && scored.geometry !== here);
}

// Undo restores fields onto the same object. The pixels and the line that
// supplied its widths belong to the old rectangle, even with the same names.
function rmForgetGeometry(box) {
  _measurement.delete(box);
  _scoring.delete(box);
  rmUi.measuring.delete(box.id);
  box.verdicts = null;
  rmLookAgain();
  // Keep plain advances for the live resize preview. A whole-line offset
  // against the old width cannot even be used for that.
  if (rmResizing === box.id && !box.widthRule) return;
  _measuredKey.delete(box);
  Object.assign(box, widthFields({ widths: {} }));
  rmLookAgain();
}

/** Measure a bar's names (and its half of every pair it may form), judge
 *  them against the page, and label the bar. */
async function calculateWidthsForRedaction(boxId, { label = true, pass = {} } = {}) {
  if (!rmEngine.x && !(await rmEngineReady)) return;
  await document.fonts.ready;
  const box = rmBox(boxId);
  if (!box || box.type !== 'redaction') return;
  clearTimeout(_measureSoon.get(boxId));
  _measureSoon.delete(boxId);
  if (rmMoved(box)) rmForgetGeometry(box);
  const request = { geometry: rmGeometry(box) };
  _measurement.set(box, request);
  const gen = rmDocGen;
  const stale = () => _measurement.get(box) !== request || gen !== rmDocGen || !rmLive(box) || request.geometry !== rmGeometry(box);
  rmUi.measuring.add(box.id);
  try {
    try { await settleSpaceWidth(box, stale); }
    catch (e) { console.warn('[redaction_matching] space width failed', e); }
    if (stale()) return;
    // A bar that forms a name with another (linkFor) also needs its half of
    // every person measured. Settle both formats before deriving either half.
    const { link, key, strings } = rmLook(() => {
      const link = linkFor(box);
      for (const b of link ? [box, link.other] : [box])
        if (settleField(b, pass) && utbState.selectedId === b.id) rmRenderFormat();
      const list = getBoxCandidates(box), persons = link && (link.role === 'first' ? pairPersons(box, link.other) : pairPersons(link.other, box));
      return { link, key: rmWidthsKey(box, link), strings: rmStrings(list, persons, link?.role) };
    });
    const { w, odd, ...measured } = await rmMeasure(box, strings, pass);
    if (stale() || key !== rmWidthsKey(box)) return;
    Object.assign(box, widthFields({ ...measured, widths: odd || {} }));
    if (strings.odd) box.widths = odd || rmWidthsObject(strings.all, w);
    else if (!odd) rmHoldWidths(box, strings, w);
    _measuredKey.set(box, key);
    // A document pass visits both bars. A single edit must also measure
    // the other side when its pool changed, even if it was previously empty.
    const refresh = label && link && rmResizing !== link.other.id &&
      (rmMoved(link.other) || _measuredKey.get(link.other) !== rmWidthsKey(link.other));
    if (refresh) {
      await calculateWidthsForRedaction(link.other.id, { label: false, pass });
      if (stale() || key !== rmWidthsKey(box)) return;
    }
    await scoreMatches(box);
    if (stale()) return;
    // A partner with unchanged widths may now have new pairs to judge.
    // A measurement already in progress handles its own scoring.
    if (!refresh && link && !rmUi.measuring.has(link.other.id) && rmHasWidths(link.other))
      await scoreMatches(link.other);
    const wanted = rmLook(() => {
      if (stale() || key !== rmWidthsKey(box)) return false;
      if (!label) return true;
      labelBar(box);
      if (link) {
        labelBar(link.other);
        if (unjudged(link.other)) rmScoreSoon(link.other.id);
      }
      // … and what the bar that hides the same text shows
      const twin = twinBar(box);
      if (twin && rmHasWidths(twin)) labelBar(twin);
      return true;
    });
    if (!wanted) return;
  } finally {
    if (_measurement.get(box) === request && gen === rmDocGen) rmUi.measuring.delete(box.id);
  }
  if (label && unjudged(box)) rmScoreSoon(box.id);     // (a pass over every bar sees to it at its end)
  const sel = utbState.selectedId;
  if (sel === box.id || (sel != null && linkFor(box)?.other.id === sel)) rmRenderBar();
  else rmOverviewSoon();
}
// With no bar selected the panel lists the document's bars by how each is
// measured (rmOverviewHtml): drawn again, a moment later, when one changed.
window.PDFHooks?.on('document:source', () => rmOverviewSoon());
let _overviewSoon = 0;
function rmOverviewSoon() {
  if (_overviewSoon || getSelectedRedaction()) return;
  _overviewSoon = setTimeout(() => { _overviewSoon = 0; if (!getSelectedRedaction()) rmRenderBar(); }, 200);
}

// Coalesce restores and panel refreshes. The resize handler itself requests
// a full measurement on release, after the last live preview.
const _measureSoon = new Map();
function rmMeasureSoon(id) {
  if (rmResizing === id || _measureSoon.has(id)) return;
  _measureSoon.set(id, setTimeout(() => {
    _measureSoon.delete(id);
    if (rmResizing !== id) calculateWidthsForRedaction(id);
  }, 0));
}

// ── Matches: which names fit a bar ──────────────────────────
// Whose edges a bar has, the tolerance in force and the range a name may
// measure in and still fit are the engine's (fit.rs — the pen lattice, what a
// refiner's anchors leave open, a printer's grid, the redactor's padding, each
// with the measurement it rests on). The host asks, with the bar's view.

/** Everything the bar alone says (fit.rs, Facts): its grade, whose edges it
 *  has, the tolerance in force, its width as the black bounds it. */
function rmFacts(box) {
  const look = rmOpen;
  if (!look) return rmAsk('facts', box);
  // (in a run over the whole document, every bar's in one question)
  if (look.whole && !look.facts.size) {
    const bars = look.bars ||= getRedactionBoxes(), all = rmAsk('all_facts', null);
    if (look === rmOpen) bars.forEach((b, i) => { if (!look.facts.has(b)) look.facts.set(b, all[i]); });
  }
  let facts = look.facts.get(box);
  if (!facts) look.facts.set(box, facts = rmAsk('facts', box));
  return facts;
}
const rmSideOf = side => (side === 'left' ? 0 : 1);
// A number the engine works with, where the panel quotes it (fit.rs).
const rmK = name => rmEngine.defs.consts[name];

// A printer can disprove a pen the refiner found, even between two words.
const rmDetachedEdge = (box, side) => rmFacts(box).detached[rmSideOf(side)];
// Is the edge a letter's own?
const rmAnchor = (box, side) => rmFacts(box).anchor[rmSideOf(side)];
// A pen across a gap can put the refined box beyond the black. Keep the
// detected edge on that side, without moving the user's box.
function rmBarWidth(box) {
  return rmNumOf(rmFacts(box).width);
}
/** Is the refiner's word still about this bar? Not once somebody moved or resized
 *  it: its edges are where they put them, whatever stood beside the old ones. */
const rmRefinedHere = box => rmFacts(box).here;
/** Are both of the bar's edges a refiner's pens, with nothing left to guess?
 *  Set on box.refineInfo; a bar moved or resized since is no longer exact. */
function exactAnchors(box) {
  return rmFacts(box).exact;
}
/** Is the bar judged to the pens? Where its anchors are exact — and where a
 *  reader laid each name into the bar's line (box.widthRule), or its paragraph
 *  gave the line's other end (box.widthHow.far). */
function penExact(box) {
  return rmFacts(box).pens;
}
/** What a pen-exact bar leaves a name. */
function penTolerance(box) {
  return rmNumOf(rmFacts(box).pen);
}

// The Tolerance field's value where it is empty (the engine's default for a
// bar without one is the same: engine.test.mjs holds the two together).
const RM_DEFAULT_TOLERANCE_PX = 3;
/** The tolerance in force: the pens' when the width is pen-exact
 *  (a tighter user field still wins), else the user's pixel field. */
function effectiveTolerance(box) {
  return rmNumOf(rmFacts(box).tol);
}

/** The widest padding seen on the document's pen-exact bars, px — null until
 *  enough sides say it. */
function seenPadding() {
  return rmNumOf(rmAsk('seen_padding', null));
}
/** How much narrower (`under`) and wider (`over`) than the bar a name may
 *  measure and still fit. */
function fitRange(box) {
  const r = rmAsk('fit_range', box);
  return { over: rmNumOf(r.over), under: rmNumOf(r.under) };
}
// Compare at the bar's scale. Subtracting the bar from a width exactly on
// the limit can round the difference above it (e.g. 96.135 - 96).
const fitsRange = (r, measured, bar) => !!rmEngine.x.rm_fits(r.over, r.under, measured, bar);

// Page-pixel verdicts as the engine counts them: none, consistent,
// no-evidence, contradicted, and anything else a tester may say.
const RM_VERDICTS = [null, 'consistent', 'no-evidence', 'contradicted'];
const rmVerdictCode = v => (!v ? 0 : v === 'consistent' ? 1 : v === 'no-evidence' ? 2 : v === 'contradicted' ? 3 : 4);
const verdictOf = (box, name) => box.verdicts?.[name]?.verdict || null;

// ── Two bars, one name ──────────────────────────────────────
// A name can be redacted as two bars: its halves a space apart on one row
// ("[Nadia] [Marcinkova]"), or split by a line break ("…, [Nadia]" ending
// one row and "[Marcinkova], …" opening the next). A refiner's verdict on
// each bar tells the two cases apart (link.rs). Either way the two bars are
// read as ONE entry, each half within its own bar's fit range; the gap
// between them is detector ink, not a measured pen, so the halves are never
// summed across it. Pair readings sit beside the single readings, and
// picking one pins both bars. Without a refiner no bar is ever linked.

function emPx(box) {
  return rmNumOf(rmFacts(box).em);
}
// A bar with nothing readable on `side`: no word and no sibling bar.
const openSide = (b, side) => rmAsk('open_side', b, { side });

/** The bar this one forms a name with — { other, role, kind } or null.
 *  `role` is this bar's place in reading order ('first' | 'last'); `kind` is
 *  'row' (a space apart) or 'line' (split over a line break). */
function linkFor(box, boxes = null) {
  if (!box.refineInfo) return null;       // (no refiner's word, no link: not worth the asking)
  if (rmOpen && !boxes) return rmRelations(box).link;
  const r = rmAsk('link_for', box, null, { boxes });
  return r ? { other: rmBarOf(box, r), role: r.role, kind: r.kind } : null;
}

/** A bar's link and its twin: { link, twin }, each null where there is none
 *  (rank.rs, relations; link.rs, page_relations). In a run of questions they
 *  are asked once — of all the bars of a page at once, where the run is about
 *  the whole document. */
function rmRelations(box) {
  const look = rmOpen;
  if (look?.relations.has(box)) return look.relations.get(box);
  const page = look?.whole && box.page === box.page ? look.page(rmPageToken(box.page)) : null;
  if (page && !page.related) {
    const said = rmAsk('page_relations', null, { page: rmPageToken(box.page) }), bar = i => (i < 0 ? null : page.bars[i] ?? null);
    page.related = true;
    page.bars.forEach((b, i) => {
      const r = said[i];
      if (!look.relations.has(b)) look.relations.set(b, { link: r && r[0] >= 0 ? { other: bar(r[0]), role: r[1] ? 'last' : 'first', kind: r[2] ? 'line' : 'row' } : null, twin: r ? bar(r[3]) : null });
    });
    if (look.relations.has(box)) return look.relations.get(box);
  }
  const r = rmAsk('relations', box);
  const of = { link: r.link ? { other: rmBarOf(box, r.link), role: r.link.role, kind: r.link.kind } : null, twin: rmBarOf(box, r.twin) };
  look?.relations.set(box, of);
  return of;
}

// The halves a format's variant writes on two bars: everything before and
// after the space between the given names and the last name (pattern.rs,
// variant_halves) — or null where the names are joined by anything else.
function nameVariantHalves(p) {
  return rm('variant_halves', { variant: p });
}

// Every entry as the two halves the bars could show: under the formats on
// either bar, every spelling either bar asks for, each half through its own
// bar's letter filter — and only an entry both bars' gender filters let
// through, as it is one person (names.rs, pair_persons).
const _pairPersons = new WeakMap();
function pairPersons(A, B) {
  const key = `${B.id}|${barNames(A).key}|${barNames(B).key}`;
  const hit = _pairPersons.get(A);
  if (hit && hit.key === key) return hit.out;
  const sA = ensureBoxNameSettings(A), sB = ensureBoxNameSettings(B), ids = state.nameLists.map(l => l.id);
  // (the two bars' switches are joined before they are read — `a || b`, then a
  // switch that is not there means every spelling — and the engine is told the result for both)
  const af = rmEvery(sA.aliases.first || sB.aliases.first), al = rmEvery(sA.aliases.last || sB.aliases.last);
  const a = { ...rmLists(), a: { s: { ...rmSettings(sA), af, al }, case: rmCaseOf(A) }, b: { s: { ...rmSettings(sB), af, al }, case: rmCaseOf(B) } };
  // (two bars that ask the same as two others share the answer: nobody writes on it)
  const out = rmKeptAnswer('pair_persons', a, said => said.map(p => {
    // one reading per spelling; a list that holds the person twice gives it
    // every entry, so hiding it hides them all
    const origins = rmOrigins(p.origins, ids);
    return { first: p.first, last: p.last, origin: origins[0], origins };
  }));
  _pairPersons.set(A, { key, out });
  return out;
}

// What a list of pair persons is made of, found once a list: the halves on
// either bar in the persons' order, whose each half is, and which persons the
// user's own lists wrote.
const _halves = new WeakMap();
function rmHalves(persons) {
  let h = _halves.get(persons);
  if (!h) {
    const whose = list => { const by = new Map(); list.forEach((s, k) => { const at = by.get(s); if (at) at.push(k); else by.set(s, [k]); }); return by; };
    const first = persons.map(p => p.first), last = persons.map(p => p.last);
    _halves.set(persons, h = { first, last, whose: { first: whose(first), last: whose(last) }, own: persons.flatMap((p, k) => (p.origins.some(o => o.list === YOUR_NAMES) ? [k] : [])) });
  }
  return h;
}

/** The strings this bar has to have measured for its pair readings: its
 *  own half of every entry. */
function halfStrings(box, link) {
  const A = link.role === 'first' ? box : link.other;
  const B = link.role === 'first' ? link.other : box;
  return [...rmHalves(pairPersons(A, B)).whose[link.role].keys()];
}

// ── A bar's widths ──────────────────────────────────────────
// `box.widths` is an object, name → px, and anybody may read it or write on
// it. The matcher reads it for every name each time a bar is labelled, and
// looking three thousand names up was most of what a label cost. So a
// measurement leaves the widths on the bar as numbers in the order the names
// were measured in, and `box.widths` as a property that makes the object the
// moment somebody asks for it: from then on the bar has that object and
// nothing else, as ever, and what is written on it is what counts. What nobody
// has seen nobody has changed — so the numbers are never compared with
// anything, and never stale.
const _held = new WeakMap();           // bar → { strings, w } while its widths are held as numbers
const rmHeldWidths = box => (Object.getOwnPropertyDescriptor(box, 'widths')?.get === rmWidthsGet ? _held.get(box) : undefined);
function rmWidthsGet() {
  const held = _held.get(this), widths = held ? rmWidthsObject(held.strings.all, held.w) : {};
  rmWidthsSet.call(this, widths);
  return widths;
}
function rmWidthsSet(widths) {
  _held.delete(this);
  Object.defineProperty(this, 'widths', { value: widths, writable: true, enumerable: true, configurable: true });
}
// (bars measured alike hold the same numbers, and what was found in them: nobody writes on them)
const _numbers = new WeakMap();        // the numbers → { strings, w, by: list → its widths among them }
function rmHoldWidths(box, strings, w) {
  let held = _numbers.get(w);
  if (!held || held.strings !== strings) _numbers.set(w, held = { strings, w, by: new Map(), any: w.some((_, i) => !rmMissing(w, i)) });
  _held.set(box, held);
  Object.defineProperty(box, 'widths', { get: rmWidthsGet, set: rmWidthsSet, enumerable: true, configurable: true });
}
function rmWidthsObject(all, w) {
  const widths = {};
  all.forEach((s, i) => { if (!rmMissing(w, i)) widths[s] = w[i]; });
  return widths;
}
/** Has a bar any width at all? */
const rmHasWidths = box => { const held = rmHeldWidths(box); return held ? held.any : !!Object.keys(box.widths || {}).length; };
/** A name's width on a bar: undefined where it has none. */
function rmWidthOf(box, name) {
  const held = rmHeldWidths(box);
  if (!held) return box.widths?.[name];
  const i = rmPlaceIn(held.strings, name);
  return i === undefined || rmMissing(held.w, i) ? undefined : held.w[i];
}

/** The strings a bar has measured, told once: its candidates, and its halves of
 *  the pair persons where it is linked. Shared by the bars that ask for the
 *  same: { all: every string once, list: the candidates, the first n of them,
 *  at: string → place, in: list → places }. */
const _strings = new WeakMap();        // the candidates' list → { alone, by: persons → { first, last } }
function rmStrings(list, persons = null, role = null) {
  let of = _strings.get(list);
  if (!of) _strings.set(list, of = { alone: null, by: new WeakMap() });
  if (!persons) return of.alone ||= rmStringsOf(list, list.length);
  let by = of.by.get(persons);
  if (!by) of.by.set(persons, by = {});
  return by[role] ||= rmStringsOf([...new Set([...list, ...rmHalves(persons)[role]])], list.length, list);
}
// (`odd`: a name that is a property of every object — "constructor", "__proto__" —
// reads as something where nothing was measured; such a bar keeps the plain object)
const rmStringsOf = (all, n = 0, list = all) => ({ all, list, n, at: null, in: new WeakMap(), odd: all.some(s => s in Object.prototype) });
const rmPlaceIn = (strings, s) => (strings.at ||= new Map(strings.all.map((x, i) => [x, i]))).get(s);
function rmPlacesIn(strings, list) {
  let places = strings.in.get(list);
  if (!places) strings.in.set(list, places = Int32Array.from(list, s => rmPlaceIn(strings, s) ?? (s in Object.prototype ? -2 : -1)));
  return places;
}

/** What a bar has measured of a list of names, in their order, as doubles —
 *  a miss where it has none. `nil`: a width that is null is none (a twin's);
 *  else it reads as JavaScript's `+null` does. */
function rmWidthsFor(box, list, nil = false) {
  const held = rmHeldWidths(box);
  if (held) {
    if (held.strings.n && held.strings.list === list) return held.w.subarray(0, held.strings.n);
    // (kept: neither the numbers nor a list that was made once changes)
    let of = held.by.get(list);
    if (!of) {
      const places = rmPlacesIn(held.strings, list), d = rmDoubles(list.length);
      places.forEach((p, i) => { if (p === -1) d.miss(i); else if (p < 0) d.f[i] = NaN; else rmCopyDouble(held.w, p, d.f, i); });
      held.by.set(list, of = d.f);
    }
    return of;
  }
  const widths = box.widths || {}, d = rmDoubles(list.length);
  for (let i = 0; i < list.length; i++) {
    const w = widths[list[i]];
    if (w === undefined || (nil && w === null)) d.miss(i); else d.f[i] = +w;
  }
  return d.f;
}
/** The page's verdicts on the halves of pair persons on a bar, as codes in
 *  their order — null where it has judged nothing. */
function rmHalfVerdicts(box, persons, role) {
  const said = box?.verdicts && Object.keys(box.verdicts);
  if (!said?.length) return null;
  const whose = rmHalves(persons).whose[role], codes = new Float64Array(persons.length);
  for (const s of said) {
    const code = rmVerdictCode(verdictOf(box, s));
    if (code) for (const k of whose.get(s) || []) codes[k] = code;
  }
  return codes;
}
// A pair reading as the panel shows it on a bar: this bar's half, the other's beside it.
const rmPairEntry = (p, diff, link, mine) => ({
  key: `pair:${p.first}|${p.last}`, kind: 'pair', full: `${p.first} ${p.last}`, first: p.first, last: p.last,
  name: mine ? p.first : p.last, partnerName: mine ? p.last : p.first,
  partnerId: link.other.id, link: link.kind, diff, origin: p.origin, origins: p.origins,
});
// A bar's place among the bars of its page, as the engine is given them.
const rmPlaceOf = bar => (rmOpen ? rmOpen.page(rmPageToken(bar.page)) && rmOpen.placeOf(bar) : undefined)
  ?? (typeof utbState !== 'undefined' ? utbState.boxes : []).filter(b => b.type === 'redaction' && b.page === bar.page).indexOf(bar);

/** This bar's pair readings — entries whose first half fits the first bar
 *  and whose second half fits the second — as entries showing this bar's
 *  half. Empty until both bars have measured their halves. */
function pairReadings(box, link = linkFor(box)) {
  const i = link ? rmPlaceOf(link.other) : -1;
  if (i < 0) return [];
  const mine = link.role === 'first', A = mine ? box : link.other, B = mine ? link.other : box;
  const persons = pairPersons(A, B), { first, last } = rmHalves(persons), nums = rmPieces();
  const pa = nums.add(rmWidthsFor(A, first)), pb = nums.add(rmWidthsFor(B, last));
  return rmAsk('pair_readings', box, { link: { i, role: link.role, kind: link.kind }, pa, pb }, { nums })
    .map(([k, diff]) => rmPairEntry(persons[k], rmNumOf(diff), link, mine));
}

/** A reading's page verdict. A pair is judged on both bars: contradicted
 *  anywhere is contradicted, consistent on both is consistent, otherwise
 *  no evidence — null while neither half has been scored (rank.rs). */
function entryVerdict(box, e) {
  if (e.kind !== 'pair') return verdictOf(box, e.name);
  const other = rmBox(e.partnerId);
  return RM_VERDICTS[rmEngine.x.rm_verdict(1, rmVerdictCode(verdictOf(box, e.name)), rmVerdictCode(other ? verdictOf(other, e.partnerName) : null))] ?? null;
}

/** Readings that fit the bar, best first: by page verdict when a hypothesis
 *  tester scored them, then the user's own names on a page nobody read, then
 *  a pair before a single name, then a fit before a near miss, then
 *  closeness (rank.rs, match_info). In Times many names share a width to the
 *  font unit ("SARAH KELLEN" 15416/2048 em, "JUSTIN NELSON" 15417), so this
 *  is a list, not a winner. Returns { entries, matches, near, tol, loose,
 *  link }: `entries` are the readings ({ key, kind: 'single' | 'pair', name,
 *  full, diff, … }), `matches` the names they show on this bar. When nothing
 *  fits the pen-exact width, the nearest single names within the user's pixel
 *  tolerance are returned with loose = true — as near misses, never fits.
 *
 *  The names stay here: the engine is told what the bar has measured for
 *  each, in the candidates' order — the widths, the twin bar's widths, the
 *  page's verdicts, and the same for the halves of a linked pair — and
 *  answers with their places. */
function getBoxMatchInfo(box) {
  return rmLook(() => {
    const q = rmReadingsAsked(box), { list, link, persons, mine } = q;
    const r = rmAsk('match_info', box, q.a, { nums: q.nums });
    const single = ([i, diff], near) => ({ key: list[i], kind: 'single', name: list[i], full: list[i], diff: rmNumOf(diff), near });
    const made = [r.fits.map(x => single(x, false)), r.pairs.map(([k, diff]) => rmPairEntry(persons[k], rmNumOf(diff), link, mine)), r.near.map(x => single(x, true))];
    const entries = r.order.map(([which, k]) => made[which][k]);
    // (where nothing fits, the list is the near misses themselves, as they were sorted)
    return { entries, matches: entries.map(e => e.name), near: r.loose ? entries : made[2], tol: rmNumOf(r.tol), loose: r.loose, link };
  });
}
/** What the engine is told when it is asked for a bar's readings (match_info,
 *  label_bar): the arguments `a`, the doubles beside them, and what its answer
 *  is about — the candidates, the bar's link, the pair persons. */
function rmReadingsAsked(box) {
  const c = barNames(box), { list } = c, { link, twin } = rmRelations(box);
  const mine = link?.role === 'first', A = link && (mine ? box : link.other), B = link && (mine ? link.other : box);
  const persons = link ? pairPersons(A, B) : [], nums = rmPieces();
  const a = { link: link && { i: rmPlaceOf(link.other), role: link.role, kind: link.kind }, twin: twin ? rmPlaceOf(twin) : null, w: nums.add(rmWidthsFor(box, list)), own: rmOwnPlaces(c), v: [] };
  if (box.verdicts) {
    const at = rmPlaces(c);
    for (const name of Object.keys(box.verdicts)) {
      const i = at.get(name), code = i === undefined ? 0 : rmVerdictCode(verdictOf(box, name));
      if (code) a.v.push([i, code]);
    }
  }
  // (a name the twin was not measured with, or not yet, is judged here alone)
  if (twin) a.tw = nums.add(rmWidthsFor(twin, list, true));
  if (persons.length) {
    const halves = rmHalves(persons), [here, there] = mine ? ['first', 'last'] : ['last', 'first'];
    a.pa = nums.add(rmWidthsFor(A, halves.first));
    a.pb = nums.add(rmWidthsFor(B, halves.last));
    a.pown = halves.own;
    const pv = rmHalfVerdicts(box, persons, here), po = rmHalfVerdicts(rmBox(link.other.id), persons, there);
    if (pv) a.pv = nums.add(pv);
    if (po) a.po = nums.add(po);
  }
  return { a, nums, list, link, persons, mine };
}
/** A bar's label where no pin has a say, in one question (rank.rs, label_bar):
 *  { shown: the name it shows, written, v, tone, align, n, standing, loose },
 *  n the readings listed and `standing` those the page has not ruled out. */
function rmLabel(box) {
  const kept = rmOpen?.labels.get(box);
  if (kept) return kept;
  const { a, nums, list, persons, mine } = rmReadingsAsked(box);
  a.tester = typeof ocrTestHypothesis === 'function';
  // (a bar of a page the engine has is told by its place)
  const look = rmOpen, page = look && rmPageToken(box.page);
  let r;
  if (look?.placeOf(box) !== undefined) {
    const was = rmCtx;
    rmCtx = rmAsked = { box, look };
    try { r = rm('label_bar', { ...a, page }, nums); } finally { rmCtx = was; }
  } else r = rmAsk('label_bar', box, a, { nums });
  const [which, k] = r.shown || [];
  r.shown = r.shown ? (which === 1 ? (mine ? persons[k].first : persons[k].last) : list[k]) : null;
  if (rmOpen === look) look?.labels.set(box, r);
  return r;
}

function getBoxMatches(box) {
  return getBoxMatchInfo(box).matches;
}

// ── Page-pixel verdicts (optional seam) ─────────────────────
// A hypothesis tester may define window.ocrTestHypothesis(box, name) →
// { verdict: 'consistent' | 'contradicted' | 'no-evidence', open, edge,
//   unexplained, … } | null   (ocr_tool over tol0's engine/hypothesis.js —
// guide/plugins/redaction-refiner/pixel-evidence-plan.md). It draws the name
// where the refiner put the bar and lets the page bytes outside the bar's
// body contradict it. Every name a reading shows on this bar is tested — a
// pair's half on its own bar, so the halves are judged independently and
// never summed across the gap. Verdicts live on box.verdicts and are made
// again with the widths; without a provider nothing runs.
// Only the newest scoring of a bar writes its verdicts: an older one that
// finishes later (the bar moved and was measured again meanwhile) used to
// leave the old geometry's verdicts on it. `keep`: the bar is where it was —
// only the names not judged yet are tested (a wider tolerance let them in, or
// they were left for later).
// Later: where each name was laid into the bar's line, a near miss can change
// nothing the bar shows (getBoxMatchInfo). There are several times as many of
// them as of fits, so every bar gets its answer first; `keep` then judges them.
const laidIn = box => rmFacts(box).laid;
const RM_BREATHE_MS = 12;                               // the page stays usable: no longer than this at a stretch
async function scoreMatches(box, { keep = false } = {}) {
  const request = { geometry: rmGeometry(box) };
  keep = keep && _scoring.get(box)?.geometry === request.geometry;
  _scoring.set(box, request);
  const gen = rmDocGen;
  const current = () => _scoring.get(box) === request && gen === rmDocGen && request.geometry === rmGeometry(box);
  if (!keep) box.verdicts = null;
  if (typeof ocrTestHypothesis !== 'function') return;
  const { entries, near } = getBoxMatchInfo(box);
  const verdicts = keep ? { ...(box.verdicts || {}) } : {};
  let since = performance.now();
  for (const name of new Set([...entries, ...(laidIn(box) && !keep ? [] : near)].map(e => e.name))) {
    if (keep && name in verdicts) continue;
    if (performance.now() - since > RM_BREATHE_MS) { await rmYield(); since = performance.now(); if (!current()) return; }
    try { verdicts[name] = await ocrTestHypothesis(box, name); }
    catch (e) { console.warn('[redaction_matching] hypothesis test failed for', name, e); verdicts[name] = null; }
    if (!current()) return;
  }
  if (current()) box.verdicts = verdicts;
}

const asEntry = e => (typeof e === 'string' ? { key: e, kind: 'single', name: e, full: e } : e);

/** A pin wins while it is on either list. A folded near miss has no index
 *  in the fits and never changes their count or rank. Otherwise follow the
 *  partner's pair pin, then the best-ranked reading (rank.rs, shown_pick). */
function shownMatch(box, entries, near) {
  const list = entries.map(asEntry);
  if (!list.length) return { name: null, index: -1, entry: null };
  const pick = box.matchPick;
  const at = pick ? list.findIndex(e => e.key === pick) : -1;
  const miss = at < 0 && pick ? (near ?? getBoxMatchInfo(box).near).find(e => e.key === pick) : null;
  let partner = -1;
  if (at < 0 && !miss) {
    const other = linkFor(box)?.other.matchPick;
    if (other && other.startsWith('pair:')) partner = list.findIndex(e => e.key === other);
  }
  const shown = rm('shown_pick', { n: list.length, at, near: !!miss, partner });
  return shown.near ? { name: miss.name, index: -1, entry: miss } : { name: list[shown.index].name, index: shown.index, entry: list[shown.index] };
}

/** Pin a reading as the bar's label, by key — a name, or a pair's
 *  `pair:first|last` — or unpin with null. A pair pins (and unpins) both bars
 *  (rank.rs, pin_plan). */
function setBoxMatch(boxId, key) {
  const box = typeof utbState !== 'undefined' ? utbState.getBox(boxId) : null;
  if (!box || box.type !== 'redaction' || !rmEngine.x) return;
  const linked = linkFor(box)?.other;
  // (stepping through the names with [ and ] is one step to undo)
  rmStep('pinned name', [box, linked], 'matchPick', () => {
    const entry = key ? getBoxMatchInfo(box).entries.find(e => e.key === key) : null;
    const plan = rm('pin_plan', { key: key ? String(key) : null, pair: entry?.kind === 'pair', was: box.matchPick ? String(box.matchPick) : null,
      linked: !!linked, linked_pick: linked?.matchPick ? String(linked.matchPick) : null });
    box.matchPick = plan.pick;
    // Unpinning a pair or replacing it with a single name releases both halves.
    if (plan.other) linked.matchPick = plan.other === 'set' ? key : null;
    labelBar(box);
    if (plan.other) labelBar(linked);
  }, `pin:${box.id}`);
  rmRenderBar();
}

/** Step the shown label through the bar's readings (wraps around). Where no
 *  reading of the list is on the bar, the first step writes the best one
 *  (backwards, the last) (rank.rs, cycle_target). */
function cycleBoxMatch(delta, boxId = typeof utbState !== 'undefined' ? utbState.selectedId : null) {
  const box = boxId ? utbState.getBox(boxId) : null;
  if (!box || box.type !== 'redaction' || !rmEngine.x) return;
  const { entries, near, loose } = getBoxMatchInfo(box);
  if (!entries.length) return;
  const { index, entry } = shownMatch(box, entries, near);
  const to = rm('cycle_target', { n: entries.length, index, written: index >= 0 && isWritten(box, entry, loose, entries), delta });
  if (to != null) setBoxMatch(boxId, entries[to].key);
}

// [ / ] cycle the selected bar's label — never while typing in a field or
// editing a box inline (there the keys are characters).
document.addEventListener('keydown', e => {
  if (e.key !== '[' && e.key !== ']') return;
  if (typeof utbState === 'undefined' || utbState.editingId || !utbState.selectedId) return;
  const t = e.target;
  if (t && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName))) return;
  const box = utbState.getBox(utbState.selectedId);
  if (!box || box.type !== 'redaction') return;
  e.preventDefault();
  cycleBoxMatch(e.key === ']' ? 1 : -1);
});

// ── Labels on the bars ──────────────────────────────────────

const VERDICT_MARK = { consistent: '✓', contradicted: '✗', 'no-evidence': '–' };
// The label's colour on the page (text_tool's box.labelColor): the page
// pixels vouched for the name, left no evidence, or contradicted it. A bar
// without a verdict keeps the type's colour.
const VERDICT_COLOR = { consistent: '#3ddc84', 'no-evidence': '#fdd663', contradicted: '#f28b82' };
// A label the tester has not judged (yet), with a tester on the page: grey —
// the type's own colour is a green too close to "the page vouched".
const UNJUDGED_COLOR = '#dadce0';

/** Is a reading pinned on a bar? A pair's pin on either bar is both bars'. */
const isPinned = (box, e) => {
  const pair = e.kind === 'pair';
  return !!rmEngine.x.rm_pinned(box.matchPick === e.key, pair, !!box.matchPick,
    pair && !box.matchPick && rmBox(e.partnerId)?.matchPick === e.key);
};
const isOwnName = (box, e) => readingOrigins(box, e).some(o => o?.list === YOUR_NAMES);
// A printer moved the letters and the line could not be laid again.
const printerFallback = box => rmFacts(box).fallback;
/** Is a bar's shown reading written on the page? A near miss is no fit, and one
 *  the page's pixels speak against is nobody's claim: both stay in the panel,
 *  and are written only when the user pins them. So does a name from a shipped
 *  list on a page no reader has read letter by letter (a digital PDF, whose bar
 *  shows no pixel of the text): that a stranger's name is as wide as the bar is
 *  no reason to write it into somebody's letter. A name of the user's own is
 *  written. Even a unique width can belong to somebody else if the true
 *  spelling is absent from the list: on a Word grid, and where a printer moved
 *  the letters but the line could not be laid again, the pixels must support
 *  the one name left. And where a bar's width is not known, letters that show
 *  at its edge may still be one name's and no other's (rank.rs, is_written). */
const isWritten = (box, e, loose, entries) => rmAsk('is_written', box, {
  pinned: isPinned(box, e), loose: !!loose, v: rmVerdictCode(entryVerdict(box, e)), own: isOwnName(box, e),
  standing: entries ? standing(box, entries) : 0,
});

/** How many of a bar's names the page has not ruled out. */
const standing = (box, entries) => entries.filter(e => entryVerdict(box, e) !== 'contradicted').length;

// A drag can break a pair. linkFor now sees only the new neighbours, so
// remember which partner the previous label depended on, including pins.
const _labelPartner = new WeakMap();
function rmTrackPartner(box, other) {
  const previous = _labelPartner.get(box);
  if (previous === other) return;
  if (other) _labelPartner.set(box, other);
  else _labelPartner.delete(box);
  if (!previous) return;
  if (box.matchPick?.startsWith('pair:')) box.matchPick = null;
  // (a deleted bar keeps its pin: Undo brings it back, and the pair with it)
  if (!rmLive(previous) || _labelPartner.get(previous) !== box) return;
  _labelPartner.delete(previous);
  if (previous.matchPick?.startsWith('pair:')) previous.matchPick = null;
  labelBar(previous);
  if (_measuredKey.get(previous) !== rmWidthsKey(previous)) rmMeasureSoon(previous.id);
}

/** Label a bar with its shown reading, as the bar writes it, in the colour of
 *  its verdict, on the edge the refiner knows exactly: a name that ends at a
 *  comma or a word's pen but starts somewhere after a tab stop is drawn
 *  ending at the bar's right edge (text_tool's labelAlign). */
function labelBar(box) {
  rmLook(() => {
    if (!rmLive(box) || !rmEngine.x) return;
    // (asked before a partner that is gone is forgotten: a page that cannot be read costs no pin)
    const said = rmLabel(box), { link } = rmRelations(box);
    rmTrackPartner(box, link?.other);
    const { label, tone, align } = !box.matchPick && !link?.other.matchPick
      ? { label: said.written ? caseName(box, said.shown) : '', tone: said.tone, align: said.align } : rmPinnedLabel(box);
    box.text = label;
    box.labelText = label;
    box.labelColor = tone === 'unjudged' ? UNJUDGED_COLOR : tone ? VERDICT_COLOR[tone] : null;
    box.labelAlign = align;
    rmDraw(box);
  });
}
/** … of a bar that is pinned, or whose partner is: the pin is found among the readings. */
function rmPinnedLabel(box) {
  const { entries, near, loose } = getBoxMatchInfo(box);
  const { name: shown, entry } = shownMatch(box, entries, near);
  const label = shown && isWritten(box, entry, loose, entries) ? caseName(box, shown) : '';
  const v = label ? entryVerdict(box, entry) : null;
  // green says "this one": while the page leaves another name standing, the
  // label is one of several and stays amber (rank.rs, label_tone)
  return { label, ...rmAsk('label', box, {
    labelled: !!label, v: rmVerdictCode(v), tester: typeof ocrTestHypothesis === 'function',
    others: v === 'consistent' && entries.some(e => e !== entry && entryVerdict(box, e) !== 'contradicted'),
  }) };
}

// Names a bar shows that the page has not judged — a wider tolerance let them
// in, and only a relabel followed — are judged, and the bar labelled again.
function rmCanScore(box) {
  return typeof ocrTestHypothesis === 'function' && rmResizing !== box.id && !rmUi.measuring.has(box.id)
    && !rmMoved(box) && _measuredKey.get(box) === rmWidthsKey(box);
}
function unjudged(box) {
  if (!rmCanScore(box)) return false;
  const { entries, near } = getBoxMatchInfo(box), v = box.verdicts || {};
  return [...entries, ...near].some(e => !(e.name in v));
}
const _scoreSoon = new Set();
function rmScoreSoon(id) {
  if (_scoreSoon.has(id)) return;
  _scoreSoon.add(id);
  setTimeout(async () => {
    _scoreSoon.delete(id);
    const box = typeof utbState !== 'undefined' ? utbState.getBox(id) : null;
    if (!box || !rmCanScore(box)) return;
    await scoreMatches(box, { keep: true });
    if (!rmLive(box) || rmMoved(box)) return;
    labelBar(box);
    const other = linkFor(box)?.other;
    if (other) labelBar(other);
    if (utbState.selectedId === id || other?.id === utbState.selectedId) rmRenderBar();
  }, 0);
}

/** Relabel every bar — or one, and the bar it forms a name with — and redraw
 *  the selected bar's fits. Recto calls this during resize and on restore. */
function updateAllMatchesView(onlyId = null) {
  if (!rmEngine.x) return;
  rmLook(() => {
    for (const box of getRedactionBoxes()) {
      if (onlyId !== null && onlyId !== box.id) continue;
      if (rmMoved(box)) {
        rmForgetGeometry(box);
        rmMeasureSoon(box.id);
        if (rmResizing !== box.id && utbState.selectedId === box.id && els.nameInput?.value) rmRenderTry();
      }
      labelBar(box);
      if (unjudged(box)) rmScoreSoon(box.id);
      if (onlyId !== null) {
        const link = linkFor(box);
        if (link) labelBar(link.other);
      }
      if (_measuredKey.has(box) && _measuredKey.get(box) !== rmWidthsKey(box)) rmMeasureSoon(box.id);
    }
  }, onlyId === null);
  rmRenderBar();
}

// A drag (including the ruler or a whole line moving vertically) commits an
// undo step without calling updateAllMatchesView. Check just the changed bars.
function rmRefreshMovedBars() {
  for (const box of getRedactionBoxes()) if (rmMoved(box)) updateAllMatchesView(box.id);
}
// An undone format or filter is another object on the bar: the sections that
// edit it are drawn from that one. (Not on a step of the panel's own, which
// changes the object in place — the field typed in would lose the caret.)
function rmOnUndoStack() {
  if (!rmEngine.x) return;
  rmRefreshMovedBars();
  if (rmUi.settings && rmUi.settings !== getActiveNameSettings()) syncNameSettingsUI();
}

// ── Selection and new bars ──────────────────────────────────

async function selectRedaction(boxId) {
  // (a bar is selected with or without the engine: its label and the panel follow when it is there)
  const box = typeof utbState !== 'undefined' ? utbState.getBox(boxId) : null;
  if (!box || box.type !== 'redaction') return;
  if (state.currentPage !== box.page && typeof goToPage === 'function') await goToPage(box.page);
  utbState.selectedId = box.id;
  // text_tool's matching controls show this bar's values; each write is
  // guarded (they are absent without text_tool)
  if (els.tol) els.tol.value = box.tolerance;
  if (els.kern) els.kern.checked = !!box.kerning;
  if (els.upper) els.upper.value = caseValue(box.uppercase);
  if (typeof selectBoxInSVG === 'function') selectBoxInSVG(box.id);
  if (typeof syncToolbarToBox === 'function') syncToolbarToBox(box);
  // (a bar held down on the page waits for the release: until then the page stays still)
  if (rmHeld?.id === box.id) rmHeld.show = true;
  else rmShowBar(box.id);
  rmUi.allFits = false;
  rmUi.pill = null;   // another bar's formats: the pill selected was one of the last bar's
  labelBar(box);
  rmRenderPanel();
}

/** Bring a bar into view within the viewer, beside or above the panel. */
function rmShowBar(id) {
  const bar = document.querySelector(`.utb-group[data-id="${id}"]`)?.getBoundingClientRect();
  const viewer = els.viewerContainer, view = viewer?.getBoundingClientRect();
  if (!bar || !view) return;
  // on a narrow screen the panel lies over the viewer's foot
  const panel = els.namesPanel && !els.namesPanel.classList.contains('hidden') ? els.namesPanel.getBoundingClientRect() : null;
  const over = panel && panel.top > view.top && panel.left < view.right && panel.right > view.left;
  const foot = over ? Math.min(view.bottom, panel.top) : view.bottom;
  const to = {};
  if (bar.top < view.top || bar.bottom > foot) to.top = viewer.scrollTop + (bar.top + bar.bottom) / 2 - (view.top + foot) / 2;
  if (bar.left < view.left || bar.right > view.right) to.left = viewer.scrollLeft + (bar.left + bar.right) / 2 - (view.left + view.right) / 2;
  if ('top' in to || 'left' in to) viewer.scrollTo({ ...to, behavior: 'smooth' });
}

function createNewRedaction(pageNum, x, y, width, height, lineId = null, lineFont = null, lineSizePt = null, lineStyle = null) {
  const normFn = typeof normUtbFont === 'function' ? normUtbFont : (n => n);
  const fontFamily = (lineFont ? normFn(lineFont) : null)
    || document.getElementById('fabric-font-family')?.value
    || 'Times New Roman';
  // the font-size field is in POINTS — no DPI conversion
  const sizePt = lineSizePt || parseFloat(document.getElementById('fabric-font-size')?.value) || 12;
  const tolerance = parseFloat(els.tol?.value);
  const newBox = utbState.addBox(new UnifiedTextBox({
    type: 'redaction',
    page: pageNum,
    text: '',
    lineId,
    x, y, w: width, h: height,
    fontFamily,
    sizePt,
    bold: !!lineStyle?.bold,
    italic: !!lineStyle?.italic,
    kerning: els.kern?.checked ?? true,
    uppercase: caseMode(els.upper?.value),
    tolerance: Number.isFinite(tolerance) ? tolerance : RM_DEFAULT_TOLERANCE_PX,
    widths: {},
    labelText: '',
    manualLabel: false,
    nameSettings: {
      ...nameFormatCopy(completeNameSettings(state.nameSettings)), startsWith: '', endsWith: '', gender: defaultNameSettings().gender,
    },
  }));
  if (typeof renderBox === 'function') renderBox(newBox);
  selectRedaction(newBox.id);
  calculateWidthsForRedaction(newBox.id);
}

// ── The panel ───────────────────────────────────────────────
// sidebar_tools.html holds the frame; these fill it. Every control is wired
// once, by delegation on the panel (rmWirePanel), so nothing a list holds
// ever has to survive an inline handler.

function rmRenderPanel() {
  if (!rmEngine.x) return;
  rmRenderBar();
  rmRenderTry();
  rmRenderFormat();
  rmRenderFilter();
  rmRenderNames();
}

// Recto's text_tool calls these by name — after a drag, a deselect, a delete, an undo.
function renderCandidates() {
  if (!rmEngine.x) return;
  // A bar whose other half was deleted gives up the pair's pin and its half of
  // the name, which stayed on the page until the bar was next selected.
  for (const box of getRedactionBoxes()) {
    const other = _labelPartner.get(box);
    if (other && !rmLive(other)) updateAllMatchesView(box.id);
  }
  rmRenderBar();
  rmRenderTry();
}
function syncNameSettingsUI() {
  if (!rmEngine.x) return;
  rmUi.pill = null;   // the settings may be another bar's, or the template
  rmRenderFormat();
  rmRenderFilter();
}

const rmIcon = (name, cls = '') => `<span class="material-symbols-outlined${cls ? ` ${cls}` : ''}" aria-hidden="true">${name}</span>`;
// (the name is the page's: control characters go with the quotes and
// backslashes — a newline ended the CSS string, and what followed it in a
// PDF's font name became a declaration of its own, a background fetched from
// anywhere)
const rmFamily = box => `font-family:&quot;${escAttr(String(box.fontFamily || 'inherit').replace(/[\u0000-\u001f\u007f"\\]/g, ''))}&quot;`;

const LINK_NOTE = {
  'row-first': 'The bar to the right may hold the rest of this name',
  'row-last': 'The bar to the left may hold the start of this name',
  'line-first': 'This name may go on in the first bar of the next line',
  'line-last': 'This bar may go on from the last bar of the line before',
};

// What the width chip says when hovered: how the bar was measured.
function rmBarTitle(box) {
  const style = [box.bold && 'bold', box.italic && 'italic'].filter(Boolean).join(' ');
  return [
    `${box.fontFamily || 'Times New Roman'} ${+(box.sizePt || 12).toFixed(2)} pt${style ? ` ${style}` : ''}`,
    `kerning ${box.kerning ? 'on' : 'off'}`,
    box.widthFace ? `measured in the page's own face (${box.widthFace})`
      : rmSubstitute(box) ? `measured with HarfBuzz in ${rmShapedName(box)} — ${rmSubstitute(box)}` : 'measured with HarfBuzz',
  ].join(' · ');
}
// The face HarfBuzz measured with, where it stands in for the bar's own
// (and no page face measured instead): why, or null.
const rmShapedName = box => `${box.shapedFace.family}${box.shapedFace.style !== 'regular' ? ` ${box.shapedFace.style.replace('bolditalic', 'bold italic')}` : ''}`;
function rmSubstitute(box) {
  const f = box.shapedFace;
  if (!f?.substitute || box.widthFace) return null;
  const asked = box.fontFamily || 'the bar\'s face';
  return f.family && f.family.toLowerCase() === String(asked).toLowerCase()
    ? `${asked} has no ${[box.bold && 'bold', box.italic && 'italic'].filter(Boolean).join(' ') || 'such'} face installed`
    : `${asked} is not installed`;
}

// The tolerance in force — not the wider field a loose list falls back to,
// which its own note gives.
function rmTolChip(box) {
  const range = fitRange(box);
  const tol = range.over;
  if (penExact(box)) {
    const why = box.refineInfo?.left?.kind === 'column' ? "The bar opens its line: the name starts where the page's other lines start, and is laid from there as the page's producer laid them. This is what those lines and the letters after the bar leave open."
      : box.widthHow?.far ? `Letters stand on one side only, and the paragraph gives the other end: ${box.widthHow.far === 'right' ? 'its lines are justified, so this one is filled up to its edge' : 'its lines all start at one place'}. Each name is laid into the line, and fits when every letter stays where it is.`
      : box.widthRule && penTolerance(box) < rmK('PEN_TOL_PX') ? "Each name is laid into the line as the page's producer laid it: it fits when every letter on both sides of the bar stays where it is. This is what those letters leave open."
      : box.refineInfo?.source === 'pdf' ? "Both edges come from the PDF itself: this is how far the page's own words stray from their font's widths."
      : penTolerance(box) < rmK('PEN_TOL_PX') ? "Both edges are worked out from all letters of the words beside the bar: this is what they leave open."
      : "Both edges come from the reader's ¼-px pens: the width is exact to the lattice.";
    return `<span class="rm-chip is-pens" title="${escAttr(why + rmReadTol(box))}">±${+tol.toFixed(2)} px · pens</span>`;
  }
  const ri = rmRefinedHere(box) ? box.refineInfo : null;   // (what bounded the bar before it was moved bounds it no more)
  const ink = ['left', 'right'].filter(s => ri?.[s]?.kind === 'ink');
  const margin = ['left', 'right'].filter(s => ri?.margin?.[s]);
  const known = rmWidthKnown(box), why = [known ? 'Edges from the raster: the Tolerance in Settings applies.' : 'How wide the black is, not the text under it: a width needs two fixed points.'];
  if (range.over < effectiveTolerance(box)) why.push(`A name may be ${+range.over.toFixed(1)} px wider at most: one edge is a letter's own, the other the bar's black, and the black covers the name.`);
  if (range.under > range.over && Number.isFinite(range.under)) why.push(seenPadding() != null && range.under < Math.min(rmK('DETECTOR_PAD_MAX_PX'), rmK('DETECTOR_PAD_EM') * emPx(box))
    ? `A name may be up to ${+range.under.toFixed(1)} px narrower: an edge is the detector's, and that is the room this document's redactor leaves, measured on its bars between two words.`
    : `A name may be up to ${+range.under.toFixed(1)} px narrower: an edge is the detector's, and a redactor draws the box with room to spare.`);
  const far = ink.filter(s => !['unproven', 'tip'].includes(ri[s].reason)), unsure = ink.filter(s => ri[s].reason === 'unproven'), tip = ink.filter(s => ri[s].reason === 'tip');
  if (far.length) why.push(`The bar ends at its black ink on the ${far.join(' and ')}: the nearest word there is further off than a space.`);
  if (unsure.length) why.push(`The bar ends at its black ink on the ${unsure.join(' and ')}: it covers nearly all of the letter there, too much to be sure which letter it is.`);
  if (tip.length) why.push(`On the ${tip.join(' and ')} a little of a hidden letter shows past the black, too little to be sure which one: nothing says where the text ends there.`);
  if (margin.length) why.push(`The ink reaches the text column's ${margin.join(' and ')} edge: the name may end anywhere before it.`);
  const note = [ink.length ? `ink ${ink.join(' + ')}` : '', margin.length ? `${margin.join(' + ')} margin` : ''].filter(Boolean).join(' · ');
  return `<span class="rm-chip" title="${escAttr(why.join(' '))}">${known ? `±${+tol.toFixed(2)} px` : `black ${rmBarWidth(box).toFixed(2)} px`}${note ? ` · ${escAttr(note)}` : ''}</span>`;
}

// ── How a bar's width is found ──────────────────────────────
// Said in the panel for the selected bar, edge by edge, and for the whole
// document when none is selected: a reader should see at a glance which bars
// are measured between two letters, which end at their own black, and which
// cannot be measured at all — and why.
const RM_GRADES = {
  exact: ['Exact', 'Both edges are worked out from letters beside the bar.'],
  guess: ['Likely', 'Both edges come from letters, but something rests on a guess — a second space, the rest of a word, a word the bar partly covers, the face where the words beside the bar are in two — so the Tolerance in Settings applies.'],
  side: ['Width unknown', 'A width needs two fixed points, and only one edge comes from letters. The other is the bar\'s own black: the hidden text ends somewhere under it.'],
  bound: ['Width unknown', 'A width needs two fixed points, and no letters beside the bar place it: only the black\'s own width is known, and the text under it is narrower by an unknown padding.'],
  raster: ['Estimated', 'The edges are taken from the picture of the page, not from letters.'],
  none: ['Not measured', 'No name could be measured against this bar.'],
};
/** → 'exact' | 'guess' | 'side' | 'bound' | 'raster' | 'none' (fit.rs, grade) */
function rmGrade(box) {
  return rmFacts(box).grade;
}
/** Has the text under the bar a width? It has one between two fixed points only:
 *  letters, an end its paragraph gives it, an edge somebody set. With one of them,
 *  or none, it ends somewhere under the black. Names too wide for that can be told,
 *  but none fits, and none is written on the bar for its width. */
const rmWidthKnown = box => rmFacts(box).known;
const rmQuote = t => `“${escAttr(t)}”`;
const rmSpaces = n => (n === 1 ? 'one space' : n === 2 ? 'two spaces' : `${n} spaces`);
// Why a bar with text on one side only has no second point (ocrMeasureWidths,
// open), said at the side without text.
const RM_OPEN_WHY = {
  right: {
    page: ' Only a justified paragraph laid by Word would say where the line ends, and this page is not known to have one.',
    ragged: ' Word laid this page, but the paragraph is not justified: where its lines end says nothing.',
    last: ' The paragraph is justified, but this is its last line, which is not filled.',
    unproven: ' Word laid this page, but too few other filled lines end at the same edge to rely on it.',
    layout: ' Word laid this page, but the letters of this line do not stand the way Word would put them.',
    short: ' The paragraph is justified, but the black ends before the line\'s edge: this line is not filled up to it.',
    tab: ' The word before the bar stands further from the black than a space: it does not say where the hidden text starts.',
  },
  left: {
    unproven: ' Too few other lines show where this one starts.',
    layout: ' Word laid this page, but the letters of this line do not stand the way Word would put them.',
    short: ' The black begins after the start of the line.',
    tab: ' What follows the bar stands at a tab stop: it would stand there whatever the bar hides.',
  },
};
/** One edge of the bar in words: [kind for the picture, sentence]. */
function rmEdgeText(box, side) {
  const i = box.refineInfo, s = i?.[side], other = side === 'left' ? 'before' : 'after';
  if (!i) return ['open', 'Not worked out: no reader has looked at the text beside the bar. The edge is where the black ends.'];
  if (i.x !== box.x || i.w !== box.w) return ['open', 'The bar was moved or resized by hand: its edge is where you put it.'];
  if (s && rmDetachedEdge(box, side)) {
    if (box.widthOpen === 'short') return ['open', RM_OPEN_WHY[side].short.trim()];
    return ['open', side === 'right'
      ? 'The gap after the bar is wider than the spaces on this line allow. The next word may stand at a tab stop, so it cannot locate the end of the hidden text.'
      : 'The gap before the bar is wider than the spaces on this line allow. The previous word cannot locate the start of the hidden text.'];
  }
  if (!s) {
    if (box.widthRule && box.widthHow?.far === side) return ['line', side === 'right'
      ? 'Nothing is read on this side, but the paragraph is justified and goes on: this line is filled up to its edge, and the hidden text ends there. How far the visible spaces are stretched says how wide it is.'
      : 'Nothing is read on this side, but other lines of the document start at the same place: the hidden text starts there.'];
    const open = box.widthOpen === 'tab' && box.widthOpenSide ? '' : RM_OPEN_WHY[side][box.widthOpen] || '';
    if (i.margin?.[side]) return ['open', 'Nothing is read on this side, and the black reaches the edge of the text column: the hidden text may end anywhere before it.' + open];
    if (i.blocked?.[side]) return ['black', 'Another bar stands on this side: the edge is the black\'s. The two bars may hide one name.'];
    return ['black', `Nothing is read ${other} the bar on its line: the edge is where the black ends, and the black is wider than the text by the redactor's padding.${open}`];
  }
  const sliver = s.partial ? ' The bar covers part of that word, so it is read from a sliver: not exact.' : '';
  const n = s.spaces ?? (s.space > 0 ? 1 : 0);
  switch (s.kind) {
    case 'column': return ['pen', `The bar opens its line: the hidden text starts where ${s.lines || 'the'} other lines of the page start, known to ±${+(s.slack || 0).toFixed(3)} px.`];
    case 'given': return ['pen', escAttr(s.says)];
    // (the refiner's neighbour is there, but the bar leaves one or two pixels of its letter)
    case 'ink': if (s.reason === 'tip') return ['black', 'A little of a hidden letter shows past the black here, too little to be sure which one: nothing is measured from it. The edge is where that ink ends.'];
      if (s.reason === 'unproven') return ['black', `The bar covers nearly all of the letter ${other} it${s.token ? `, in ${rmQuote(s.token)}` : ''}: too little of it shows to be sure which letter it is, so nothing is measured from it. The edge is where the black ends.`];
      return ['black', `The nearest word${s.token ? ` (${rmQuote(s.token)})` : ''} is ${+(s.gap || 0).toFixed(1)} px further off than a space — a tab or a column, not the hidden text's neighbour: the edge is where the black ends.`];
    case 'fragment': return ['pen', `${rmQuote(s.token)} is not a word on its own: read as part of ${rmQuote(s.word)}, whose other letters (${rmQuote(s.hidden)}) the bar hides with a space and the name.${box.widthRule ? ' Each name is also tried without them.' : ' A guess: not exact.'}${sliver}`];
    case 'punct': return ['pen', s.reason === 'abuts'
      ? `The mark ${rmQuote(s.token)} touches the hidden text: the edge is the mark's own.${sliver}`
      : `The mark ${rmQuote(s.token)}, then ${rmSpaces(n)}${s.reason === 'one-more-space' ? ' — one more than usual: with fewer the text would show beside the black' : s.reason === 'one-space-less' ? ' — the black covers the place of a second one' : ''}.${sliver}`];
    default: return ['pen', `${s.token ? `The word ${rmQuote(s.token)}` : 'The word beside it'}, then ${rmSpaces(n)}${s.reason === 'one-more-space' ? ' — one more than usual: with one the text would show beside the black' : ''}: the word's letters place the edge.${sliver}`];
  }
}
const RM_READ_WHY = {
  'word-part': 'with the rest of the neighbouring word under the bar',
  'whole-word': 'with the neighbour as a whole word',
  'spaced-mark': 'with a space between the name and the mark',
  'one-space': 'with one space after the full stop instead of two',
  comma: 'with a comma after the name in place of the second space',
};
// A typewriter's letters are all as wide as each other.
const rmPitchText = box => (box.widthPitch > 0 ? ` Every letter of this face is ${+box.widthPitch.toFixed(2)} px wide: the bar says how many letters the name has (about ${Math.round(box.w / box.widthPitch)}), and nothing else about it.` : '');
/** How the names are measured against this bar, in words. */
function rmMeasureText(box) {
  if (box.widthError && !rmHasWidths(box)) return `No name could be measured (${escAttr(box.widthError)}).`;
  if (_measuredKey.get(box) == null) return 'Not measured yet.';
  if (box.widthRule) {
    const how = box.widthHow, tried = (how?.readings || []).slice(1).flatMap(r => r.why).filter((w, k, all) => all.indexOf(w) === k);
    return `Each name is laid into the line the way this page's producer laid its lines (${escAttr(RM_RULE_NAMES[box.widthRule] || box.widthRule)}). It fits when one position puts every letter ${how?.far ? 'of the line' : 'on both sides of the bar'} where the page has it.`
      + (how?.justified ? ' The line is justified: its spaces are wider than the font\'s, all alike, and a name\'s own spaces count as such.' : '')
      + rmPitchText(box)
      + (tried.length ? ` What stands beside the name is not certain, so each name is also tried ${tried.map(w => RM_READ_WHY[w] || w).join(', and ')}.` : '');
  }
  if (box.refineInfo?.source === 'pdf' && box.widthFace) return `Each name's width is added up from the letter widths of ${escAttr(box.widthFace)}, the font the PDF itself carries,${box.refineInfo.kerning === 'on' ? ' with the letter pairs this line sets closer (Ta, Av),' : ''} and compared with the bar's width.${box.refineInfo.kerning === 'open' ? ' Whether this line sets letter pairs like Ta and Av closer cannot be seen on the page, so a name counts if it fits either way.' : ''} If the hidden text is set in another style than the words beside it, switch Bold or Italic on for this bar.`;
  if (box.widthFace && box.widthLoosePens) return `Each name's width is added up from the page's own letters (${escAttr(box.widthFace)}) and compared with the bar's width. The names could not be laid into the line itself: on this page every letter stands up to a quarter of a pixel off the font's own widths, as where a printer's grid has moved it, and this line does not come back by any printer's rule known here. So a fit says less than on a line that can be laid again.`;
  if (box.widthFace && box.refineInfo?.twoFaces) return `The words on the two sides of the bar are in two faces (${escAttr(box.widthFace)}), and the hidden text may be in either: each name is measured in both, and the width nearer to the bar's counts.`;
  if (box.widthFace) return `Each name's width is added up from the page's own letters (${escAttr(box.widthFace)}), advanced as its producer advanced them, and compared with the bar's width. The names could not be laid into the line itself: the page's lines do not follow one rule, or an edge is not a letter's.`;
  const f = box.shapedFace;
  return `Each name's width is measured in ${escAttr(f?.family || box.fontFamily || 'the bar\'s face')} from the font file${f?.substitute ? ' — a substitute for the face asked for' : ''} and compared with the bar's width. The page's own letters could not be used: the text beside the bar is not a line a reader has read.`;
}
const RM_RULE_NAMES = {
  plain: 'whole-number widths, no kerning', words: 'whole-number widths, kerned inside words', rounded: 'whole-number widths, kerned',
  pairs: 'exact layout, the pen put back at every kerned pair', links: 'exact layout, the pen put back at every kerned pair and link',
  exact: 'exact widths, nothing rounded', kerned: 'exact widths with kerning, nothing rounded',
};
/** What may fit, in words. */
function rmRangeText(box) {
  const r = fitRange(box), n = v => +v.toFixed(2);
  if (penExact(box)) return `A name fits within ±${n(r.over)} px: what the letters ${box.widthHow?.far ? 'of the line' : 'beside the bar'} leave open${box.widthRule ? '' : ', and a little for rounding'}.`;
  if (!Number.isFinite(r.under)) return `No name can be told by its width here. Listed is every name that has room under the black, or needs ${n(r.over)} px more at most.`;
  if (!rmWidthKnown(box)) return `No name can be told by its width here. Listed are names up to ${n(r.over)} px wider than the black and up to ${n(r.under)} px narrower, the room a redactor usually leaves. Nothing on the page says whether that is so here.`;
  return r.under > r.over
    ? `A name may be ${n(r.over)} px wider than the bar and up to ${n(r.under)} px narrower: an edge is the black's, drawn with room to spare.`
    : `A name fits within ±${n(r.over)} px (Tolerance in Settings).`;
}
// (letters read at a tolerance place the edges as well, and that is said: nothing read within ±2 may pass for byte-exact)
const rmReadTol = box => { const n = box.refineInfo?.readTol; return n && rmRefinedHere(box) ? ` The letters beside the bar were read within ±${n} gray levels, not byte for byte.` : ''; };
const rmGradeWhat = (box, grade) => (grade === 'exact' && box.widthHow?.far
  ? 'One edge is worked out from letters beside the bar, the other from the paragraph the line belongs to.' : RM_GRADES[grade][1]) + rmReadTol(box);
function rmHowHtml(box) {
  const grade = rmGrade(box), [label] = RM_GRADES[grade], what = rmGradeWhat(box, grade);
  const [lk, lt] = rmEdgeText(box, 'left'), [rk, rt] = rmEdgeText(box, 'right'), i = box.refineInfo;
  const chip = (s, side) => { const t = s && s.kind !== 'column' && s.kind !== 'ink' ? s.token : ''; return t ? `<span class="rm-how-word">${side === 'left' ? '…' : ''}${escAttr(t)}${side === 'right' ? '…' : ''}</span>` : ''; };
  const fixed = i && i.x === box.x && i.w === box.w;
  const picture = `<div class="rm-how-line" aria-hidden="true">${fixed ? chip(i.left, 'left') : ''}<span class="rm-how-edge is-${lk}"></span><span class="rm-how-bar"></span><span class="rm-how-edge is-${rk}"></span>${fixed ? chip(i.right, 'right') : ''}</div>`;
  return `<details class="rm-how"${rmUi.howOpen ? ' open' : ''} data-ui="howOpen">
      <summary><span class="rm-grade is-${grade}" title="${escAttr(what)}">${label}</span><span class="rm-how-sum">How this width is found</span></summary>
      ${picture}
      <p class="rm-how-what">${escAttr(what)}</p>
      <dl class="rm-how-list">
        <dt><span class="rm-how-dot is-${lk}"></span>Left edge</dt><dd>${lt}</dd>
        <dt><span class="rm-how-dot is-${rk}"></span>Right edge</dt><dd>${rt}</dd>
        <dt>Names</dt><dd>${rmMeasureText(box)}</dd>
        <dt>Fits</dt><dd>${rmRangeText(box)}</dd>
      </dl>
    </details>`;
}
// What kind of document is open, and what that means for its bars: a reader's
// word (window.ocrDocumentType), where there is one.
function rmDocumentText() {
  const d = typeof window.ocrDocumentType === 'function' ? window.ocrDocumentType() : null;
  if (!d) return '';
  const laid = d.by ? `Its lines are laid by ${d.by}.` : d.browser ? 'Its lines are laid the way a web browser prints a page.' : '';
  const ends = d.by ? 'In a justified paragraph of several lines, a bar at the end of a line is measured too.'
    : d.kind === 'typed' ? '' : 'Nothing says where its lines would have ended, so a bar at the end of one gives an upper bound only.';
  const what = { mail: ['An e-mail', 'Its header says what a bar hides, and sets the bar\'s format.'], word: ['A Word document', ''], typed: ['Typewriter letters', 'All are as wide as each other: a bar\'s width says how many letters a name has, no more.'], page: ['A page of text', ''] }[d.kind];
  return what || laid ? `<p class="rm-over-doc"><strong>${escAttr(what ? what[0] : 'A document')}</strong> ${escAttr([laid, what?.[1], ends].filter(Boolean).join(' '))}</p>` : '';
}
/** The document's bars by how well each can be measured, for the panel while
 *  no bar is selected: a click selects the bar. */
// What the list leaves of a bar, in a word: how many names fit its width, and
// how many of those the letters at its edge do not rule out.
// A bar of unknown width (open) has names that are not too wide, and none that fits.
function rmFitCount(box) {
  const open = !rmWidthKnown(box);
  if (_measuredKey.get(box) == null) return { n: null, left: null, open };
  const { n, standing: left, loose } = rmLabel(box);
  return loose ? { n: 0, left: 0, open } : { n, left, open };
}
const rmFitWord = ({ n, left, open }) => (open ? 'open' : n == null ? '…' : !n ? 'no fit' : left < n ? `${rmNumber(left)} of ${rmNumber(n)}` : `${rmNumber(n)} fit`);
const rmFitTitle = ({ n, left, open }) => (open ? `where the hidden text ends is not known${n ? `, and ${rmNumber(n)} ${n === 1 ? 'name is' : 'names are'} not too wide for the black` : ''}` : n == null ? 'not measured yet' : !n ? 'no name of the lists fits' : `${rmNumber(n)} ${n === 1 ? 'name fits' : 'names fit'} by width${left < n ? `, ${rmNumber(left)} ${left === 1 ? 'is' : 'are'} left by the letters that show at its edge` : ''}`);
function rmOverviewHtml() {
  const bars = getRedactionBoxes().slice().sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x);
  if (!bars.length) return '';
  const by = {};
  for (const b of bars) { const f = rmFacts(b); (by[f.known ? f.grade : 'side'] ||= []).push(b); }
  const about = g => (g === 'side' ? 'A width needs two fixed points: letters on both sides, or an end the paragraph gives. These bars have one of them, or none.' : RM_GRADES[g][1]);
  const button = b => {
    const count = rmFitCount(b);
    return `<button type="button" class="rm-over-bar" data-act="select-bar" data-id="${escAttr(b.id)}" title="Go to this bar: page ${b.page}, ${rmWidthKnown(b) ? '' : 'its black '}${rmBarWidth(b).toFixed(1)} px wide — ${rmFitTitle(count)}">p${b.page} · ${rmFitWord(count)}</button>`;
  };
  const rows = Object.keys(RM_GRADES).filter(g => by[g]).map(g => `<li class="rm-over-row">
      <span class="rm-grade is-${g}" title="${escAttr(about(g))}">${RM_GRADES[g][0]}</span>
      <span class="rm-over-n">${by[g].length}</span>
      <span class="rm-over-bars">${by[g].slice(0, RM_OVERVIEW_SHOWN).map(button).join('')}${by[g].length > RM_OVERVIEW_SHOWN ? `<span class="rm-over-more">+${by[g].length - RM_OVERVIEW_SHOWN}</span>` : ''}</span>
    </li>`).join('');
  return `<div class="rm-over">${rmDocumentText()}<p class="rm-over-title">${bars.length} ${bars.length === 1 ? 'bar' : 'bars'} in this document, by how its width is found</p><ul class="rm-over-list">${rows}</ul></div>`;
}
const RM_OVERVIEW_SHOWN = 12;

function rmVerdictText(box, name) {
  const vd = box.verdicts?.[name];
  if (!vd) return '';
  return `${vd.verdict}${vd.open ? ` · open ${vd.open.match ?? 0}/${vd.open.ink ?? 0} match` : ''}${vd.unexplained ? ` · ${vd.unexplained} unexplained` : ''}`;
}

// Where a reading's name came from, for its list tag.
function rmOrigin(box, e) {
  const o = readingOrigins(box, e)[0];
  if (!o) return null;
  const list = nameList(o.list);
  return { list, entry: list?.entries[o.index] || null };
}

// The ℹ card's head: how the reading fits — its width against the bar, the
// page's verdict, why a near miss is kept, and a pair's other half.
function rmInfoFitHtml(box, e, loose) {
  const w = rmWidthOf(box, e.name);
  const verdict = rmVerdictText(box, e.name);
  const lines = [];
  if (e.kind === 'pair') {
    const other = typeof utbState !== 'undefined' ? utbState.getBox(e.partnerId) : null;
    const where = e.link === 'row'
      ? (e.name === e.first ? 'the bar to the right' : 'the bar to the left')
      : (e.name === e.first ? 'the first bar of the next line' : 'the last bar of the line before');
    const ov = other ? rmVerdictText(other, e.partnerName) : '';
    lines.push(`One name over two bars: ${escAttr(e.full)}`);
    lines.push(`${where[0].toUpperCase()}${where.slice(1)} holds ${escAttr(e.partnerName)}${ov ? ` (${escAttr(ov)})` : ''}`);
  }
  if (w != null) lines.push(`${e.kind === 'pair' ? `${escAttr(e.name)}: ` : ''}${w.toFixed(2)} px, <b>${rmSigned(w - rmBarWidth(box))}</b> against the bar`);
  if (verdict) lines.push(`Page: ${escAttr(verdict)}`);
  if (e.near && !loose) lines.push(!laidIn(box) && entryVerdict(box, e) === 'consistent'
    ? 'Outside the pen lattice, kept because the page does not contradict it'
    : 'Outside the pen lattice, within the pixel tolerance');
  return lines.length ? `<div class="rm-info-fit">${lines.map(l => `<div>${l}</div>`).join('')}</div>` : '';
}

function rmFitRow(box, e, { shown, tagged }) {
  const v = entryVerdict(box, e);
  const pinned = isPinned(box, e);
  const w = rmWidthOf(box, e.name);
  const name = escAttr(caseName(box, e.name));
  const partner = e.kind === 'pair' ? escAttr(caseName(utbState.getBox(e.partnerId), e.partnerName)) : '';
  const shownName = e.kind !== 'pair' ? name
    : e.name === e.first ? `${name}<span class="rm-partner"> ${partner}</span>`
    : `<span class="rm-partner">${partner} </span>${name}`;
  const origin = tagged ? rmOrigin(box, e) : null;
  const cls = ['rm-fit', shown && 'is-shown', pinned && 'is-pinned', v && `v-${v}`, e.kind === 'pair' && 'is-pair',
    e.near && 'is-near', 'is-pickable'].filter(Boolean).join(' ');
  // the ℹ: everything about the reading is in its card
  const about = `<button type="button" class="rm-info" data-act="info" aria-label="About ${escAttr(e.full)}" aria-controls="rm-info-card" aria-expanded="${rmUi.info.key === e.key}">${rmIcon('info')}</button>`;
  return `<li class="${cls}" data-key="${escAttr(e.key)}">
      <span class="rm-mark">${v ? VERDICT_MARK[v] : ''}</span>
      <span class="rm-fit-who"><span class="rm-fit-name" style="${rmFamily(box)}">${shownName}</span>${about}</span>
      <span class="rm-fit-meta">${origin?.list && origin.list.id !== 'people' ? `<span class="rm-tag">${escAttr(origin.list.label)}</span>` : ''}${pinned ? rmIcon('push_pin', 'rm-pin') : ''}<span class="rm-px">${w != null ? rmSigned(w - rmBarWidth(box)) : ''}</span></span>
      <button type="button" class="rm-icon-btn rm-fit-hide" data-act="hide" title="Hide this name from every bar" aria-label="Hide ${escAttr(e.full)} from every bar">${rmIcon('visibility_off')}</button>
    </li>`;
}

const RM_FITS_SHOWN = 12;
const RM_CASE_CHIP = { all: 'ALL CAPS', first: 'CAPS first word', last: 'CAPS last word' };

/** The selected bar: its width and tolerance, then the names that fit it. */
function rmRenderBar() { rmLook(rmRenderBarNow); }
function rmRenderBarNow() {
  const host = document.getElementById('rm-bar');
  if (!host || !rmEngine.x) return;
  const box = getSelectedRedaction();
  if (els.nameInput) els.nameInput.placeholder = box ? 'Try or add a name' : 'Add a name';
  if (!box) {
    host.innerHTML = `<p class="rm-empty">Select a bar on the page to see the names that fit it.</p>${rmLook(rmOverviewHtml, true)}`;
    rmHideInfo();
    return;
  }
  const { entries, near, tol, loose, link } = getBoxMatchInfo(box);
  const { entry: first } = shownMatch(box, entries, near), written = !!first && isWritten(box, first, loose, entries);
  const names = barNames(box), known = rmWidthKnown(box);
  const head = `<div class="rm-bar-head">
      <span class="rm-bar-w" title="${escAttr(`${known ? '' : `${rmGradeWhat(box, rmGrade(box))} `}${rmBarTitle(box)}`)}">${known ? `${box.w.toFixed(2)} px` : RM_GRADES.side[0]}</span>
      ${rmTolChip(box)}
      ${rmSubstitute(box) ? `<span class="rm-chip is-warn" title="${escAttr(`${rmSubstitute(box)}: the names are measured in ${rmShapedName(box)}, which may be wider or narrower.`)}">≈ ${escAttr(rmShapedName(box))}</span>` : ''}
      ${box.uppercase ? `<span class="rm-chip is-warn" title="Settings → Letter case applies on top of the format. Set it to “As typed” to let the format decide.">${RM_CASE_CHIP[caseValue(box.uppercase)] || 'Letter case'}</span>` : ''}
      ${entries.length > 1 ? `<span class="rm-bar-n" title="${known ? 'Several names can share one width.' : 'Names that are not too wide for the black.'} Click one to show it on the bar, or press [ / ] with the bar selected.">${entries.length} ${loose ? 'near' : known ? 'fit' : 'not too wide'}${!loose && rmFitCount(box).left < entries.length ? ` · ${rmFitCount(box).left} left` : ''}</span>` : ''}
    </div>`;
  const linkNote = link ? `<p class="rm-note rm-link">${rmIcon(link.kind === 'row' ? 'swap_horiz' : 'keyboard_return')}${LINK_NOTE[`${link.kind}-${link.role}`]}</p>` : '';

  let body;
  if (!names.list.length && !(link && pairReadings(box, link).length)) {
    body = '<p class="rm-note">No names to compare. Turn on a list under Names, or a format under Format.</p>';
  } else if (_measuredKey.get(box) !== rmWidthsKey(box, link)) {
    // not measured yet, or its names changed since the widths were taken:
    // they are on their way ("No name fits" was said of a bar never measured)
    if (!rmUi.measuring.has(box.id)) rmMeasureSoon(box.id);
    body = '<p class="rm-note">Measuring…</p>';
  } else if (box.widthError && !rmHasWidths(box)) {
    body = `<p class="rm-note is-warn">No name could be measured (${escAttr(box.widthError)}): the names are not compared.</p>`;
  } else if (!entries.length) {
    body = `<p class="rm-note">${known ? `No name fits ±${+tol.toFixed(2)} px.` : 'No name of the lists is about as wide as the black.'}</p>`;
  } else {
    const tagged = new Set(entries.map(e => rmOrigin(box, e)?.list?.id)).size > 1;
    const all = rmUi.allFits || entries.length <= RM_FITS_SHOWN + 2;
    const rows = (all ? entries : entries.slice(0, RM_FITS_SHOWN))
      .map(e => rmFitRow(box, e, { shown: written && e === first, tagged })).join('');
    const warning = known ? `No name fits the pen-exact width (±${+effectiveTolerance(box).toFixed(2)} px). The nearest within ±${+tol.toFixed(2)} px:`
      : `The hidden width is unknown. These names fall outside the estimated range and are shown within the ${+tol.toFixed(2)} px tolerance.`;
    body = `${loose ? `<p class="rm-note is-warn">${warning}</p>` : ''}
      ${!loose && !written ? rmUnwritten(box, entries) : ''}
      <ol class="rm-fits">${rows}</ol>
      ${all ? '' : `<button type="button" class="rm-more" data-act="more">Show all ${entries.length}</button>`}`;
  }
  // near misses the list does not already hold (outside the pen lattice,
  // within the Tolerance field) — out of the way unless asked for
  const shownKeys = new Set(entries.map(e => e.key));
  const misses = loose ? [] : near.filter(e => !shownKeys.has(e.key));
  const nearHtml = misses.length ? `<details class="rm-near"${rmUi.nearOpen ? ' open' : ''} data-ui="nearOpen">
      <summary>${misses.length} near ${misses.length === 1 ? 'miss' : 'misses'}</summary>
      <ol class="rm-fits">${misses.map(e => rmFitRow(box, e, { shown: written && e === first, tagged: false })).join('')}</ol>
    </details>` : '';
  const one = box.unshaped === 1;
  const lacking = !box.unshaped ? '' : `<p class="rm-note">${rmNumber(box.unshaped)} ${box.widthRule
    ? `${one ? 'name' : 'names'} could not be laid into this line with the page's own letters`
    : `${one ? 'name has' : 'names have'} characters ${escAttr(box.shapedFace?.family || 'the face')} cannot draw`}: not compared.</p>`;
  host.innerHTML = `${head}${rmHowHtml(box)}${linkNote}${body}${lacking}${nearHtml}`;
  rmInfoReanchor();
}

// The name field measures what is typed against the selected bar.
// Why a bar with names that fit shows none of them: the pixels ruled every one
// out, or nobody compared any (a digital page shows no letter at a bar's edge),
// and then a stranger's name is not written on somebody's page for its width.
function rmUnwritten(box, entries) {
  const n = entries.length, left = standing(box, entries), pick = 'Click one to write it';
  if (!left) return `<p class="rm-note is-warn">The pixels at the bar's edges speak against ${n === 1 ? 'the one name' : `all ${n} names`} on the list, so none is written on the bar. ${pick} anyway.</p>`;
  if (box.widthHow?.lineLimit != null) return `<p class="rm-note">${left === 1 ? 'One name fits the Word layout, but the pixels do not confirm it.' : `${left} names still fit the Word layout.`}${box.widthHow.loose ? ' Most open lines of this document do not match Word’s layout exactly, so names up to twice as far off are kept here.' : ''} Recto labels the bar automatically only when the pixels support a single remaining name. ${pick}.</p>`;
  if (!rmWidthKnown(box)) return `<p class="rm-note is-warn">Nobody can say how wide the hidden text is: it ends somewhere under the black. ${n === 1 ? 'One name of the lists has' : `${rmNumber(n)} names have`} room there. That says nothing for ${n === 1 ? 'it' : 'any of them'}, so none is written on the bar. ${pick} anyway.</p>`;
  if (printerFallback(box)) return `<p class="rm-note">Recto could not reproduce the printer’s spacing on this line. It shows the closest widths here and labels the bar automatically only when the pixels support a single remaining name. ${pick}.</p>`;
  return `<p class="rm-note">${n === 1 ? 'One name is' : `${n} names are`} as wide as the bar. That alone does not say ${n === 1 ? 'it is the hidden one' : 'which it is, if any'}, so none is written on the bar. ${pick}.</p>`;
}

async function rmRenderTry() {
  const out = document.getElementById('rm-try');
  if (!out || !rmEngine.x) return;
  const names = splitNames(els.nameInput?.value || '');
  const seq = ++rmUi.trySeq;
  if (!names.length) { out.innerHTML = ''; return; }
  if (names.length > 1) { out.textContent = `Enter adds ${names.length} names to Your names`; return; }
  const box = getSelectedRedaction();
  if (!box) { out.textContent = 'Enter adds it to Your names'; return; }
  const measured = await measureNames(box, names), trial = {};
  for (const k of Object.keys(box)) if (k !== 'widths') trial[k] = box[k];     // (the bar's own widths are not looked at: rmHoldWidths)
  Object.assign(trial, widthFields(measured));
  if (seq !== rmUi.trySeq) return;
  const w = trial.widths[names[0]];
  if (w == null) { out.textContent = 'Enter adds it to Your names'; return; }
  const d = w - rmBarWidth(trial);
  const fits = fitsRange(fitRange(trial), w, rmBarWidth(trial));
  // as wide as the bar is half the answer where letters show at its edges
  const v = fits && typeof ocrTestHypothesis === 'function' ? await Promise.resolve(ocrTestHypothesis(trial, names[0])).catch(() => null) : null;
  if (seq !== rmUi.trySeq) return;
  const ruledOut = v?.verdict === 'contradicted', open = !rmWidthKnown(trial);
  out.innerHTML = `<span class="rm-try-w">${w.toFixed(2)} px</span>
    <span class="rm-px ${fits ? 'is-ok' : 'is-off'}">${rmSigned(d)}</span>
    <span class="${fits && !ruledOut ? 'is-ok' : 'is-off'}">${ruledOut ? `${open ? 'not too wide' : 'as wide'}, but the letters at the edge are not its` : fits ? (open ? 'not too wide; the width is unknown' : 'fits') : d > 0 ? 'too wide' : 'too narrow'}</span>
    <span class="rm-try-hint">· Enter adds it</span>`;
}

// ── The panel: the ℹ card ───────────────────────────────────
// The ℹ behind a fitting name opens a card with everything about it: how it
// fits (rmInfoFitHtml — the row has no tooltip), then who it is: every entry that
// writes the name (a pair's one), as its list records it — the full name,
// other spellings, a gender, e-mail addresses, a note, the address-book page,
// the Wikipedia section. Hovering the ℹ shows it, and it stays while the
// pointer is on it, so its links can be followed; a click (a tap, Enter)
// pins it until Escape or a click elsewhere, and from the keyboard the focus
// goes into it. It hangs in the panel (#rm-info-card, outside the scrolling
// body), under the ℹ or, with more room there, above it.

const RM_INFO_ENTRIES = 3;
const RM_INFO_OPEN_MS = 120;    // a pointer passing over an ℹ does not open it
const RM_INFO_CLOSE_MS = 200;   // time to cross from the ℹ to the card
const RM_LINK_ICONS = { book: 'menu_book', wiki: 'public', web: 'link', text: 'label' };

// The entries behind a reading: a pair's one, or each that writes the name.
function rmInfoEntries(box, e) {
  const origins = e.kind === 'pair' ? [e.origin] : barNames(box).names.get(e.name) || [];
  return origins.map(o => ({ list: nameList(o.list), entry: nameList(o.list)?.entries[o.index] }))
    .filter(x => x.list && x.entry);
}

function rmInfoEntryHtml(list, x) {
  const also = nameEntryAlso(x);
  const tags = [x.gender === 'f' ? 'Woman' : x.gender === 'm' ? 'Man' : '', list.label].filter(Boolean);
  const row = (icon, html) => `<li>${rmIcon(icon)}<span>${html}</span></li>`;
  const rows = [
    ...(x.email || []).map(a => row('mail', escAttr(a))),
    ...(x.emailCut || []).map(a => row('mail', `${escAttr(a)} <span class="rm-info-cut" title="Cut off in the list: no format writes it">cut off</span>`)),
    x.note ? row('sticky_note_2', escAttr(x.note)) : '',
    ...nameEntryLinks(x).map(l => row(RM_LINK_ICONS[l.kind], l.href
      ? `<a href="${escAttr(l.href)}" target="_blank" rel="noopener noreferrer">${escAttr(l.text)}${rmIcon('open_in_new', 'rm-info-ext')}</a>`
      : escAttr(l.text))),
  ].join('');
  return `<div class="rm-info-entry">
      <div class="rm-info-name">${escAttr(nameEntryFull(x))}</div>
      ${also.length ? `<div class="rm-info-also">also ${also.map(escAttr).join(' · ')}</div>` : ''}
      <div class="rm-info-tags">${tags.map(t => `<span class="rm-info-tag">${escAttr(t)}</span>`).join('')}</div>
      ${rows ? `<ul class="rm-info-rows">${rows}</ul>` : ''}
    </div>`;
}

/** The ℹ card of one of a bar's readings: how it fits, then who it is. */
function rmInfoHtml(box, e, loose = false) {
  const who = rmInfoEntries(box, e);
  const fit = rmInfoFitHtml(box, e, loose);
  if (!who.length) return `${fit}<p class="rm-info-more">No list holds this name any more.</p>`;
  const more = who.length - RM_INFO_ENTRIES;
  return `${fit}${who.slice(0, RM_INFO_ENTRIES).map(({ list, entry }) => rmInfoEntryHtml(list, entry)).join('')}
    ${more > 0 ? `<p class="rm-info-more">and ${more} more ${more === 1 ? 'entry writes' : 'entries write'} this name</p>` : ''}`;
}

/** Open the card of the fitting name an ℹ belongs to — pinned or not, with
 *  the focus moved into it or not. */
function rmShowInfo(btn, { pin = false, focus = false } = {}) {
  const card = document.getElementById('rm-info-card');
  const box = getSelectedRedaction();
  const key = btn?.closest('.rm-fit')?.dataset.key;
  if (!card || !box || key == null) return;
  const { entries, near, loose } = getBoxMatchInfo(box);
  const e = [...entries, ...near].find(x => x.key === key);
  if (!e) { rmHideInfo(); return; }
  const info = rmUi.info;
  clearTimeout(rmUi.timers.info);
  if (info.anchor !== btn) info.anchor?.setAttribute('aria-expanded', 'false');
  Object.assign(info, { key, anchor: btn, pinned: pin });
  btn.setAttribute('aria-expanded', 'true');
  const html = rmInfoHtml(box, e, loose);
  if (html !== info.html) { card.innerHTML = html; info.html = html; }
  card.classList.remove('hidden');
  rmPlaceInfo();
  if (focus) (card.querySelector('a') || card).focus();
}

function rmHideInfo() {
  const info = rmUi.info;
  clearTimeout(rmUi.timers.info);
  if (info.key == null) return;
  info.anchor?.setAttribute('aria-expanded', 'false');
  Object.assign(info, { key: null, anchor: null, pinned: false, html: '' });
  document.getElementById('rm-info-card')?.classList.add('hidden');
}

// Under the ℹ, or above it when there is more room there — within the panel
// (desktop: positioned; the narrow-screen sheet: fixed), as wide as it allows.
function rmPlaceInfo() {
  const card = document.getElementById('rm-info-card');
  const panel = els.namesPanel;
  const btn = rmUi.info.anchor;
  if (!card || !panel || !btn?.isConnected) { rmHideInfo(); return; }
  const b = btn.getBoundingClientRect();
  const view = panel.querySelector('.rm-body')?.getBoundingClientRect();
  if (view && (b.bottom <= view.top || b.top >= view.bottom)) { rmHideInfo(); return; }   // scrolled away
  const p = panel.getBoundingClientRect();
  const ox = p.left + panel.clientLeft, oy = p.top + panel.clientTop;
  const width = Math.min(300, panel.clientWidth - 16);
  card.style.width = `${width}px`;
  card.style.maxHeight = '';
  const below = b.bottom - oy + 4;
  const roomBelow = panel.clientHeight - 8 - below;
  const roomAbove = b.top - oy - 4 - 8;
  const h = card.offsetHeight;
  const under = h <= roomBelow || roomBelow >= roomAbove;
  const room = under ? roomBelow : roomAbove;
  if (h > room) card.style.maxHeight = `${Math.max(80, room)}px`;
  card.style.left = `${Math.round(Math.max(8, Math.min(b.left - ox - 12, panel.clientWidth - width - 8)))}px`;
  card.style.top = `${Math.round(under ? below : b.top - oy - 4 - Math.min(h, room))}px`;
}

// The fits were drawn again (a measurement, a verdict, a pin): the card
// follows its name to the new ℹ, or closes when the name is gone.
function rmInfoReanchor() {
  const info = rmUi.info;
  if (info.key == null) return;
  const row = [...document.querySelectorAll('#rm-bar .rm-fit')].find(li => li.dataset.key === info.key);
  const btn = row?.querySelector('.rm-info');
  if (btn) rmShowInfo(btn, { pin: info.pinned });
  else rmHideInfo();
}

// A mouse over an ℹ opens its card after a moment (at once while another is
// open); the card closes a moment after the pointer has left both. A pinned
// card stays.
function rmInfoPointer(e) {
  if (e.pointerType !== 'mouse') return;
  const info = rmUi.info;
  const at = el => el?.closest?.('.rm-info, #rm-info-card');
  if (e.type === 'pointerover') {
    const t = at(e.target);
    if (!t) return;
    clearTimeout(rmUi.timers.info);
    if (!t.matches('.rm-info') || t === info.anchor || info.pinned) return;
    if (info.key != null) rmShowInfo(t);
    else rmUi.timers.info = setTimeout(() => rmShowInfo(t), RM_INFO_OPEN_MS);
  } else if (!info.pinned && at(e.target) && !at(e.relatedTarget)) {
    clearTimeout(rmUi.timers.info);
    rmUi.timers.info = setTimeout(rmHideInfo, RM_INFO_CLOSE_MS);
  }
}

// ── The panel: format ───────────────────────────────────────
// A format opens in the pill editor: its tree as pills on a track — a part
// (its choices, its case, a full stop after it), the text between parts, a
// dashed group around what is optional — the selected pill's controls, a
// palette that adds parts, and the names the format makes. A pill is clicked
// to change it and dragged to move it; *Type a pattern* is the same format
// as text, and either follows the other.

// A format's examples: the first person of the enabled lists each variant
// can write — a whole name if there is one —, the richest variant first: the
// same people every time, so formats compare at a glance (names.rs).
function rmSampleNames(parsed, n = 1) {
  return rm('sample_names', { lists: rmLists().lists, variants: parsed.variants || [], n });
}

function rmRenderFormatSummary() {
  if (!rmEngine.x) return;
  const sum = document.getElementById('rm-format-sum');
  if (!sum) return;
  const on = getActiveNameSettings().formats.filter(f => f.on);
  const scope = getSelectedRedaction() ? '' : ' · new bars';
  sum.textContent = `${on.length ? on.map(f => nameFormatLabel(f.pattern)).join(' · ') : 'none on'}${scope}`;
}

// A part's case, as compact buttons — [case, label, in words].
const RM_KASES = [['as', 'Aa', 'As the list writes it'], ['upper', 'AA', 'In capitals'], ['lower', 'aa', 'In lowercase']];
const RM_INITIAL_KASES = [['as', 'A', 'A capital'], ['lower', 'a', 'In lowercase']];
const RM_PART_KINDS = [['name', 'Name'], ['title', 'Title'], ['email', 'E-mail']];
// What a text pill offers at a click — [characters, label, in words];
// anything else is typed.
const RM_TEXT_PRESETS = [
  [' ', '␣', 'a space'], [', ', ',␣', 'a comma and a space'], [',', ',', 'a comma'], ['.', '.', 'a full stop'],
  ['. ', '.␣', 'a full stop and a space'], ['_', '_', 'an underscore'], ['-', '-', 'a hyphen'], ['@', '@', 'an at sign'],
];
// What the palette adds — [what (nameTreeAdd), label, colour].
const RM_PALETTE = [
  ['first', 'First', 'name'], ['middleInitial', 'Middle', 'name'], ['last', 'Last', 'name'],
  ['prefix', 'Title', 'title'], ['suffix', 'Suffix', 'title'], ['mr|ms', 'Mr / Ms', 'title'],
  ['email', 'E-mail', 'email'], ['text', 'Text', 'text'],
];
// One format making more names than this is told it will take a while to measure.
const RM_MANY_NAMES = 20000;

const rmPath = s => String(s).split('.').map(Number);

function rmPillLabel(x) {
  return x.t === 'text' ? x.s.replace(/ /g, '␣') : x.alts.map(a => `${a.pre}${a.word}${a.post}`).join(' | ');
}

function rmPillTitle(x) {
  if (x.t === 'text') return `“${x.s}” stands as typed`;
  return x.alts.map(a => {
    const kase = a.kase === 'lower' ? ' in lowercase' : a.kase === 'upper' && a.word.length > 1 ? ' in capitals' : '';
    const around = [a.pre && `“${a.pre}” before it`, a.post && `“${a.post}” after it`].filter(Boolean).join(' and ');
    return `${NAME_PART_DEFS[a.field].label}${kase}${around ? `, ${around}` : ''}`;
  }).join('; or ');
}

/** A run of the tree as pills — an optional group around its own. Only the
 *  track's own pills and groups are dragged. */
function rmPillsHtml(nodes, at = []) {
  return nodes.map((x, i) => {
    const path = [...at, i], p = path.join('.'), top = !at.length;
    const drag = top ? ' data-drag' : '';
    if (x.t === 'opt') {
      return `<span class="rm-opt" data-path="${p}"${drag} title="Optional: names are made with it and without it">
          <button type="button" class="rm-opt-tag" data-act="opt-unwrap" title="Optional — click to make it required" aria-label="Optional: make it required">?</button>${rmPillsHtml(x.body, path)}</span>`;
    }
    const sel = rmUi.pill === p;
    const kind = x.t === 'text' ? 'text' : NAME_PART_DEFS[x.alts[0].field].kind;
    const title = `${rmPillTitle(x)} · click to change it${top ? ', drag to move it' : ''}`;
    return `<button type="button" class="rm-pill is-${kind}${sel ? ' is-sel' : ''}" data-act="pill" data-path="${p}"${drag} aria-expanded="${sel}" title="${escAttr(title)}">${escAttr(rmPillLabel(x))}</button>`;
  }).join('');
}

/** The selected pill's controls: a part's choices (each its part, case and
 *  full stop), or a text's characters; optional or not; move and remove. */
function rmPillPop(tree) {
  if (rmUi.pill == null) return '';
  const path = rmPath(rmUi.pill);
  const at = nameTreeAt(tree, path);
  const x = at?.node;
  if (!x || x.t === 'opt') return '';
  const btn = (act, icon, title, extra = '', off = false) => `<button type="button" class="rm-icon-btn" data-act="${act}"${extra} title="${title}" aria-label="${title}"${off ? ' disabled' : ''}>${rmIcon(icon)}</button>`;
  // a part steps over text to the next part; text steps one place
  const can = dir => {
    for (let j = at.i + dir; at.seq[j]; j += dir) if (x.t === 'text' || at.seq[j].t !== 'text') return true;
    return false;
  };
  const foot = `<div class="rm-pop-foot">
      <label class="rm-check" title="Names are made with it and without it"><input type="checkbox" data-act="pill-opt"${path.length > 1 ? ' checked' : ''}> Optional</label>
      <span class="rm-pop-acts">${btn('pill-move', 'arrow_back', 'Move it left', ' data-dir="-1"', !can(-1))}${btn('pill-move', 'arrow_forward', 'Move it right', ' data-dir="1"', !can(1))}${btn('pill-remove', 'delete', 'Remove it')}</span>
    </div>`;
  if (x.t === 'text') {
    return `<div class="rm-pop" data-path="${rmUi.pill}">
        <div class="rm-seg">${RM_TEXT_PRESETS.map(([v, l, t]) => `<button type="button" class="rm-seg-btn${x.s === v ? ' on' : ''}" data-act="text-set" data-v="${escAttr(v)}" title="${escAttr(t)}" aria-pressed="${x.s === v}">${escAttr(l)}</button>`).join('')}</div>
        <input type="text" class="rm-input rm-mono" data-act="text-input" value="${escAttr(x.s)}" spellcheck="false" autocomplete="off" aria-label="The text, as it stands">
        ${foot}
      </div>`;
  }
  const parts = a => RM_PART_KINDS.map(([kind, label]) => `<optgroup label="${label}">${Object.entries(NAME_PART_DEFS)
    .filter(([, d]) => d.kind === kind)
    .map(([f, d]) => `<option value="${f}"${f === a.field ? ' selected' : ''}>${escAttr(d.label)}</option>`).join('')}</optgroup>`).join('');
  const seg = (on, attrs, title, label) => `<button type="button" class="rm-seg-btn${on ? ' on' : ''}" ${attrs} aria-pressed="${on}" title="${title}">${label}</button>`;
  const kases = (a, k) => (a.word.length === 1 ? RM_INITIAL_KASES : RM_KASES)
    .map(([v, l, t]) => seg(v === nameAltKase(a), `data-act="alt-kase" data-k="${k}" data-v="${v}"`, t, l)).join('');
  const alt = (a, k) => `<div class="rm-alt">
      ${k ? '<span class="rm-alt-or">or</span>' : ''}
      <select class="rm-select" data-act="alt-field" data-k="${k}" aria-label="Part">${parts(a)}</select>
      <span class="rm-seg" role="group" aria-label="Case">${kases(a, k)}</span>
      ${seg(a.post.endsWith('.'), `data-act="alt-dot" data-k="${k}"`, 'A full stop after it', '.')}
      ${x.alts.length > 1 ? btn('alt-remove', 'close', 'Remove this choice', ` data-k="${k}"`) : ''}
    </div>`;
  return `<div class="rm-pop" data-path="${rmUi.pill}">
      ${x.alts.map(alt).join('')}
      <button type="button" class="rm-link-btn" data-act="alt-add" title="Names are made with either part">+ or another part</button>
      ${foot}
    </div>`;
}

function rmPaletteHtml() {
  return `<div class="rm-palette" role="group" aria-label="Add to the format">${RM_PALETTE.map(([what, label, kind]) => `<button type="button" class="rm-pal is-${kind}" data-act="pal-add" data-add="${what}" data-paldrag title="Add ${escAttr(what === 'text' ? 'text' : label)} — click, or drag it into place">${rmIcon('add')}${escAttr(label)}</button>`).join('')}</div>`;
}

// The names a format makes for the active settings (its filter too), counted as
// the bar writes them (in its letter case, two spellings may be one name), and
// some of them.
function rmFormatEg(f, parsed, s) {
  if (parsed.error) return `<span class="is-warn">${escAttr(parsed.error)}</span>`;
  const n = makeNames({ ...s, formats: [{ ...f, on: true }] }, getSelectedRedaction()).size;
  const eg = rmSampleNames(parsed, 3);
  const count = n
    ? `<span${n > RM_MANY_NAMES ? ' class="is-warn" title="Every name is measured against the bar: this many takes a while"' : ''}>${rmNumber(n)} ${n === 1 ? 'name' : 'names'}</span>`
    : '<span class="is-warn">No names: nobody in the lists that are on has every part it asks for, or the filter leaves them out</span>';
  return `${eg.length ? `e.g. ${eg.map(escAttr).join(' · ')} · ` : ''}${count}`;
}

/** An open format's pills, the selected one's controls, the palette, and
 *  the names it makes. */
function rmPillEditor(f, s = getActiveNameSettings()) {
  const parsed = parseNamePattern(f.pattern);
  if (!parsed.tree) return `<p class="rm-note is-warn">${escAttr(parsed.error)} — change it under Type a pattern.</p>`;
  return `<div class="rm-pills" aria-label="The format, part by part">${parsed.tree.length ? rmPillsHtml(parsed.tree) : '<span class="rm-pills-empty">Add parts from below</span>'}</div>
    ${rmPillPop(parsed.tree)}
    ${rmPaletteHtml()}
    <p class="rm-eg">${rmFormatEg(f, parsed, s)}</p>`;
}

function rmFormatRow(f, s) {
  const open = rmUi.openFormat === f.id;
  const parsed = parseNamePattern(f.pattern);
  const label = nameFormatLabel(f.pattern);
  return `<li class="rm-format${open ? ' is-open' : ''}${f.on ? '' : ' is-off'}" data-fid="${escAttr(f.id)}">
      <div class="rm-format-row">
        <input type="checkbox" data-act="fmt-on"${f.on ? ' checked' : ''} aria-label="Use ${escAttr(label)}">
        <button type="button" class="rm-format-label" data-act="fmt-edit" aria-expanded="${open}" title="Change this format">${escAttr(label)}${rmIcon(open ? 'expand_less' : 'expand_more')}</button>
        <span class="rm-format-eg">${escAttr(rmSampleNames(parsed)[0] || '')}</span>
        <button type="button" class="rm-icon-btn" data-act="fmt-remove" title="Remove this format" aria-label="Remove ${escAttr(label)}">${rmIcon('close')}</button>
      </div>
      ${open ? `<div class="rm-editor">
        <div class="rm-pilled">${rmPillEditor(f, s)}</div>
        <details class="rm-pattern"${!parsed.tree || rmUi.patternOpen ? ' open' : ''} data-ui="patternOpen">
          <summary>Type a pattern</summary>
          <input type="text" class="rm-input rm-mono" data-act="ed-pattern" value="${escAttr(f.pattern)}" spellcheck="false" autocomplete="off" aria-label="Pattern">
          <p class="rm-err" role="alert"></p>
          <p class="rm-hint">Parts: {First} {Middle} {Last} {F} {M} {L} {Nick} {Title} {Suffix} {Mr} {Ms} {Mrs} {Miss} {Email} {User} {Domain} — in capitals for capitals, in lowercase for lowercase. [ … ] is optional and {First|Nick} either part; a \\ writes the sign after it as it stands. Every other character stands as typed.</p>
        </details>
      </div>` : ''}
    </li>`;
}

/** The Format section: the active settings' formats, one open in the editor. */
function rmRenderFormat() {
  if (!rmEngine.x) return;
  rmUi.settings = getActiveNameSettings();
  rmRenderFormatSummary();
  const host = document.getElementById('rm-format');
  if (!host) return;
  const s = getActiveNameSettings();
  // the control that had the focus has it again in the new markup
  const a = document.activeElement;
  const refocus = a && host.contains(a) && a.dataset.act ? rmControlSelector(a) : null;
  host.innerHTML = `<div class="rm-scope">
      <span>${rmScopeText()}</span>
      <button type="button" class="rm-link-btn" data-act="apply-all" title="Give every bar — and every new one — these formats and spellings">Apply to all bars</button>
    </div>
    ${s.field && NAME_FIELDS[s.field] ? `<p class="rm-hint rm-field">This bar hides ${NAME_FIELDS[s.field].label}: ${NAME_FIELDS[s.field].why}. Its formats follow from that until you change one.</p>` : ''}
    ${s.capitals && !s.own ? '<p class="rm-hint rm-field">This document writes last names in capitals, so the formats do too, until you change one.</p>' : ''}
    <ul class="rm-formats">${s.formats.map(f => rmFormatRow(f, s)).join('')}</ul>
    <div class="rm-format-foot">
      <select class="rm-select" data-act="fmt-add" aria-label="Add a format">
        <option value="">Add a format</option>
        ${NAME_FORMAT_PRESETS.map(p => `<option value="${escAttr(p)}">${escAttr(nameFormatLabel(p))}</option>`).join('')}
      </select>
      <span class="rm-aliases" title="A person can have several spellings in a list (Abraham / Abe); off, only the first counts">
        Every spelling of
        <label class="rm-check"><input type="checkbox" data-act="alias-first"${s.aliases.first ? ' checked' : ''}> first</label>
        <label class="rm-check"><input type="checkbox" data-act="alias-last"${s.aliases.last ? ' checked' : ''}> last names</label>
      </span>
    </div>`;
  if (refocus) host.querySelector(refocus)?.focus();
}

// Whose formats the section edits, and how many names they make there.
function rmScopeText() {
  const box = getSelectedRedaction();
  const n = box ? getBoxCandidates(box).length : makeNames(getActiveNameSettings()).size;
  return `${box ? 'For this bar' : 'For new bars'} · ${rmNumber(n)} ${n === 1 ? 'name' : 'names'}`;
}

// The counts follow the settings — a filter changed, a pattern typed —
// without the section's fields being drawn again.
function rmRenderFormatCounts() {
  if (!rmEngine.x) return;
  const host = document.getElementById('rm-format');
  if (!host) return;
  const scope = host.querySelector('.rm-scope span');
  if (scope) scope.textContent = rmScopeText();
  const s = getActiveNameSettings();
  for (const li of host.querySelectorAll('.rm-format.is-open')) {
    const f = rmFormatOf(li);
    const eg = li.querySelector('.rm-eg');
    if (f && eg) eg.innerHTML = rmFormatEg(f, parseNamePattern(f.pattern), s);
  }
}

// A control found again by what it does, in its format, after the markup
// around it was drawn anew (the selected pill's controls are one at a time).
function rmControlSelector(el) {
  const q = v => `"${String(v).replace(/["\\]/g, '\\$&')}"`;
  const d = el.dataset;
  const fid = el.closest('[data-fid]')?.dataset.fid;
  const by = ['path', 'k', 'dir', 'v', 'add'].map(k => (d[k] != null ? `[data-${k}=${q(d[k])}]` : '')).join('');
  return `${fid != null ? `[data-fid=${q(fid)}] ` : ''}${el.closest('.rm-pop') ? '.rm-pop ' : ''}[data-act=${q(d.act)}]${by}`;
}

const rmFormatOf = el => {
  const fid = el.closest('[data-fid]')?.dataset.fid;
  return getActiveNameSettings().formats.find(f => f.id === fid) || null;
};

// A change made with the pills, on a copy of the format's tree, written
// back as its pattern. `edit` returns the path to select after it — null
// for none, nothing to keep the selection.
function rmEditTree(el, edit) {
  const f = rmFormatOf(el);
  const tree = f && parseNamePattern(f.pattern).tree;
  if (!tree) return;
  const copy = structuredClone(tree);
  const sel = edit(copy);
  rmSettingsStep('name format', s => { f.pattern = patternOfNameTree(copy); ownFormats(s); });
  if (sel !== undefined) rmUi.pill = sel ? sel.join('.') : null;
  rmRenderFormat();
  nameSettingsChanged();
}

// A change to the selected pill: change(node, tree, path), as rmEditTree's edit.
function rmEditPill(el, change) {
  const path = rmPath(el.closest('.rm-pop')?.dataset.path ?? '');
  rmEditTree(el, tree => {
    const x = nameTreeAt(tree, path)?.node;
    return x ? change(x, tree, path) : undefined;
  });
}

// While a field of the editor has the focus, what follows its format's
// pattern is drawn again around it: the row's label and example, the pills,
// the names it makes, and the typed pattern unless that is the field.
function rmRefreshFormat(li, f) {
  const parsed = parseNamePattern(f.pattern);
  const label = li.querySelector('.rm-format-label');
  if (label) label.innerHTML = `${escAttr(nameFormatLabel(f.pattern))}${rmIcon('expand_less')}`;
  const eg = li.querySelector('.rm-format-eg');
  if (eg) eg.textContent = rmSampleNames(parsed)[0] || '';
  const pills = li.querySelector('.rm-pills');
  if (pills && parsed.tree) pills.innerHTML = rmPillsHtml(parsed.tree);
  const names = li.querySelector('.rm-eg');
  if (names) names.innerHTML = rmFormatEg(f, parsed, getActiveNameSettings());
  const typed = li.querySelector('[data-act="ed-pattern"]');
  if (typed && document.activeElement !== typed) typed.value = f.pattern;
}

// Typing a pattern: the format follows each keystroke that leaves it
// readable, its pills drawn afresh; the field keeps the focus.
function rmTypePattern(input) {
  const f = rmFormatOf(input);
  const li = input.closest('[data-fid]');
  if (!f || !li) return;
  const parsed = parseNamePattern(input.value);
  const err = li.querySelector('.rm-err');
  if (err) err.textContent = parsed.error || '';
  if (parsed.error) return;
  rmSettingsStep('name format', s => { f.pattern = input.value; ownFormats(s); }, `pattern:${f.id}`);
  rmUi.pill = null;   // the pills are other nodes now
  const pilled = li.querySelector('.rm-pilled');
  if (pilled) pilled.innerHTML = rmPillEditor(f);
  rmRefreshFormat(li, f);
  nameSettingsChangedSoon();
}

// Keep the input's original tree path usable even after deleting the last
// character. The pattern and track lose the pill immediately, but typing
// again in the same field can still put text back in exactly that spot.
function rmTypeText(input) {
  const f = rmFormatOf(input);
  const li = input.closest('[data-fid]');
  const p = input.closest('.rm-pop')?.dataset.path;
  if (!f || !li || p == null) return;
  input.dataset.originalPattern ??= f.pattern;
  const copy = structuredClone(parseNamePattern(input.dataset.originalPattern).tree);
  if (!copy) return;
  const path = rmPath(p);
  const x = nameTreeAt(copy, path)?.node;
  if (x?.t !== 'text') return;
  if (input.value) x.s = input.value;
  else nameTreeRemove(copy, path);
  rmUi.pill = input.value ? p : null;
  rmSettingsStep('name format', s => { f.pattern = patternOfNameTree(copy); ownFormats(s); }, `pattern:${f.id}`);
  rmRefreshFormat(li, f);
  nameSettingsChangedSoon();
}

function rmNextFormatId(s) {
  const n = Math.max(0, ...s.formats.map(f => parseInt(String(f.id).replace(/\D/g, ''), 10) || 0));
  return `f${n + 1}`;
}

// ── The panel: dragging pills ───────────────────────────────
// A pill of the track — or an optional group, as one — is dragged to a place
// between two others, or onto the middle of another part to swap the two; a
// palette button is dragged to where its part goes. Pointer events, so a
// finger drags too; a press that does not move is a click.
const RM_DRAG_START_PX = 5;

function rmOnPointerDown(e) {
  if (e.button !== 0) return;
  const src = e.target.closest('[data-drag], [data-paldrag]');
  const track = src?.closest('.rm-editor')?.querySelector('.rm-pills');
  if (!track) return;
  const x0 = e.clientX, y0 = e.clientY;
  let drag = null;
  const move = ev => {
    if (!drag && Math.hypot(ev.clientX - x0, ev.clientY - y0) < RM_DRAG_START_PX) return;
    drag ||= rmDragStart(src, track, ev);
    rmDragOver(drag, ev);
  };
  const end = ev => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', end);
    document.removeEventListener('pointercancel', end);
    if (!drag) return;
    // the click that ends a drag is not a click
    rmUi.dragged = true;
    setTimeout(() => { rmUi.dragged = false; }, 0);
    rmDragEnd(drag, ev.type === 'pointerup');
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', end);
  document.addEventListener('pointercancel', end);
}

function rmDragStart(src, track, ev) {
  const r = src.getBoundingClientRect();
  const ghost = src.cloneNode(true);
  ghost.classList.add('rm-ghost');
  ghost.style.width = `${r.width}px`;
  document.body.appendChild(ghost);
  const caret = document.createElement('span');
  caret.className = 'rm-caret';
  caret.hidden = true;
  track.appendChild(caret);
  src.classList.add('is-dragged');
  els.namesPanel?.classList.add('is-dragging');
  return {
    src, track, ghost, caret, dx: ev.clientX - r.left, dy: ev.clientY - r.top, target: null,
    from: src.hasAttribute('data-drag') ? +src.dataset.path : null,   // a pill of the track
    add: src.dataset.add || null,                                     // a palette button
  };
}

// Where a drop would land: { swap: i } onto the middle of another part, or
// { at: i } between two units, by the nearest edge — rows weigh more than
// columns, as the track wraps. Null well off the track.
function rmDropTarget(drag, x, y) {
  const tr = drag.track.getBoundingClientRect();
  const PAD = 24;
  if (x < tr.left - PAD || x > tr.right + PAD || y < tr.top - PAD || y > tr.bottom + PAD) return null;
  const units = [...drag.track.children].filter(c => c.hasAttribute('data-drag'));
  if (!units.length) return { at: 0, x: tr.left + 8, y: tr.top + 6, h: tr.height - 12 };
  const part = drag.from != null && !drag.src.classList.contains('is-text');
  let best = null;
  units.forEach((u, i) => {
    const r = u.getBoundingClientRect();
    if (part && i !== drag.from && !u.classList.contains('is-text')
      && x > r.left + r.width / 4 && x < r.right - r.width / 4 && y >= r.top && y <= r.bottom) {
      best = { swap: i };
    }
    for (const [edge, at] of [[r.left, i], [r.right, i + 1]]) {
      const d = Math.abs(x - edge) + 3 * Math.max(0, Math.abs(y - (r.top + r.height / 2)) - r.height / 2);
      if (!best || (best.swap == null && d < best.d)) best = { at, d, x: edge, y: r.top, h: r.height };
    }
  });
  return best;
}

function rmDragOver(drag, ev) {
  drag.ghost.style.transform = `translate(${ev.clientX - drag.dx}px, ${ev.clientY - drag.dy}px)`;
  const t = drag.target = rmDropTarget(drag, ev.clientX, ev.clientY);
  const units = [...drag.track.children].filter(c => c.hasAttribute('data-drag'));
  units.forEach((u, i) => u.classList.toggle('is-swap', t?.swap === i));
  drag.caret.hidden = !t || t.swap != null;
  if (drag.caret.hidden) return;
  const tr = drag.track.getBoundingClientRect();
  drag.caret.style.left = `${t.x - tr.left - 2}px`;
  drag.caret.style.top = `${t.y - tr.top}px`;
  drag.caret.style.height = `${t.h}px`;
}

function rmDragEnd(drag, drop) {
  drag.ghost.remove();
  drag.caret.remove();
  drag.src.classList.remove('is-dragged');
  els.namesPanel?.classList.remove('is-dragging');
  const t = drop ? drag.target : null;
  if (!t) { rmRenderFormat(); return; }
  rmEditTree(drag.track, tree => {
    if (drag.add) {
      const path = nameTreeAdd(tree, drag.add, t.at);
      return drag.add === 'text' ? path : null;
    }
    if (t.swap != null) [tree[drag.from], tree[t.swap]] = [tree[t.swap], tree[drag.from]];
    else nameTreeMove(tree, drag.from, t.at);
    return null;
  });
}

// ── The panel: filter ───────────────────────────────────────

function rmRenderFilterSummary() {
  const sum = document.getElementById('rm-filter-sum');
  if (!sum) return;
  const s = getActiveNameSettings();
  const parts = [];
  if (s.startsWith) parts.push(`starts “${s.startsWith}”${s.startsWithAuto ? ' (seen)' : ''}`);
  if (s.endsWith) parts.push(`ends “${s.endsWith}”${s.endsWithAuto ? ' (seen)' : ''}`);
  const kept = NAME_GENDERS.filter(([k]) => s.gender[k]);
  if (kept.length < NAME_GENDERS.length) parts.push(kept.map(([, l]) => l.toLowerCase()).join(' + ') || 'nobody');
  sum.textContent = parts.join(' · ') || 'none';
}

/** The Filter section: the selected bar's starts-with / ends-with and
 *  gender (a bar's own; hidden with none selected). */
function rmRenderFilter() {
  const box = getSelectedRedaction();
  document.getElementById('rm-filter-sec')?.classList.toggle('hidden', !box);
  if (!box) return;
  const s = ensureBoxNameSettings(box);
  for (const [id, v] of [['ns-starts-with', s.startsWith], ['ns-ends-with', s.endsWith]]) {
    const input = document.getElementById(id);
    if (input && document.activeElement !== input) input.value = v || '';
  }
  for (const [k] of NAME_GENDERS) {
    const check = document.getElementById(`ns-gender-${k}`);
    if (check) check.checked = !!s.gender[k];
  }
  rmRenderFilterSummary();
}

// ── The panel: name lists ───────────────────────────────────

const RM_YOURS_SHOWN = 40;

// How much a list of people records beyond the names — what a gender
// filter, a middle initial or an e-mail part has to go on.
function rmListFields(l) {
  if (!l.entries.some(e => e?.first?.length)) return '';
  const n = test => rmNumber(l.entries.filter(e => e && e.text == null && test(e)).length);
  return `<span class="rm-list-fields">${n(e => e.gender === 'f' || e.gender === 'm')} with a gender · ${n(e => e.middle.length)} a middle name · ${n(e => e.email.length)} an e-mail</span>`;
}

/** The Names section: which lists bars are matched against, Your names, the hidden. */
function rmRenderNames() {
  const on = state.nameLists.filter(l => l.on);
  const sum = document.getElementById('rm-names-sum');
  if (sum) {
    const total = on.reduce((n, l) => n + nameListCount(l), 0);
    const loading = on.some(l => l.status === 'loading');
    sum.textContent = on.length ? `${on.map(l => l.label).join(' + ')} · ${loading ? 'loading' : rmNumber(total)}` : 'no list on';
    sum.classList.toggle('is-warn', !on.length || on.some(l => l.status === 'error'));
  }
  const host = document.getElementById('rm-names');
  if (!host) return;
  const status = l => (l.status === 'loading' ? 'loading' : l.status === 'error' ? 'failed to load' : rmNumber(nameListCount(l)));
  const yours = state.customCandidates;
  host.innerHTML = `<ul class="rm-lists">${state.nameLists.map(l => `<li class="rm-list${l.status === 'error' ? ' is-error' : ''}">
        <label class="rm-check" title="${escAttr(l.file || 'The names typed or pasted into the field above')}">
          <input type="checkbox" data-act="list-on" data-list="${escAttr(l.id)}"${l.on ? ' checked' : ''}> ${escAttr(l.label)}</label>
        <span class="rm-count"${l.error ? ` title="${escAttr(l.error)}"` : ''}>${status(l)}</span>
        ${l.id !== YOUR_NAMES ? rmListFields(l) : ''}
      </li>`).join('')}</ul>
    ${yours.length ? `<div class="rm-yours">${yours.slice(0, RM_YOURS_SHOWN).map((n, i) => `<span class="rm-token">${escAttr(n)}<button type="button" class="rm-token-x" data-act="yours-remove" data-i="${i}" aria-label="Remove ${escAttr(n)}">${rmIcon('close')}</button></span>`).join('')}
        ${yours.length > RM_YOURS_SHOWN ? `<span class="rm-more-note">and ${rmNumber(yours.length - RM_YOURS_SHOWN)} more</span>` : ''}
        <button type="button" class="rm-link-btn" data-act="yours-clear">Clear</button></div>` : ''}
    ${state.hiddenEntries.size ? `<p class="rm-hidden">${rmNumber(state.hiddenEntries.size)} hidden from every bar · <button type="button" class="rm-link-btn" data-act="unhide">Show again</button></p>` : ''}`;
}

// ── The panel: wiring ───────────────────────────────────────

// The right side is shared with the host's other side panels (Recto's Text
// panel, another plugin's), one at a time: a panel shown says so on the bus
// ('sidepanel:shown', { id }) and every other one hides — so this panel's tool
// switches to it from whichever panel was showing, and that panel's tool back.
// Whether it is shown is kept in this browser; the first time, it is.
const RM_PANEL_KEY = 'recto.nameMatching.open';
function rmSetPanelOpen(open, { announce = true } = {}) {
  const panel = els.namesPanel;
  if (!panel) return;
  panel.classList.toggle('hidden', !open);
  if (!open) rmHideInfo();
  document.getElementById('toggle-tools')?.classList.toggle('active', open);
  try { localStorage.setItem(RM_PANEL_KEY, open ? '1' : '0'); } catch { /* this session only */ }
  if (open && announce) window.PDFHooks?.emit('sidepanel:shown', { id: panel.id });
}
window.PDFHooks?.on('sidepanel:shown', ({ id } = {}) => {
  const panel = els.namesPanel;
  if (panel && id !== panel.id && !panel.classList.contains('hidden')) rmSetPanelOpen(false, { announce: false });
});
// A bar pressed on the page brings its names up: the panel is shown, from
// whichever panel was showing, and a bar partly out of view comes into it. On
// release, not on the press: either one moves the page, and the bar would be
// dragged along under the pointer (a click on a bar half out of view took it,
// and the whole line it stands on, 190 px down the page). A bar that was dragged
// stays as it was put: the page does not go after it. A bar chosen in another
// panel's list leaves that panel where it is, and with a tool in hand a press on
// the page is the tool's.
let rmHeld = null, rmResizing = null;   // rmHeld: the bar under a pressed button — { id, at: where it stood, opens, show }
document.addEventListener('mousedown', e => {
  const id = e.target.closest?.('svg.text-layer .utb-group')?.dataset.id, box = id ? utbState.getBox(id) : null;
  rmResizing = e.target.classList?.contains('utb-edge') ? id : null;
  rmHeld = box?.type !== 'redaction' ? null
    : { id, at: rmGeometry(box), opens: e.button === 0 && !state.activeTool, show: false };
}, true);
document.addEventListener('mouseup', () => {
  const held = rmHeld;
  rmHeld = rmResizing = null;
  const opens = !!held?.opens && !!els.namesPanel?.classList.contains('hidden');
  if (!opens && !held?.show) return;
  setTimeout(() => {                                       // after the release's own handlers
    const box = utbState.getBox(held.id);
    if (!box || utbState.selectedId !== held.id) return;
    if (opens) {
      rmSetPanelOpen(true);
      rmRenderPanel();
    }
    if (opens || rmGeometry(box) === held.at) rmShowBar(held.id);
  }, 0);
}, true);
// As the user left it — at load, so a panel of a later plugin sees whether
// this one is showing when it decides whether to show itself.
(function rmRestorePanel() {
  let kept = null;
  try { kept = localStorage.getItem(RM_PANEL_KEY); } catch { /* the default: shown */ }
  if (kept === '0') {
    els.namesPanel?.classList.add('hidden');
    document.getElementById('toggle-tools')?.classList.remove('active');
  }
})();

function rmAddTypedNames() {
  if (!rmEngine.x) return;
  const input = els.nameInput;
  const names = splitNames(input?.value || '');
  if (!names.length) return;
  addCustomNames(names);
  input.value = '';
  rmGrow(input);
  rmRenderTry();
}

// The name field grows with a pasted list, up to a few lines.
function rmGrow(input) {
  if (!input) return;
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight + 2, 140)}px`;
}

function rmOnClick(e) {
  if (rmUi.dragged) return;   // the end of a drag
  const t = e.target.closest('[data-act]');
  const act = t?.dataset.act;
  if (!rmEngine.x && act !== 'close') return;      // (a panel whose matcher never came can still be closed)
  const box = getSelectedRedaction();
  if (!t) {
    // a fitting name: pin it on the bar — or, pinned already, unpin it
    const row = e.target.closest('.rm-fit.is-pickable');
    if (row && box) setBoxMatch(box.id, row.classList.contains('is-pinned') ? null : row.dataset.key);
    return;
  }
  switch (act) {
    case 'close': rmSetPanelOpen(false); break;
    case 'add-names': rmAddTypedNames(); break;
    case 'more': rmUi.allFits = true; rmRenderBar(); break;
    case 'select-bar': selectRedaction(t.dataset.id); break;
    case 'info':   // pins the card (a hover only shows it); from the keyboard, the focus goes in
      if (rmUi.info.anchor === t && rmUi.info.pinned) rmHideInfo();
      else rmShowInfo(t, { pin: true, focus: e.detail === 0 });
      break;
    case 'hide': {
      const row = t.closest('.rm-fit');
      if (row && box) hideMatch(box.id, row.dataset.key);
      break;
    }
    case 'apply-all': applyNameFormatToAll(); break;
    case 'fmt-edit': {
      const f = rmFormatOf(t);
      rmUi.openFormat = f && rmUi.openFormat !== f.id ? f.id : null;
      rmUi.pill = null;
      rmRenderFormat();
      break;
    }
    case 'fmt-remove': {
      const f = rmFormatOf(t);
      if (!f) break;
      rmSettingsStep('name format', s => { s.formats = s.formats.filter(x => x !== f); ownFormats(s); });
      rmRenderFormat();
      nameSettingsChanged();
      break;
    }
    // the pill editor
    case 'pill':
      rmUi.pill = rmUi.pill === t.dataset.path ? null : t.dataset.path;
      rmRenderFormat();
      break;
    case 'opt-unwrap': {
      const path = rmPath(t.closest('[data-path]').dataset.path);
      rmEditTree(t, tree => { nameTreeUnwrap(tree, path); return null; });
      break;
    }
    case 'pal-add':
      rmEditTree(t, tree => {
        const path = nameTreeAdd(tree, t.dataset.add);
        return t.dataset.add === 'text' ? path : null;
      });
      break;
    case 'pill-move': rmEditPill(t, (x, tree, path) => nameTreeStep(tree, path, +t.dataset.dir)); break;
    case 'pill-remove': rmEditPill(t, (x, tree, path) => { nameTreeRemove(tree, path); return null; }); break;
    case 'alt-add': rmEditPill(t, x => { x.alts.push(nameAltOf(nameAltNext(x), nameAltKase(x.alts[x.alts.length - 1]))); }); break;
    case 'alt-remove': rmEditPill(t, x => { x.alts.splice(+t.dataset.k, 1); }); break;
    case 'alt-kase':
      rmEditPill(t, x => {
        const k = +t.dataset.k, a = x.alts[k];
        x.alts[k] = nameAltOf(a.field, t.dataset.v, a.pre, a.post);
      });
      break;
    case 'alt-dot':
      rmEditPill(t, x => {
        const a = x.alts[+t.dataset.k];
        a.post = a.post.endsWith('.') ? a.post.slice(0, -1) : `${a.post}.`;
      });
      break;
    case 'text-set': rmEditPill(t, x => { x.s = t.dataset.v; }); break;
    case 'yours-remove': {
      const i = +t.dataset.i;
      hideNameEntries([{ list: YOUR_NAMES, index: i }]);
      break;
    }
    case 'yours-clear':
      if (confirm(`Remove all ${state.customCandidates.length} of Your names?`)) {
        state.customCandidates = [];
        setNameList(YOUR_NAMES);
      }
      break;
    case 'unhide': state.hiddenEntries.clear(); namesChanged(); break;
  }
}

function rmOnChange(e) {
  if (!rmEngine.x) return;
  const t = e.target;
  const act = t.dataset?.act;
  if (!act) return;
  switch (act) {
    case 'fmt-on': {
      const f = rmFormatOf(t);
      if (f) rmSettingsStep('name format', s => { f.on = t.checked; ownFormats(s); });
      t.closest('.rm-format')?.classList.toggle('is-off', !t.checked);
      nameSettingsChanged();
      break;
    }
    case 'fmt-add': {
      if (!t.value) break;
      const f = { id: rmNextFormatId(getActiveNameSettings()), pattern: t.value, on: true };
      rmSettingsStep('name format', s => { s.formats.push(f); ownFormats(s); });
      rmUi.openFormat = f.id;
      rmUi.pill = null;
      rmRenderFormat();
      nameSettingsChanged();
      break;
    }
    case 'alias-first': rmSettingsStep('spellings', s => { s.aliases.first = t.checked; }); nameSettingsChanged(); break;
    case 'alias-last': rmSettingsStep('spellings', s => { s.aliases.last = t.checked; }); nameSettingsChanged(); break;
    // the pill editor
    case 'alt-field':
      rmEditPill(t, x => {
        const k = +t.dataset.k, a = x.alts[k];
        x.alts[k] = nameAltOf(t.value, nameAltKase(a), a.pre, a.post);
      });
      break;
    case 'pill-opt':
      rmEditPill(t, (x, tree, path) => {
        if (t.checked) return nameTreeWrap(tree, path);
        // required again: the group around it opens, and it stands where the group stood
        const group = path.slice(0, -1);
        nameTreeUnwrap(tree, group);
        return [...group.slice(0, -1), group[group.length - 1] + path[path.length - 1]];
      });
      break;
    case 'text-input':   // the input event already removed an empty pill
      if (!t.value) rmRenderFormat();
      break;
    case 'gender': {
      if (!getSelectedRedaction()) break;
      rmSettingsStep('name filter', s => { s.gender[t.dataset.g] = t.checked; });
      rmRenderFilterSummary();
      nameSettingsChanged();
      break;
    }
    case 'list-on': {
      const list = nameList(t.dataset.list);
      if (list) { list.on = t.checked; namesChanged(); }
      break;
    }
  }
}

function rmOnInput(e) {
  if (!rmEngine.x) return;
  const t = e.target;
  if (t.dataset?.act === 'ed-pattern') { rmTypePattern(t); return; }
  if (t.dataset?.act === 'text-input') { rmTypeText(t); return; }
  if (t.id === 'ns-starts-with' || t.id === 'ns-ends-with') {
    if (!getSelectedRedaction()) return;
    const which = t.id === 'ns-starts-with' ? 'startsWith' : 'endsWith';
    rmSettingsStep('name filter', s => { s[which] = t.value.trim(); s[`${which}Auto`] = false; }, which);
    rmRenderFilterSummary();
    nameSettingsChangedSoon();
    return;
  }
  if (t === els.nameInput) {
    rmGrow(t);
    clearTimeout(rmUi.timers.try);
    rmUi.timers.try = setTimeout(rmRenderTry, 120);
  }
}

// Drag the panel's edge to make it wider (or, docked at the bottom on a
// narrow screen, taller); a double click goes back to the default size.
function rmWireResize(panel) {
  const grip = panel.querySelector('.rm-resize');
  if (!grip) return;
  grip.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    rmHideInfo();
    const bottom = matchMedia('(max-width: 768px)').matches;
    const start = bottom ? e.clientY : e.clientX;
    const size0 = bottom ? panel.offsetHeight : panel.offsetWidth;
    grip.setPointerCapture(e.pointerId);
    panel.classList.add('is-resizing');
    const move = ev => {
      const size = size0 - ((bottom ? ev.clientY : ev.clientX) - start);
      if (bottom) panel.style.setProperty('--rm-height', `${Math.round(Math.min(Math.max(size, 160), innerHeight * 0.9))}px`);
      else panel.style.setProperty('--rm-width', `${Math.round(Math.min(Math.max(size, 260), Math.min(760, innerWidth * 0.7)))}px`);
    };
    const end = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', end);
      grip.removeEventListener('pointercancel', end);
      panel.classList.remove('is-resizing');
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
  });
  grip.addEventListener('dblclick', () => {
    panel.style.removeProperty('--rm-width');
    panel.style.removeProperty('--rm-height');
  });
}

function rmWirePanel() {
  const panel = els.namesPanel;
  const toggle = document.getElementById('toggle-tools');
  // The panel starts open the first time (its toolbar button carries `active`),
  // then as it was left (rmRestorePanel); its tool shows or hides it.
  toggle?.addEventListener('click', () => rmSetPanelOpen(!!panel?.classList.contains('hidden')));
  if (!panel) return;
  panel.addEventListener('click', rmOnClick);
  panel.addEventListener('change', rmOnChange);
  panel.addEventListener('input', rmOnInput);
  panel.addEventListener('pointerdown', rmOnPointerDown);
  // the ℹ card: a mouse over an ℹ, a press anywhere else, the focus leaving
  // it, the body scrolling or the window resizing
  panel.addEventListener('pointerover', rmInfoPointer);
  panel.addEventListener('pointerout', rmInfoPointer);
  document.addEventListener('pointerdown', e => {
    if (rmUi.info.key != null && !e.target.closest?.('.rm-info, #rm-info-card')) rmHideInfo();
  }, true);
  const card = document.getElementById('rm-info-card');
  card?.addEventListener('focusout', e => {
    const to = e.relatedTarget;
    if (to && !card.contains(to) && to !== rmUi.info.anchor) rmHideInfo();
  });
  panel.querySelector('.rm-body')?.addEventListener('scroll', () => { if (rmUi.info.key != null) rmPlaceInfo(); }, { passive: true });
  window.addEventListener('resize', () => { if (rmUi.info.key != null) rmPlaceInfo(); });
  // Escape closes the ℹ card — the ℹ has the focus again — or a pill's
  // controls, and the pill has the focus again
  panel.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (rmUi.info.key != null) {
      const back = e.target.closest?.('#rm-info-card') ? rmUi.info.anchor : null;
      rmHideInfo();
      back?.focus();
      e.stopPropagation();
      return;
    }
    const p = rmUi.pill ?? e.target.closest?.('.rm-pop')?.dataset.path;
    if (p == null || !e.target.closest?.('.rm-editor')) return;
    rmUi.pill = null;
    rmRenderFormat();
    panel.querySelector(`.rm-pill[data-path="${p}"]`)?.focus();
  });
  // a <details> the panel draws again keeps its open state (toggle does not bubble)
  panel.addEventListener('toggle', e => {
    const key = e.target.dataset?.ui;
    if (key) rmUi[key] = e.target.open;
  }, true);
  els.nameInput?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); rmAddTypedNames(); }
    else if (e.key === 'Escape' && els.nameInput.value) { els.nameInput.value = ''; rmGrow(els.nameInput); rmRenderTry(); }
  });
  rmWireResize(panel);
}

// The panel is wired and the lists are fetched at once; the panel is drawn,
// and the lists are read into names, when the engine is there — a moment later.
document.addEventListener('DOMContentLoaded', () => {
  window.utbUndo?.onChange?.(rmOnUndoStack);
  rmWirePanel();
  loadNameLists();
  // Until the engine is there the panel's body takes no input: nothing could be
  // done with it, and what was typed — a letter in the filter, a name entered —
  // would be dropped, or wiped when the panel is drawn from the settings.
  const body = els.namesPanel?.querySelector?.('.rm-body');
  if (body && !rmEngine.x) body.inert = true;
  rmEngineReady.then(ok => {
    if (body) body.inert = false;
    if (ok) {
      rmRenderPanel();
    } else {
      const host = document.getElementById('rm-bar');
      if (host) host.innerHTML = `<p class="rm-note is-warn">The name matcher could not be loaded (${escAttr(rmEngine.error || 'no reason given')}): no name is compared.</p>`;
    }
  });
});
