// Estimate text boundaries when redactions:connected fires. Recalculate
// from neighbours on each pass. The estimate may grow or shrink as OCR
// adds evidence. Reusing the previous estimate would accumulate drift.
// Leave manually moved bars alone.
//
// 1. Build words from visible character positions on the same line.
//    Ignore text mostly under the bar. Stop at another bar, or both
//    bars could expand across the same gap. Treat a touching capital
//    as a possible remnant and look beyond it for a neighbour.
// 2. Check punctuation direction. A closing mark binds to its left
//    and an opening mark to its right. A dash or slash attached to a
//    word can form a compound. A separate dash takes spaces. A quote
//    attached to a word closes it. An isolated quote can open a name.
// 3. Allow a space beside dictionary words, known names and capitalized
//    tokens. Measure it in the neighbour's style and size with HarfBuzz.
//    Account for stretched spaces on justified lines.
// 4. Allow missing letters too when a fragment completes a known word.
//    The gap must be near zero for covered letters or near their combined
//    width for visible letters missing from the text layer. Otherwise
//    treat the token as a complete word.
//
// Emit redaction:refined with the remnants. Guard calls into other plugins
// so the page also works when a provider is absent.

(function () {
  'use strict';

  // Punctuation facing the bar is not automatically flush against the hidden
  // word — it depends on which side the mark BINDS to. A mark that binds toward
  // the redaction is glued to it (no space); one that binds away from it, or
  // binds nothing, leaves a real inter-word space in between.
  //
  //   closing  . , ; : ! ? ) ] } » ” … %   bind LEFT   "Inc." "(2019)" "50%"
  //   opening  ( [ { « “ ¿ ¡               bind RIGHT  "(foo"
  //   medial   - – — / \ @ & _ ~           bind BOTH ways when glued to a word
  //                                        ("co-op"), neither when standing
  //                                        alone (a spaced dash)
  //   quotes   " ' ‘ ’ and the rest        bind to whichever side carries a
  //                                        word: a quote already glued to one
  //                                        has closed it, so the redaction is a
  //                                        separate word; a quote standing
  //                                        alone opens onto the redaction
  //   's 'd 'll … after the bar            the hidden word's own ending ("███’s
  //                                        conduct"): flush, no closed quote
  //
  // So `EPSTEIN, ███` has a space the old flush rule ate, while `███, and` is
  // still flush — the same comma, read from the other side.
  //
  // `<` and `>` are Unicode MATH symbols, not punctuation, but an email address
  // in angle brackets (`Klein <███>`) delimits exactly like a paren — so they
  // join the bracket classes rather than falling through to the word rule,
  // which would put a phantom space inside each bracket.
  const PUNCT_RE     = /[\p{P}<>]/u;
  const PUNCT_ONLY_RE = /^[\p{P}<>]+$/u;
  const PUNCT_CLOSE  = /[.,;:!?)\]}»›”…%>]/u;
  const PUNCT_OPEN   = /[([{«‹„‚¿¡<]/u;
  const PUNCT_MEDIAL = /[-–—/\\@&_~]/u;
  const WORD_ENDING  = /^['’](?:s|d|m|t|ll|re|ve)(?![\p{L}\p{N}])/iu;

  // The run of word characters (letters, apostrophes, hyphens) touching the bar:
  // the tail of the left neighbour, the head of the right one.
  const TOKEN_LEFT_RE  = /[\p{L}'’-]+$/u;
  const TOKEN_RIGHT_RE = /^[\p{L}'’-]+/u;

  // A refined bar narrower than this would be a degenerate zero-width box.
  const MIN_REFINED_WIDTH_PX = 4;
  // px the detector's edge may sit inside the true box edge (its AA rim): a
  // neighbour's spaced edge this close to the ink still places the bar
  const INK_RIM_PX = 2;

  // The black covers the hidden text, so it also counts the spaces beside it
  // (spacesByInk). Over 2,000 bars with a known text (recto-eval bars.mjs), an
  // edge with the right number of spaces lay at most half a pixel outside the
  // black; one that missed a space lay 0.9–2 px outside. The detector may put
  // the black's edge a pixel and a half inside the box's: only past that.
  const UNCOVERED_PX = 1.51;

  // Ink the reader could not name is the hidden text's when it touches the black
  // or stands this near it: the width of a letter's inner room.
  const TIP_NEAR_PX = 8;

  // A bar that opens its line: how far inside its black the hidden text may
  // start — the redactor's padding — when a reader is asked for the start the
  // page's lines share (its ocrStartColumn). What the document's bars between
  // two pens show of it and a margin, once a few sides have been seen; else
  // this much. Not more than it must be: quotes are indented 5 px apart, and
  // with 6.4 px in reach one line in fifty was given its neighbour's margin.
  const START_REACH_PX = 4;
  const START_REACH_RANGE_PX = [3, 8];
  const PAD_SEEN_MIN = 6;
  const PAD_SEEN_MARGIN_PX = 1.5;

  // A neighbour whose glyphs run further than this under the bar was read
  // from a sliver: its pen is evidence, but not lattice-exact. (A detector
  // column plus a glyph's side bearing is under 2 px; a comma the redactor's
  // box ran over is 2.75 px under on the reference page.)
  const PARTIAL_UNDER_PX = 2;

  // How far the missing letters of a fragment may sit from where the geometry
  // says they should be (relative to a space, with an absolute floor).
  const TOUCH_TOL_FRAC = 0.6;
  const TOUCH_TOL_MIN_PX = 2.5;

  // How many dictionary completions of a fragment are measured before giving up.
  const MAX_COMPLETIONS = 12;

  // A bar bounded by a sibling measures against the sibling's CURRENT edge,
  // which may itself move when the sibling is refined; a full run repeats
  // until a pass moves nothing (a settled bar costs a signature compare).
  const MAX_REFINE_PASSES = 3;

  // A measured space this far below the font's natural advance (relative,
  // with an absolute floor) is partly under the bar and says nothing.
  const JUSTIFY_TOL_FRAC = 0.12;
  const JUSTIFY_TOL_MIN_PX = 0.5;
  // Every pen sits on MuPDF's ¼-px lattice, so a gap read between two pens is
  // ±¼ px. Gaps this close to the typical one are the row's spaces; the row
  // is stretched when their mean sits above natural by more than the snapping
  // can leave in it (rowGaps: ¼ px per span over the gaps, never under a tenth
  // of a pixel).
  const SNAP_PX = 0.25;
  const SNAP_SPREAD_PX = 0.5;
  const STRETCH_MAX = 4;             // times the font's own space: a wider gap alone is a tab or the next column (of 1,388 measured the widest was three times)
  const STRETCH_MIN_PX = 0.1;

  const DICT_PATH = 'plugins/redaction_refiner/words.txt';
  const DICT_URL = assetURL(DICT_PATH);

  // Discover any extra word lists shipped in web/plugins/*/words*.txt via
  // RECTO_ASSETS without naming any optional plugin.
  function extraWordlistUrls() {
    const assets = globalThis.RECTO_ASSETS || {};
    const urls = [];
    for (const key of Object.keys(assets).sort()) {
      if (key === DICT_PATH) continue;
      const m = key.match(/^plugins\/[^/]+\/(words[^/]*\.txt)$/i);
      if (m && !/licen[cs]e/i.test(m[1])) urls.push(assetURL(key));
    }
    return urls;
  }

  // Sentence spacing. A typed memo may put TWO spaces after a sentence-ending
  // mark ("incident.  The same day" — a 9 px gap where a word gap is 5 on the
  // reference page), and a bar that opens a sentence ("plane. [Bledsoe] said")
  // starts that far in: read as one space, that bar came out a space too wide
  // with reader pens on both sides. The convention is measured per page from
  // the pens: the gap between a sentence-ending mark and the capital after it,
  // in the row's spaces, median over the page's sentence boundaries. A mark
  // after an abbreviation ("Dr.", an initial) ends no sentence.
  const SENTENCE_END_RE = /[.?!]/;
  const ABBREVIATIONS = new Set([
    'dr', 'mr', 'mrs', 'ms', 'jr', 'sr', 'st', 'no', 'vs', 'etc', 'inc', 'ltd', 'co', 'corp',
    'prof', 'gen', 'capt', 'sgt', 'lt', 'col', 'rev', 'hon', 'mt', 'ft', 'ave', 'blvd', 'dept',
    'est', 'approx', 'us', 'uk', 'eg', 'ie', 'am', 'pm',
    'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  ]);
  const MIN_SENTENCE_SAMPLES = 2;

  function addAbbreviations(words) {
    for (const raw of words || []) {
      const w = String(raw).trim().toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
      if (w) ABBREVIATIONS.add(w);
    }
    return ABBREVIATIONS.size;
  }

  // ── Dictionary ─────────────────────────────────────────────
  // words.txt: one lowercase word per line, most frequent first (see
  // tools/dev/words_build.py). `list` keeps that order for ranking completions; `set` is
  // the membership test.
  const dict = { list: [], set: new Set(), ready: null };

  function fillDictionary(words, append = false) {
    if (!append) {
      dict.list = [];
      dict.set = new Set();
    }
    for (const raw of words) {
      const w = String(raw).trim().toLowerCase();
      if (!w || w.startsWith('#') || dict.set.has(w)) continue;
      dict.set.add(w);
      dict.list.push(w);
    }
    return dict.list.length;
  }

  // Replace the dictionary in place (tests / tooling).
  function setDictionary(words) {
    const n = fillDictionary(words, false);
    dict.ready = Promise.resolve(n);
    return n;
  }

  // Append entries to the loaded dictionary (language-pack plugins / tooling).
  function addWords(words) {
    return fillDictionary(words, true);
  }

  // Fetch words.txt (and any additional plugin word lists in RECTO_ASSETS) once.
  // Resolves to the word count (0 when unavailable — the refiner then degrades
  // to the punctuation/space rules only).
  function loadDictionary(url = DICT_URL) {
    if (dict.ready) return dict.ready;
    dict.ready = (async () => {
      try {
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        fillDictionary((await resp.text()).split(/\r?\n/), false);
      } catch (e) {
        console.warn('[redaction_refiner] word list unavailable —', e?.message || e);
      }
      if (url === DICT_URL) {
        for (const extraUrl of extraWordlistUrls()) {
          try {
            const extra = await fetch(extraUrl);
            if (extra.ok) fillDictionary((await extra.text()).split(/\r?\n/), true);
          } catch { /* optional language wordlist unavailable */ }
        }
      }
      return dict.list.length;
    })();
    return dict.ready;
  }

  // Is this token an English word? Case-insensitive; possessives ("device's",
  // "devices'") reduce to their base, and hyphen/apostrophe compounds count
  // when every part is a word ("co-conspirators").
  function isWord(token) {
    if (!token) return false;
    const t = token.toLowerCase().replace(/’/g, "'");
    if (dict.set.has(t)) return true;
    const base = t.replace(/'s$/, '').replace(/'$/, '');
    if (base !== t && dict.set.has(base)) return true;
    const parts = base.split(/[-']/).filter(Boolean);
    return parts.length > 1 && parts.every((p) => dict.set.has(p));
  }

  // Dictionary words the fragment could be the visible part of, most frequent
  // first. A fragment RIGHT of the bar is the end of its word (its start is
  // missing) → words ending with it; LEFT of the bar it is the start → words
  // starting with it. Only pure letter runs can be fragments.
  function completions(token, side, limit = MAX_COMPLETIONS) {
    const t = (token || '').toLowerCase();
    if (!t || !/^\p{L}+$/u.test(t)) return [];
    const out = [];
    for (const w of dict.list) {
      if (w.length <= t.length) continue;
      if (side === 'right' ? w.endsWith(t) : w.startsWith(t)) {
        out.push(w);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  // The letters a completion adds to the fragment, in the fragment's own case.
  function hiddenPart(word, token, side) {
    const part = side === 'right'
      ? word.slice(0, word.length - token.length)
      : word.slice(token.length);
    return caseOf(token) === 'upper' ? part.toUpperCase() : part;
  }

  // ── Tokens ─────────────────────────────────────────────────
  const isPunct = (ch) => !!ch && PUNCT_RE.test(ch);

  // The run of non-space characters at the end of the neighbour that faces the
  // bar. With per-character positions this is the whole word; without them the
  // neighbour is a whole span, and only its facing run can say anything.
  function facingRun(text, side) {
    const m = (text || '').match(side === 'left' ? /\S+$/ : /^\S+/);
    return m ? m[0] : '';
  }

  // Does the punctuation mark facing the bar bind TOWARD it (flush against the
  // hidden word) or away from it (an inter-word space in between)? `run` is the
  // facing run, `side` says where it sits ('left' = run, then bar).
  function punctBindsToward(run, side) {
    const ch = side === 'left' ? run[run.length - 1] : run[0];
    if (!ch) return false;
    if (PUNCT_CLOSE.test(ch)) return side === 'right';   // binds left
    if (PUNCT_OPEN.test(ch)) return side === 'left';     // binds right
    if (side === 'right' && WORD_ENDING.test(run)) return true;
    // Everything else is settled by what the mark is glued to on its FAR side.
    // A run can stack several marks ('("'), so look past them for a word.
    const rest = side === 'left' ? run.slice(0, -1) : run.slice(1);
    const glued = /[\p{L}\p{N}]/u.test(rest);
    if (PUNCT_MEDIAL.test(ch)) return glued;             // "co-" is a compound
    return !glued;                                       // a quote: glued = closed
  }

  // Does the mark ending `run` end a sentence? Not after an abbreviation or a
  // single-letter initial ("Dr.", "J."); a number does ("in 2002.").
  function isSentenceEnd(run) {
    const mark = run[run.length - 1];
    if (!SENTENCE_END_RE.test(mark || '')) return false;
    const before = run.slice(0, -1).replace(/[^\p{L}\p{N}]/gu, '');
    if (/^\p{L}$/u.test(before)) return false;
    return !ABBREVIATIONS.has(before.toLowerCase());
  }

  // How many spaces this page puts after a sentence, measured from the spans
  // of `type` on it (1 when too few sentence boundaries can be read). A walk
  // over the page's characters — cheap enough to redo per bar.
  function sentenceSpaces(page, type) {
    if (typeof utbState === 'undefined') return 1;
    const spans = utbState.boxes.filter((b) => b.page === page && b.type === type && usableSpan(b)
      && Array.isArray(b.baseCharPositions) && b.baseCharPositions.length);
    const ratios = [];
    for (const span of spans) {
      const cps = span.baseCharPositions;
      const spaceWs = cps.filter((cp) => cp.c === ' ' && cp.w > 0).map((cp) => cp.w);
      if (!spaceWs.length) continue;
      const space = median(spaceWs);
      for (let i = 0; i < cps.length; i++) {
        if (!SENTENCE_END_RE.test(cps[i].c || '')) continue;
        let k = i;
        while (k > 0 && cps[k - 1].c && cps[k - 1].c.trim()) k--;
        const run = cps.slice(k, i + 1).map((cp) => cp.c).join('');
        if (!isSentenceEnd(run)) continue;
        let j = i + 1;
        while (j < cps.length && !(cps[j].c || '').trim()) j++;
        if (j === i + 1 || j >= cps.length || !/\p{Lu}/u.test(cps[j].c)) continue;
        const gap = cps[j].x - (cps[i].x + cps[i].w);
        if (gap > 0) ratios.push(gap / space);
      }
    }
    return ratios.length >= MIN_SENTENCE_SAMPLES ? Math.min(2, Math.max(1, Math.round(median(ratios)))) : 1;
  }

  function facingToken(text, side) {
    const m = (text || '').trim().match(side === 'left' ? TOKEN_LEFT_RE : TOKEN_RIGHT_RE);
    return m ? m[0] : '';
  }

  function caseOf(token) {
    if (!token) return 'none';
    const lower = token.toLowerCase();
    const upper = token.toUpperCase();
    if (token === lower && token !== upper) return 'lower';
    if (token === upper && token !== lower) return 'upper';
    if (token[0] === token[0].toUpperCase() && token.slice(1) === token.slice(1).toLowerCase()) return 'title';
    return 'mixed';
  }

  // Names from the candidate pool (redaction_matching's state.namesData and
  // custom names) are whole words even though no dictionary lists them.
  let _namePool = null;
  let _namePoolKey = '';
  function inNamePool(token) {
    if (typeof state === 'undefined' || !state) return false;
    const data = Array.isArray(state.namesData) ? state.namesData : [];
    const customs = Array.isArray(state.customCandidates) ? state.customCandidates : [];
    // namesVersion moves on every change of a list (a name swapped for another
    // leaves the counts as they were); the counts serve without it
    const key = `${state.namesVersion ?? ''}|${data.length}|${customs.length}`;
    if (!_namePool || key !== _namePoolKey) {
      _namePool = new Set();
      const add = (s) => {
        for (const part of String(s || '').split(/[\s-]+/)) if (part) _namePool.add(part.toLowerCase());
      };
      for (const p of data) {
        (p.first || []).forEach(add);
        (p.last || []).forEach(add);
        add(p.nickname);
      }
      customs.forEach(add);
      _namePoolKey = key;
    }
    return _namePool.has(token.toLowerCase().replace(/[’']s$/, ''));
  }

  // Name particles, written in lower case inside names (Jean de …, van der …):
  // whole words, though no English list has them.
  const PARTICLES = new Set(['al', 'bin', 'da', 'das', 'de', 'del', 'della', 'den', 'der', 'di', 'do',
    'dos', 'du', 'el', 'ibn', 'la', 'le', 'ten', 'ter', 'van', 'von']);
  const ACRONYM_MAX = 4;

  // Is a row set in capitals? Nearly all of its cased letters are upper case.
  function capsRow(spans) {
    let upper = 0, lower = 0;
    for (const s of spans || []) for (const ch of s.text || '') {
      if (ch !== ch.toLowerCase()) upper++;
      else if (ch !== ch.toUpperCase()) lower++;
    }
    return upper + lower >= 6 && upper >= 0.85 * (upper + lower);
  }

  // What the token facing the bar says about the gap between them.
  //   { kind: 'word' }                  a whole word — a real space separates it
  //   { kind: 'fragment', words: [...] } the visible part of a word whose other
  //                                      letters are missing next to the bar
  // (Punctuation is decided by the caller on the facing character.)
  // A capital starts a word — an abbreviation (Dr, Ms), an acronym (NY, IRS,
  // CIA), a name — so a token that begins with one is no visible part of a
  // word the bar cut; only on a row set in capitals (`caps`) are fragments
  // capitals too, and then a short capital token may be one ("…ND" of AND).
  // Read otherwise, "Dr ███ said" became "drive", the bar 20 px too narrow.
  function classifyToken(token, side, { caps = false } = {}) {
    if (!token) return { kind: 'word', reason: 'no-token' };
    if (isWord(token)) return { kind: 'word', reason: 'dictionary' };
    if (inNamePool(token)) return { kind: 'word', reason: 'name' };
    const cs = caseOf(token);
    if (cs === 'lower' && PARTICLES.has(token)) return { kind: 'word', reason: 'particle' };
    if (cs === 'title') return { kind: 'word', reason: token.length >= 3 ? 'proper-noun' : 'abbreviation' };
    if (cs === 'upper' && token.length <= ACRONYM_MAX && !caps) return { kind: 'word', reason: 'acronym' };
    if (cs === 'mixed') return { kind: 'word', reason: 'mixed-case' };
    const words = completions(token, side);
    if (!words.length) return { kind: 'word', reason: 'no-completion' };
    return { kind: 'fragment', words };
  }

  // ── Row geometry ───────────────────────────────────────────
  function pxPerPt() {
    return (window.GEO && typeof GEO.docPxPerPt === 'function') ? GEO.docPxPerPt() : 96 / 72;
  }

  function usableSpan(b) {
    if (b.type !== 'embedded' && b.type !== 'ocr') return false;
    if (b.ocr && b.ocr.unread) return false;
    const t = (b.text || '').trim();
    return !!t && t !== '□';
  }

  // Spans sharing the box's row, by vertical overlap.
  function spansOnRow(box, type) {
    return utbState.boxes.filter((b) => {
      if (b.page !== box.page || !usableSpan(b)) return false;
      if (type && b.type !== type) return false;
      const overlap = Math.min(box.y + box.h, b.y + b.h) - Math.max(box.y, b.y);
      return overlap >= box.h * 0.5;
    });
  }

  // Other redaction bars sharing this bar's row. Two bars separated by a space
  // are usually the two halves of one name, and either way the text BEYOND a
  // sibling says nothing about this bar's extent: measuring against it would
  // stretch this bar across the sibling, and — since the sibling does the same
  // in reverse — collapse the pair onto one span, scoring the same stretch of
  // page twice. So a sibling bounds the neighbour search on its side, and an
  // edge with no word between it and the sibling keeps its detected position:
  // there, the painted ink is the only evidence there is.
  function siblingBars(box) {
    return utbState.boxes.filter((b) => {
      if (b.id === box.id || b.type !== 'redaction' || b.page !== box.page) return false;
      const overlap = Math.min(box.y + box.h, b.y + b.h) - Math.max(box.y, b.y);
      return overlap >= box.h * 0.5;
    });
  }

  // The text-line spans the box is measured against, and where they came from.
  //
  // OCR words are preferred whenever OCR has read this row: OCR reads the glyphs
  // actually VISIBLE on the page after redaction, whereas the embedded text
  // layer can still carry glyphs the redaction removed from view — or drop the
  // glyph touching the bar (the "a" of "and" surviving only as "nd"). With no
  // OCR on the row (the auto read of a long document can take minutes) the
  // embedded spans on the box's line are used, and the fragment rule recovers
  // the dropped letters; when OCR lands, 'redactions:connected' fires again and
  // the bar is re-derived from the OCR words.
  // A line can be certified in one stretch and not in the next (the reader's
  // `trusted`, given between bars). The row counts as read for a bar when the
  // stretches that touch it are: is the nearest one, on either side and before
  // another bar, a stretch of the same line the reader is in doubt about? A
  // list's bullet it could not name is no stretch (`bullet`).
  function doubtBeside(box, certified) {
    const lines = new Set(certified.map((b) => b.lineId).filter((id) => id != null));
    const parts = utbState.boxes.filter((b) => b.type === 'ocr' && b.page === box.page && lines.has(b.lineId) && b.ocr && !b.ocr.bullet);
    if (parts.every((b) => b.ocr.trusted ?? b.ocr.clean)) return false;
    const centre = box.x + box.w / 2, mid = (b) => b.x + b.w / 2, bars = siblingBars(box);
    return ['left', 'right'].some((side) => {
      const near = parts.filter((b) => (side === 'left') === (mid(b) <= centre)).sort((a, b) => Math.abs(mid(a) - centre) - Math.abs(mid(b) - centre))[0];
      if (!near || (near.ocr.trusted ?? near.ocr.clean)) return false;
      return !bars.some((r) => (mid(r) - mid(near)) * (mid(r) - centre) < 0);
    });
  }

  // The row's spans, from its best source: the reader's line when it
  // certified the row with letters (measured pens in a face it proved),
  // else the text layer's spans (the bar's own line, else the row's), else a
  // tolerant read — its pens sit on the ink, its letters and face may not
  // be the page's, so it is 'ocr-tolerant': no lattice-exact edge, no
  // reader's-set widths, no page-pixel verdict. Never an unread band.
  function lineSpansFor(box) {
    const ocrRow = spansOnRow(box, 'ocr');
    // (`trusted` is the reader's flag — certified with letters; a box built
    // elsewhere carries only `clean`, which then stands for it)
    const certified = ocrRow.filter((b) => b.ocr && (b.ocr.trusted ?? b.ocr.clean));
    if (certified.length && !doubtBeside(box, certified)) return { spans: certified, source: 'ocr' };

    if (box.lineId != null) {
      const line = utbState.boxes.filter(
        (b) => b.page === box.page && b.lineId === box.lineId && b.type === 'embedded' && usableSpan(b)
      );
      if (line.length) return { spans: line, source: 'embedded' };
    }
    const embRow = spansOnRow(box, 'embedded');
    if (embRow.length) return { spans: embRow, source: 'embedded' };
    return { spans: ocrRow, source: ocrRow.length ? 'ocr-tolerant' : 'embedded' };
  }

  // The row's words as [{ text, x0, x1, span }] in absolute image px. A span
  // with per-character positions contributes one entry per whitespace-separated
  // run of glyphs; without them the whole span is one entry.
  function rowWords(spans) {
    const words = [];
    for (const s of spans) {
      const cps = s.baseCharPositions;
      if (Array.isArray(cps) && cps.length) {
        let cur = null;
        for (const cp of cps) {
          const c = cp.c || '';
          if (!c.trim()) { if (cur) { words.push(cur); cur = null; } continue; }
          const x0 = s.x + (cp.x || 0);
          const x1 = x0 + (cp.w || 0);
          if (!cur) cur = { text: c, x0, x1, span: s, doubt: { first: !!cp.unproven && !cp.stands, last: !!cp.unproven } };
          else { cur.text += c; cur.x1 = Math.max(cur.x1, x1); cur.doubt.last = !!cp.unproven; }
        }
        if (cur) words.push(cur);
      } else {
        const t = (s.text || '').trim();
        if (t) words.push({ text: t, x0: s.x, x1: s.x + s.w, span: s });
      }
    }
    return words.sort((a, b) => a.x0 - b.x0);
  }

  // Is the letter facing the bar one the reader is not sure of? Where a bar
  // covers nearly all of a letter, fewer than three of its pixels are open, and
  // one or two fit letters the reader was never given: it keeps the reading and
  // marks it (`unproven`). It does not say where it ends. A mark, or a word that
  // ends in such a letter, is still the neighbour — measured to the next word
  // out the gap would be another — but gives no pen. A letter by itself, mostly
  // under the bar, is the hidden text's whichever letter it is, and the word
  // before it is the neighbour as ever.
  // Of the word on the right only the start counts, and that can be known where
  // the letter is not: nothing the bar leaves open there begins elsewhere (`stands`).
  const unprovenFacing = (word, side) => !!(side === 'left' ? word.doubt?.last : word.doubt?.first);

  // A sliver of the hidden name the bar failed to cover: a lone capital letter
  // (not a word — "A"/"I" stay articles/pronouns) touching or straddling the
  // bar's edge. The redaction owns it, so it is skipped as a neighbour and the
  // bar grows over it. A letter buried deeper inside the bar than its own
  // width is under-bar text, not a sliver.
  function isRemnant(word, box, side) {
    const t = word.text;
    if (t.length !== 1 || !/\p{Lu}/u.test(t) || isWord(t)) return false;
    const est = 0.25 * (word.span.sizePt || 12) * pxPerPt();       // ≈ a space, before shaping
    const tol = Math.max(TOUCH_TOL_MIN_PX, est * TOUCH_TOL_FRAC);
    const gap = side === 'left' ? box.x - word.x1 : word.x0 - (box.x + box.w);
    return gap <= tol && gap >= -((word.x1 - word.x0) + tol);
  }

  // Where a letter of the hidden text shows past the black and the reader could
  // not tell which one (span.ocr.tips, [x0, x1] each): how far out it reaches on
  // each side, null where none does. It is in no word, so without this the word
  // before it was measured to the bar as if nothing stood between ("only O[ne]
  // again" lost its O, and the bar was 3.7 px too narrow, exact).
  // It is the text of the bar whose black it stands nearest to: between two bars
  // ("[A], [B]") the start of B was taken for the end of A, 10 px too wide.
  function tipsAt(box, spans) {
    const out = { left: null, right: null }, ink = box.ink;
    const away = (a, b, i) => Math.max(0, a - i.x1, i.x0 - b), others = siblingBars(box).map((s) => s.ink).filter(Boolean);
    if (ink) for (const [a, b] of spans.flatMap((s) => s.ocr?.tips || [])) {
      if (others.some((i) => away(a, b, i) < away(a, b, ink))) continue;
      if (a < ink.x0 && b > ink.x0 - TIP_NEAR_PX) out.left = Math.min(out.left ?? Infinity, a);
      if (b > ink.x1 && a < ink.x1 + TIP_NEAR_PX) out.right = Math.max(out.right ?? -Infinity, b);
    }
    return out;
  }

  // Are the words on the two sides set in two faces, or two sizes? Then which one
  // the hidden text is in is not known. A label ("From:" in bold) is no such case:
  // what follows it is the value, in the value's face.
  function twoFaces({ left, right, source }) {
    if (source !== 'ocr' || !left || !right || /:$/.test(left.text)) return false;
    const a = left.span, b = right.span;
    return a.fontFamily !== b.fontFamily || !!a.bold !== !!b.bold || !!a.italic !== !!b.italic || Math.abs((a.sizePt || 0) - (b.sizePt || 0)) > 0.1;
  }

  // Nearest word on each side of the box, split at the box's horizontal centre.
  // A word lying mostly under the bar is the redacted text itself (a text layer
  // can still carry it) and is never a neighbour; nor is a remnant sliver.
  function neighboursFor(box) {
    const { spans, source } = lineSpansFor(box);
    const words = rowWords(spans);
    const centre = box.x + box.w / 2;
    const remnants = [];
    // How far the remnants reach past the bar: the hidden text shows there,
    // so the ink no longer bounds it on that side (inkBounds).
    const reach = { left: null, right: null };

    // How far out each side may look before it runs into another bar.
    const tol = TOUCH_TOL_MIN_PX;
    let leftLimit = -Infinity;
    let rightLimit = Infinity;
    for (const b of siblingBars(box)) {
      const bx1 = b.x + b.w;
      if (bx1 <= box.x + tol) leftLimit = Math.max(leftLimit, bx1);
      if (b.x >= box.x + box.w - tol) rightLimit = Math.min(rightLimit, b.x);
    }
    const blocked = { left: leftLimit > -Infinity, right: rightLimit < Infinity };

    let left = null;
    let right = null;
    for (const w of words) {
      const wCentre = (w.x0 + w.x1) / 2;
      const side = wCentre <= centre ? 'left' : 'right';
      // Behind a sibling bar — that text belongs to the sibling, not to us.
      // Judged by the word's centre, a mark by its far end: a comma the
      // sibling's bar runs into ("[A], [B]") still stands between the bars, and
      // is B's neighbour as much as A's, also where more than half is covered.
      const at = !PUNCT_ONLY_RE.test(w.text) ? wCentre : side === 'left' ? w.x1 - 0.5 : w.x0 + 0.5;
      if (side === 'left' ? at <= leftLimit : at >= rightLimit) continue;
      if (isRemnant(w, box, side)) {
        if (side === 'left') reach.left = Math.min(reach.left ?? Infinity, w.x0);
        else reach.right = Math.max(reach.right ?? -Infinity, w.x1);
        remnants.push({ text: w.text, side, ...(unprovenFacing(w, side) ? { unproven: true } : {}) });
        continue;
      }
      const width = w.x1 - w.x0;
      const under = Math.min(w.x1, box.x + box.w) - Math.max(w.x0, box.x);
      // Text lying mostly under the bar is the redacted text itself. A
      // punctuation mark is the exception: the redactor's box often runs over
      // the comma after a name ("[Lesley Groff,] Jean"), and a mark the reader
      // still saw part of belongs to the visible text — it is the neighbour,
      // partly covered — until it is covered whole.
      // (one that is not proven stays the neighbour however little of it shows:
      // passed over, its width would be the name's)
      const punctOnly = PUNCT_ONLY_RE.test(w.text);
      if (width > 0 && (punctOnly ? under >= width - 0.5 && !unprovenFacing(w, side) : under > width * 0.5)) continue;
      w.under = Math.max(0, under);
      if (side === 'left') {
        if (!left || w.x1 > left.x1) left = w;
      } else if (!right || w.x0 < right.x0) {
        right = w;
      }
    }
    const tips = tipsAt(box, spans);
    if (tips.left != null) reach.left = Math.min(reach.left ?? Infinity, tips.left);
    if (tips.right != null) reach.right = Math.max(reach.right ?? -Infinity, tips.right);
    // where a reader knows the two words' true ends (its ocrWordPens: solved
    // from all their glyphs), they are the anchors, not the snapped pens
    if (source === 'ocr' && typeof window.ocrWordPens === 'function')
      for (const [w, side] of [[left, 'left'], [right, 'right']]) if (w && !unprovenFacing(w, side)) w.pens = window.ocrWordPens(w.span, w.x0, w.x1);
    return { left, right, remnants, reach, tips, blocked, source, spans };
  }

  function median(nums) {
    const s = [...nums].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  // Natural space advance (image px) for a span's own font + size. Uses the
  // shared HarfBuzz path when present; otherwise a 0.25em estimate.
  async function naturalSpaceWidth(span) {
    if (typeof getNaturalSpaceWidth === 'function') {
      try {
        const w = await getNaturalSpaceWidth({
          fontFamily: span.fontFamily,
          bold: !!span.bold,
          italic: !!span.italic,
          sizePt: span.sizePt,
          kerning: false,
        });
        if (w != null && w > 0) return w;
      } catch { /* fall through to the estimate */ }
    }
    return span.sizePt * pxPerPt() * 0.25;
  }

  // The row's word gaps, one space's width each: from where the word before
  // the gap STARTS plus its glyphs' advances to where the word after it
  // starts, over the number of spaces between. Measured from the word's last
  // glyph, every gap carried two independent ¼-px snaps — a monospace line
  // read 7.33 and 7.58 px for its 7.42 px cells, and the snaps of a short row
  // need not cancel. Measured from start to start they telescope: the gaps of
  // a span add up to its last word's start less its first's, less the
  // advances, so a span's snapping is ¼ px over all its gaps. `chains` counts
  // the spans that gave gaps. A gap with a bar over its middle is no word gap
  // but the place of hidden letters: "m" and nine spaces, read under a bar that
  // left the feet of "may be" open, made the row's 4.00 px spaces 4.11 px, and
  // the right text no longer fitted. The bar may cover the upper or the lower
  // part of the row only; a quarter of it is more than the bar of the next row
  // reaches into this one.
  function barOver(s, from, to) {
    if (s.page == null || typeof utbState === 'undefined') return false;
    const x = s.x + (from + to) / 2;
    return utbState.boxes.some((b) => {
      if (b.type !== 'redaction' || b.page !== s.page || Math.min(b.y + b.h, s.y + s.h) - Math.max(b.y, s.y) < s.h / 4) return false;
      const ink = b.ink || { x0: b.x, x1: b.x + b.w };
      return x > ink.x0 && x < ink.x1;
    });
  }
  function rowGaps(spans) {
    const gaps = [], marks = [];      // marks: what stands before each gap
    let chains = 0;
    for (const s of spans) {
      const cps = s.baseCharPositions;
      if (!Array.isArray(cps)) continue;
      let start = null, adv = 0, n = 0, gave = false, doubt = false, last = '';   // doubt: a letter of the word is not proven
      for (const cp of cps) {
        if ((cp.c || '') === ' ') { if (start != null) n++; continue; }
        if (start != null && n > 0) {                 // the first glyph after a gap
          const w = (cp.x - (start + adv)) / n;
          if (w > 0 && !doubt && (!cp.unproven || cp.stands) && !barOver(s, start + adv, cp.x)) { gaps.push(w); marks.push(last); gave = true; }
          start = null;
        }
        if (start == null) { start = cp.x; adv = 0; n = 0; doubt = false; }
        adv += cp.w || 0;
        doubt ||= !!cp.unproven;
        last = cp.c;
      }
      if (gave) chains++;
    }
    return { gaps, chains, marks };
  }

  // The inter-word space actually used on this row. Justification only ever
  // STRETCHES spaces above the natural advance, so: drop gaps that read
  // clearly below natural (a space partly under the bar), and trust the row's
  // own measure only when it sits clearly above natural. That measure is the
  // MEAN of the gaps near the typical one (rowGaps), where the snaps cancel —
  // the median kept one gap's (0.16 px wide on a Courier line, which a
  // two-word bar's fit pays three times: 0.51 px). And a stretch of a quarter
  // pixel — Word justifying a nearly full Times line — is real: the old
  // threshold (12 %, at least 0.5 px) called such a line natural and put a
  // three-word name 1.4 px off its bar. A gap counts once, whatever its
  // number of spaces, so a tab read as nine spaces cannot outvote the row.
  // One gap alone after a mark that is twice the natural space, or three times,
  // is that many spaces, as after a label: `Name:  [Richard Wolf]` at the end of
  // its line was measured with a space of 6 px. After a word it is a stretched
  // space: a line of a narrow column can be stretched to twice its spaces.
  function rowSpace(spans, natural) {
    const own = { width: natural, err: 0 }, { gaps, chains, marks } = rowGaps(spans);
    if (!gaps.length) return own;
    const tol = Math.max(JUSTIFY_TOL_MIN_PX, natural * JUSTIFY_TOL_FRAC);
    // (Gaps of more than STRETCH_MAX spaces are tabs or columns, unless the row has no other and two of them agree:
    // a line of a very narrow column stretches every space alike.)
    const whole = gaps.filter((w) => w >= natural - tol), usual = whole.filter((w) => w <= STRETCH_MAX * natural);
    const real = usual.length ? usual : whole.filter((w, k) => whole.some((v, n) => n !== k && Math.abs(v - w) <= SNAP_SPREAD_PX));
    if (!real.length) return own;
    const typical = median(real);
    const near = real.filter((w) => Math.abs(w - typical) <= SNAP_SPREAD_PX);
    if (!near.length) return { width: natural, err: SNAP_PX };      // 4 and 8 px: neither is the typical one
    const mean = near.reduce((t, w) => t + w, 0) / near.length;
    const slack = Math.max(STRETCH_MIN_PX, SNAP_PX * Math.max(1, chains) / near.length), times = Math.round(mean / natural);
    if (near.length === 1 && times >= 2 && /[:.?!;,]/.test(marks[gaps.indexOf(near[0])]) && Math.abs(mean - times * natural) <= slack) return own;
    // err: how far off it can be. The snaps of the first and the last word of a chain are what its gaps can be off
    // by together. And where the gaps do not say clearly that the row is stretched, it can be by what they say.
    return mean > natural + slack ? { width: mean, err: SNAP_PX * Math.max(1, chains) / near.length } : { width: natural, err: Math.abs(mean - natural) };
  }
  const rowSpaceWidth = (spans, natural) => rowSpace(spans, natural).width;

  // Width (image px) of `text` set in the span's font + size, via HarfBuzz
  // (text_tool's Shaping.widths). null when it cannot be measured.
  const _measureCache = new Map();
  async function measureTextWidth(span, text) {
    if (!text) return 0;
    const scale = (window.GEO && typeof GEO.docScale === 'function') ? GEO.docScale() : 100 * (96 / 72);
    const key = `${span.fontFamily}|${span.bold ? 'b' : ''}${span.italic ? 'i' : ''}|${span.sizePt}|${scale}|${text}`;
    if (_measureCache.has(key)) return _measureCache.get(key);
    let w = null;
    try {
      // text_tool's shaper (HarfBuzz in the browser); unmeasurable without it
      const data = typeof Shaping !== 'undefined' ? await Shaping.widths({
        strings: [text],
        family: span.fontFamily,
        bold: !!span.bold,
        italic: !!span.italic,
        size: span.sizePt,
        scale,
        kerning: false,
        ligatures: false,   // plain advances, as the matcher measures
      }) : null;
      w = data?.results?.[0]?.width ?? null;
    } catch { /* unmeasurable */ }
    if (w != null) _measureCache.set(key, w);
    return w;
  }

  // ── Edge derivation ────────────────────────────────────────
  // Where the hidden name's edge is, judged from the neighbour word on `side`
  // ('left' = the word left of the bar). Returns
  //   { edge, wordEdge, kind, token, ... }
  // where `wordEdge` is the plain whole-word reading, kept as the fallback when
  // a fragment reading would collapse the bar.
  async function resolveEdge(box, word, side, spans) {
    const got = await edgeBeside(box, word, side, spans), { err } = rowSpace(spans, await naturalSpaceWidth(word.span));
    return { ...got, spaceErr: err, ...(word.pens ? { penSlack: word.pens.slack } : {}) };      // how well it is known: the pixel test asks
  }
  async function edgeBeside(box, word, side, spans) {
    const text = word.text;
    const run = facingRun(text, side);
    const facing = side === 'left' ? run[run.length - 1] : run[0];
    const at = word.pens || word;
    const inkEdge = side === 'left' ? at.x1 : at.x0;
    const token = facingToken(text, side);
    const natural = await naturalSpaceWidth(word.span);
    const space = rowSpaceWidth(spans, natural);
    // Read from a sliver (the bar covers part of it): evidence, not exact.
    const partial = (word.under || 0) > PARTIAL_UNDER_PX;

    if (isPunct(facing)) {
      if (punctBindsToward(run, side)) {
        return { edge: inkEdge, wordEdge: inkEdge, kind: 'punct', reason: 'abuts',
                 token: facing, inkEdge, space: 0, rowSpace: space, partial };
      }
      // The mark belongs to the text behind it, so a real space separates it
      // from the hidden word — sized like any other inter-word space on the
      // row; two of them when the mark ends a sentence and the page spaces
      // sentences that way ("plane. [Bledsoe] said").
      const spaces = side === 'left' && isSentenceEnd(run) ? sentenceSpaces(box.page, word.span.type) : 1;
      const edge = side === 'left' ? inkEdge + space * spaces : inkEdge - space;
      return { edge, wordEdge: edge, kind: 'punct', reason: 'spaced',
               token: facing, inkEdge, space, spaces, partial };
    }

    const wordEdge = side === 'left' ? inkEdge + space : inkEdge - space;
    const cls = classifyToken(token, side, { caps: capsRow(spans) });
    const base = { wordEdge, token, inkEdge, space, reason: cls.reason, partial };

    if (cls.kind !== 'fragment') return { ...base, edge: wordEdge, kind: 'word' };

    // The missing letters sit between the fragment and the name, so they are
    // either under the bar (gap ≈ 0 — the detector swallowed them) or in the
    // gap itself (visible but unread — gap ≈ their width). Take the most
    // frequent completion whose letters fit that geometry.
    const gap = side === 'left' ? box.x - inkEdge : inkEdge - (box.x + box.w);
    const tol = Math.max(TOUCH_TOL_MIN_PX, space * TOUCH_TOL_FRAC);
    for (const w of cls.words) {
      const hidden = hiddenPart(w, token, side);
      const hw = await measureTextWidth(word.span, hidden);
      if (hw == null) break;                      // no shaper — fall back to the word rule
      const underBar = gap <= tol && box.w >= hw + space + MIN_REFINED_WIDTH_PX;
      const unread = Math.abs(gap - hw) <= tol;
      if (!underBar && !unread) continue;
      const edge = side === 'left' ? inkEdge + hw + space : inkEdge - hw - space;
      return {
        ...base, edge, kind: 'fragment', word: w, hidden, hiddenWidth: hw, gap,
        placement: underBar ? 'under-bar' : 'unread',
      };
    }
    return { ...base, edge: wordEdge, kind: 'word', reason: 'no-fitting-completion' };
  }

  // The side of a neighbour whose facing letter is not proven: no pen, the edge
  // is where the black ends (kind 'ink', as for a neighbour too far off), out to
  // the letter where that may be the hidden text showing past the black.
  async function blackEdge(box, word, side, nb) {
    const ink = box.ink || { x0: box.x, x1: box.x + box.w };
    const edge = side === 'left' ? Math.min(ink.x0, nb.reach.left ?? Infinity) : Math.max(ink.x1, nb.reach.right ?? -Infinity);
    return { edge, wordEdge: edge, inkEdge: side === 'left' ? word.x1 : word.x0, kind: 'ink', reason: 'unproven',
      token: facingToken(word.text, side) || word.text, space: rowSpaceWidth(nb.spans, await naturalSpaceWidth(word.span)), partial: false };
  }
  // One side of the bar, from its neighbour.
  const sideEdge = async (box, word, side, nb) => (!word ? null
    : unprovenFacing(word, side) ? blackEdge(box, word, side, nb)
      : heldByTip(box, word, side, nb, spacesByInk(box, await resolveEdge(box, word, side, nb.spans), side, nb.reach)));
  // Letters of the hidden text that show further out than this edge: it is not
  // the edge, and where the text starts or ends nobody can say.
  const heldByTip = (box, word, side, nb, e) => {
    const tip = nb.tips?.[side];
    if (tip == null || !((side === 'left' ? e.edge - tip : tip - e.edge) > 0.6 * (e.space || e.rowSpace || TOUCH_TOL_MIN_PX))) return e;
    return blackEdge(box, word, side, nb).then((b) => ({ ...b, reason: 'tip' }));
  };

  function signatureOf(nb) {
    const w = (x, side) => { const at = x && (x.pens || x); return x ? `${x.text}@${at.x0.toFixed(3)}-${at.x1.toFixed(3)}${unprovenFacing(x, side) ? '?' : ''}` : '-'; };
    const r = nb.remnants.map((x) => `${x.side[0]}:${x.text}`).join(',');
    const b = `${nb.blocked.left ? 'L' : ''}${nb.blocked.right ? 'R' : ''}`;
    return `${nb.source}|${w(nb.left, 'left')}|${w(nb.right, 'right')}|${r}|${b}|${dict.list.length}`;
  }

  // Refine one redaction box in place. Returns true when its geometry changed.
  // The text column of a page: where its lines' glyphs start and end. An
  // edge is where lines AGREE — the outermost value that at least three lines
  // reach within 4 px — so a stamp in the margin (the Bates number at the
  // foot of EFTA00173953, 80 px past the column) does not become the edge.
  // On a ragged column nothing agrees: then the outermost line stands, unless
  // among several it stands alone more than a word past the next. A page
  // with no text has the letter-size default of one-inch margins.
  function columnEdges(page) {
    const starts = [], ends = [];
    for (const b of utbState.boxes) {
      if (b.page !== page || !usableSpan(b)) continue;
      const cps = (b.baseCharPositions || []).filter((cp) => cp.c && cp.c.trim() && cp.w > 0);
      starts.push(cps.length ? b.x + Math.min(...cps.map((cp) => cp.x)) : b.x);
      ends.push(cps.length ? b.x + Math.max(...cps.map((cp) => cp.x + cp.w)) : b.x + b.w);
    }
    const pw = (typeof state !== 'undefined' && state.pageWidth) || 816;
    if (!starts.length) return { x0: pw / 8.5, x1: pw - pw / 8.5 };
    const agreed = (values, outward) => {
      const v = [...values].sort((a, b) => outward * (b - a));   // outermost first
      for (let i = 0; i < v.length; i++)                          // three lines agree within 4 px
        if (v.filter((x) => Math.abs(x - v[i]) <= 4).length >= 3) return v[i];
      return v.length >= 4 && Math.abs(v[0] - v[1]) > 40 ? v[1] : v[0];
    };
    return { x0: agreed(starts, -1), x1: Math.min(agreed(ends, 1), pw - 24) };
  }

  // Check the estimated gap against the black rectangle. If the text
  // would extend beyond UNCOVERED_PX, try one extra space. Keep it only
  // if the new edge falls inside the bar. Leave larger gaps to inkBounds.
  // Remove a second sentence space if the bar covers it completely.
  //
  // An extra space between words is uncertain. In Times, a comma can
  // occupy the same width. Skip sides with a visible remnant (reach).
  function spacesByInk(box, e, side, reach = null) {
    if (!box.ink || !e || (e.kind !== 'word' && e.kind !== 'punct') || reach?.[side] != null) return e;
    const space = e.space || e.rowSpace;
    if (!(space > 0)) return e;
    const covered = side === 'left' ? e.edge - box.ink.x0 : box.ink.x1 - e.edge;   // black past the edge
    const n = e.spaces ?? (e.space > 0 ? 1 : 0);
    const by = covered < -UNCOVERED_PX && covered + space >= 0 ? 1 : n >= 2 && covered >= space ? -1 : 0;
    if (!by) return e;
    const edge = e.edge + (side === 'left' ? by : -by) * space;
    return { ...e, edge, wordEdge: edge, space, spaces: n + by, reason: by > 0 ? 'one-more-space' : 'one-space-less',
      unsure: by > 0 && n > 0 };
  }

  // Keep a detected bar within its ink bounds, extended to include
  // visible remnants. A hand-drawn bar has no box.ink.
  //
  // A gap wider than the rim can be a tab. On EFTA00173953, using the
  // label before the tab moved a 95 px bar 62 px left. Use the detected
  // edge in that case. A visible remnant on EFTA00018586 added 2.5 px
  // to the correct width, so include reach before testing the gap.
  //
  // If a side has no neighbour near the column edge, check whether the
  // bar reaches the margin. Text can end anywhere before that margin.
  function inkBounds(box, left, right, reach = null) {
    const ink = box.ink && {
      x0: Math.min(box.ink.x0, reach?.left ?? Infinity),
      x1: Math.max(box.ink.x1, reach?.right ?? -Infinity),
    };
    const out = { left, right, margin: { left: false, right: false } };
    if (!ink) return out;
    const asInk = (side, edge, gap) => ({ edge, wordEdge: edge, inkEdge: side.inkEdge, kind: 'ink', reason: 'gap',
      token: side.token, space: side.space, gap, partial: false });
    if (left && left.edge < ink.x0 - INK_RIM_PX) out.left = asInk(left, ink.x0, ink.x0 - left.edge);
    if (right && right.edge > ink.x1 + INK_RIM_PX) out.right = asInk(right, ink.x1, right.edge - ink.x1);
    const col = columnEdges(box.page);
    const near = (x, edge) => Math.abs(x - edge) <= Math.max(4, (left && left.space) || (right && right.space) || 0);
    out.margin = { left: !left && near(ink.x0, col.x0), right: !right && near(ink.x1, col.x1) };
    return out;
  }

  // Estimate how far to search for a common line start. Use unchanged
  // bars with exact anchors. Measure beside spaces and at left column
  // edges. Keep the default until enough sides qualify.
  function startReach() {
    const pads = [];
    for (const b of utbState.boxes) {
      const i = b.type === 'redaction' ? b.refineInfo : null;
      if (!i?.exact || !b.ink || i.x !== b.x || i.w !== b.w) continue;
      if (i.left && (i.left.kind === 'column' || i.left.space > 0)) pads.push(b.x - b.ink.x0);
      if (i.right && i.right.space > 0) pads.push(b.ink.x1 - (b.x + b.w));
    }
    if (pads.length < PAD_SEEN_MIN) return START_REACH_PX;
    return Math.min(START_REACH_RANGE_PX[1], Math.max(START_REACH_RANGE_PX[0], Math.max(...pads) + PAD_SEEN_MARGIN_PX));
  }

  // The verdict is recorded on box.refineInfo for inspection.
  async function refineRedaction(box, opts = {}) {
    if (!box || box.type !== 'redaction') return false;
    // a bar that left the model during an await (another document opened, or
    // it was deleted) is neither written nor drawn — the old document's bar
    // was drawn onto the next document's page 1
    // — nor is one whose edges the PDF itself gave meanwhile (source 'pdf'):
    // no word beside it knows them better
    const given = () => box.refineInfo?.source === 'pdf' && box.refineInfo.x === box.x && box.refineInfo.w === box.w;
    const gone = () => given() || (typeof utbState !== 'undefined' && utbState.getBox?.(box.id) !== box);
    if (given()) return false;
    await loadDictionary();
    if (gone()) return false;

    const nb = neighboursFor(box);
    // A bar alone on its line. If it opens the page's column — the start the
    // page's lines share lies where its black begins — its left edge is that
    // start, a pen; the right edge stays the black's. That is an upper bound
    // for the hidden text, not a width: said as such (exact stays false).
    if (!nb.left && !nb.right && !nb.blocked.left && box.ink && typeof window.ocrStartColumn === 'function' &&
        !(box._refine && !opts.force && (box._refine.x !== box.x || box._refine.w !== box.w))) {
      const col = window.ocrStartColumn(box, startReach());
      if (col && box.x + box.w - col.x >= MIN_REFINED_WIDTH_PX) {
        const x1 = box.x + box.w, changed = col.x !== box.x;
        if (changed) { box.x = col.x; box.w = x1 - col.x; box.refined = true; }
        const margin = inkBounds(box, null, null, nb.reach).margin;
        box.refineInfo = {
          source: 'ocr', right: null, remnants: nb.remnants, blocked: nb.blocked, margin: { left: false, right: margin.right },
          left: { kind: 'column', reason: 'aligned', edge: col.x, wordEdge: col.x, inkEdge: col.x, space: 0, slack: col.slack, lines: col.lines, partial: false },
          x: box.x, w: box.w, exact: false, lone: true,
        };
        box._refine = { sig: `lone|${col.x.toFixed(3)}`, source: 'ocr', x: box.x, w: box.w };
        if (changed && typeof renderBox === 'function') renderBox(box);
        window.PDFHooks?.emit('redaction:refined', { boxId: box.id, source: 'ocr', changed, remnants: [] });
        return changed;
      }
    }
    if (!nb.left && !nb.right) {
      // Nothing to measure against. Still record what bounds the bar, so a
      // consumer can tell a lone bar from one whose only company on the row
      // is another bar — the other half of a name.
      box.refineInfo = {
        source: nb.source, left: null, right: null, remnants: nb.remnants, blocked: nb.blocked,
        margin: inkBounds(box, null, null, nb.reach).margin,
        x: box.x, w: box.w, exact: false,
      };
      return false;
    }

    const sig = signatureOf(nb);
    const prev = box._refine;
    if (prev && !opts.force) {
      const userEdited = prev.x !== box.x || prev.w !== box.w;
      if (prev.sig === sig) return false;                          // nothing new to learn
      if (userEdited && prev.source === nb.source) return false;   // keep the user's edit
    }

    const bounds = inkBounds(box, await sideEdge(box, nb.left, 'left', nb), await sideEdge(box, nb.right, 'right', nb), nb.reach);
    let { left } = bounds;
    const { right } = bounds;
    if (gone()) return false;
    // A bar that opens its line has no word before it — or only a mark or a
    // label a tab stop away (kind 'ink'): the text behind a bullet starts
    // where the list's other lines do. But lines set from
    // one margin start at one place, and a reader that has laid the page's
    // lines knows that place far better than it knows any pen: the hidden
    // text starts there (kind 'column'). The black says where to look.
    // (Behind a letter that is not proven it does not: the bar does not open the line.)
    if ((!left || (left.kind === 'ink' && left.reason !== 'unproven' && left.reason !== 'tip')) && right && !nb.blocked.left && nb.source === 'ocr' && box.ink && typeof window.ocrStartColumn === 'function') {
      const col = window.ocrStartColumn(box, startReach());
      if (col) {
        left = { kind: 'column', reason: 'aligned', edge: col.x, wordEdge: col.x, inkEdge: col.x, space: 0, slack: col.slack, lines: col.lines, partial: false };
        bounds.margin.left = false;                                // it does not run to the margin: it starts at it
      }
    }

    let newX0 = left ? left.edge : box.x;
    let newX1 = right ? right.edge : box.x + box.w;
    if (newX1 - newX0 < MIN_REFINED_WIDTH_PX) {
      // A fragment reading ate the whole bar — fall back to the word reading.
      if (left && left.kind === 'fragment') { left.kind = 'word'; left.reason = 'collapsed'; left.edge = left.wordEdge; }
      if (right && right.kind === 'fragment') { right.kind = 'word'; right.reason = 'collapsed'; right.edge = right.wordEdge; }
      newX0 = left ? left.edge : box.x;
      newX1 = right ? right.edge : box.x + box.w;
      if (newX1 - newX0 < MIN_REFINED_WIDTH_PX) return false;  // would still collapse — leave it
    }

    const changed = newX0 !== box.x || newX1 !== box.x + box.w;
    if (changed) {
      box.x = newX0;
      box.w = newX1 - newX0;
      box.refined = true;
    }
    // The verdict, for consumers (a matcher reads `exact`: both edges derived
    // from the reader's ¼-px pens, so the width is lattice-exact and a name
    // either fits to a quarter pixel or it does not — see
    // guide/plugins/redaction-refiner/pixel-evidence-plan.md §0). `x`/`w` are
    // the geometry this verdict produced; a bar moved since is no longer exact.
    const mixed = twoFaces(nb), tol = Math.max(nb.left?.span.ocr?.tol || 0, nb.right?.span.ocr?.tol || 0);
    box.refineInfo = {
      source: nb.source, left, right, remnants: nb.remnants, blocked: nb.blocked, margin: bounds.margin,
      x: box.x, w: box.w,
      // the tolerance the letters beside the bar were read at, where it is not 0
      ...(nb.source === 'ocr' && tol ? { readTol: tol } : {}),
      // the hidden text may be in either word's face: each name is measured in both (ocrMeasureWidths)
      ...(mixed ? { twoFaces: true } : {}),
      // An edge bounded by a sibling bar is the detector's, not a reader pen,
      // so a pair-adjacent bar is never lattice-exact; nor is an edge read
      // from a neighbour the bar partly covers, nor one that is the ink's, nor
      // one set by a fragment — its hidden letters are the most frequent
      // completion, a guess ("…nd time" is "and" though the page said "second"),
      // nor is a width whose text may be in one of two faces.
      exact: !mixed && nb.source === 'ocr' && !!left && !!right && !left.partial && !right.partial && !left.unsure && !right.unsure &&
        left.kind !== 'ink' && right.kind !== 'ink' && left.kind !== 'fragment' && right.kind !== 'fragment',
      // what the two anchors leave open together, px; absent where one is a
      // pen as read, off by up to an eighth of a pixel
      ...((left?.kind === 'column' || nb.left?.pens) && nb.right?.pens
        ? { slack: (left.kind === 'column' ? left.slack : nb.left.pens.slack) + nb.right.pens.slack } : {}),
    };
    box._refine = { sig, source: nb.source, x: box.x, w: box.w };
    if (changed && typeof renderBox === 'function') renderBox(box);
    // Announce the verdict. Generic lifecycle event (names no plugin): a
    // matcher can read the remnant slivers as the hidden name's own first /
    // last letters and narrow its candidates accordingly.
    window.PDFHooks?.emit('redaction:refined', {
      boxId: box.id, source: nb.source, changed,
      remnants: nb.remnants.filter((x) => !x.unproven).map((x) => ({ ...x })),   // (an unproven letter names none of the name's)
    });
    return changed;
  }

  // Refine every eligible redaction box, then re-measure candidate widths once.
  // Bars are visited in reading order and the run repeats while a pass moves
  // anything: a bar's neighbour search is bounded by its siblings' edges, and
  // a sibling refined later would leave the earlier bar judged against a
  // detected edge that has since moved (the pair "[A], [B]" visited B-first
  // used to lose B's comma behind A's painted edge).
  async function refineAllRedactions(opts = {}) {
    if (typeof utbState === 'undefined') return;
    const boxes = utbState.boxes.filter((b) => b.type === 'redaction' && (!opts.pages || opts.pages.has(b.page)))
      .sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x);
    let changed = false;
    const held = new Set();
    for (let pass = 0; pass < MAX_REFINE_PASSES; pass++) {
      let moved = false;
      for (const box of boxes) {
        // Don't fight a box the user is actively editing/selecting: it is
        // refined once it is let go (refineWhenReleased).
        if (utbState.selectedId === box.id || utbState.editingId === box.id) { held.add(box.id); continue; }
        try {
          if (await refineRedaction(box, opts)) moved = true;
        } catch (e) {
          console.warn('[redaction_refiner] refine failed for', box.id, e);
        }
      }
      if (!moved) break;
      changed = true;
    }
    // Widths depend on box.w — recompute matches for the redrawn bars.
    if (changed && !opts.skipWidths && typeof calculateAllWidths === 'function') calculateAllWidths();
    if (held.size) refineWhenReleased(held);
  }

  // Bars a pass left alone because the user had one selected or was editing
  // it: each is refined, and the widths measured again, once it is no longer
  // held — looked at every 400 ms while any bar waits, never otherwise (the
  // text tool announces no selection change).
  const waiting = new Set();
  let waitTimer = null;
  function refineWhenReleased(ids) {
    for (const id of ids) waiting.add(id);
    if (waitTimer || !waiting.size) return;
    waitTimer = setInterval(async () => {
      const free = [...waiting].filter((id) => utbState.selectedId !== id && utbState.editingId !== id);
      if (!free.length) return;
      for (const id of free) waiting.delete(id);
      if (!waiting.size) { clearInterval(waitTimer); waitTimer = null; }
      let changed = false;
      for (const id of free) {
        const box = utbState.getBox(id);
        if (!box || box.type !== 'redaction') continue;   // deleted meanwhile
        try {
          if (await refineRedaction(box)) changed = true;
        } catch (e) {
          console.warn('[redaction_refiner] refine failed for', id, e);
        }
      }
      if (changed && typeof calculateAllWidths === 'function') calculateAllWidths();
    }, 400);
  }

  const learned = new Set();
  let learnedTimer = null;
  async function refineLearned() {
    const pages = new Set(learned);
    learned.clear();
    if (typeof utbState === 'undefined') return;
    const bars = utbState.boxes.filter((b) => b.type === 'redaction' && pages.has(b.page) && b._refine);
    if (!bars.length) return;                          // not refined yet: the coming run finds the law there
    await refineAllRedactions({ skipWidths: true, pages });
    // the law changes the names' widths even where it moves no edge
    for (const b of bars) {
      if (utbState.getBox?.(b.id) !== b) continue;
      if (typeof calculateWidthsForRedaction === 'function') await calculateWidthsForRedaction(b.id);
    }
  }

  // Run whenever redactions have just been (re)connected to their text lines —
  // this fires on the span-load path (per hydrated page) and after an OCR pass.
  if (window.PDFHooks) {
    PDFHooks.on('redactions:connected', () => refineAllRedactions({ skipWidths: true }));
    // The reader learned how a page's producer laid its text, after the bars
    // were refined: the anchors can be solved now (ocrWordPens) and the names
    // laid by that law. Pages arrive one by one, each a moment after its boxes;
    // those that arrived together are done together.
    PDFHooks.on('producer:learned', ({ page } = {}) => {
      if (page == null) return;
      learned.add(page);
      clearTimeout(learnedTimer);
      learnedTimer = setTimeout(refineLearned, 150);
    });
    // another document: the bars still waiting were the old one's (ids repeat)
    PDFHooks.on('document:opening', () => {
      learned.clear();
      clearTimeout(learnedTimer);
      waiting.clear();
      if (waitTimer) { clearInterval(waitTimer); waitTimer = null; }
    });
  }

  // Guarded globals for manual re-runs / tooling.
  window.refineRedaction = refineRedaction;
  window.refineAllRedactions = refineAllRedactions;
  window.RedactionRefiner = {
    setDictionary, addWords, addAbbreviations, loadDictionary, isWord, completions, hiddenPart, facingToken,
    caseOf, classifyToken, rowWords, neighboursFor, isRemnant, rowSpace, rowSpaceWidth, resolveEdge, spacesByInk, inkBounds, columnEdges,
    siblingBars, isSentenceEnd, sentenceSpaces,
    facingRun, punctBindsToward,
    refineRedaction, refineAllRedactions,
  };
})();
