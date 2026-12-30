// blindocr.js — browser/Recto-facing shell around the shared OCR engine
// (src/ocr-engine.js — same matcher core the bench uses, see there for the
// scanning derivation). This file owns everything platform-specific to the
// app: the glyphs.bin bundle loader (DataView, browser-native), colored-ink
// removal from live canvas RGBA, same-pixel-size union-pool grouping, the
// escalating multi-pass ladder, and box-positioned output shaping for the
// UI (lineEntries). No layout constants anywhere in the pipeline.
//
// In-app certificate: a line is CLEAN when the scan explained every non-object
// ink pixel of its band byte-exactly through the proven blend law
// (dst = (dst·(256−e))>>8, e = cov + (cov>>7)) — L.fails.length === 0 and
// L.residual === 0 (see ocr-engine.js readPage/scanLine).
//
// The glyph dictionary is ONE binary bundle — assets/glyphs/glyphs.bin,
// every fontgen set (raw gray + true-alpha planes), built and byte-certified
// from the committed .npz rasters by tools/export-glyphs.mjs (layout doc in
// tools/glyph-bundle.mjs). Load with BlindOCR.loadSets().
(function (root) {
  'use strict';

  const Engine = (typeof module !== 'undefined' && module.exports)
    ? require('./ocr-engine.js')
    : root.OCREngine;

  // ---- glyph sets (glyphs.bin bundle) ----
  const BUNDLE_URL = '/assets/glyphs/glyphs.bin';
  // the app's default working set — deliberate, NOT "everything in the
  // bundle": every extra set adds per-band probes and new pick ties
  const DEFAULT_SETS = ['times16', 'timesbd16', 'timesi16', 'tnr8_16',
    'arial16', 'georgia16',
    'cour13',                                    // courier_1/2 body font
    // linear-compositor variants (eDiscovery producer — see ocr-engine.js);
    // the per-band auto-pick chooses whichever compositor matches the page
    'timeslin16', 'timesbdlin16', 'timesilin16', 'tnr8lin16', 'tnr8lin10',
    // Tahoma email family (ocr/FINDINGS-tahoma.md) — the largest tol-0 corpus
    // population with no engine pool until 2026-07-26; three sizes plus the
    // Segoe UI 853 second body face the same threads quote
    'tahoma832', 'tahomabd832', 'tahoma853', 'tahomabd853',
    'tahoma1024', 'tahomabd1024', 'segoeui853', 'segoeuib853',
    // EFTA01150379's face (ocr/FINDINGS-b64grid.md): DejaVu Serif em64 786.
    // Right face, wrong BUILD — polygon glyphs byte-exact, curve glyphs off
    // 2–4 (`t` 7, `D` 13), so useful reads come from the ladder tol rungs.
    'dejavuserif786',
    // …and the same face under the producer's recreated TRANSPORT LAW, which
    // reads that document at TOLERANCE 0: p2 goes 285 glyphs / 278 □ on the
    // stock set to 2,575 glyphs / 1 □ on this one, and six consecutive base64
    // pages read 5,320 glyphs at 0 □. Both are carried — the stock set still
    // names the face for anything the law does not cover.
    'dejavuserif786law'];
  // "…/glyphs_times16.json" (legacy url) / "times16" -> "times16"
  const setName = s => s.replace(/^.*glyphs_/, '').replace(/\.json$/, '').replace(/^.*\//, '');

  function parseBundleDir(buf) {                 // buf: Uint8Array of glyphs.bin
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (String.fromCharCode(buf[0], buf[1], buf[2], buf[3]) !== 'GBF1')
      throw new Error('bad GBF1 magic');
    const td = new TextDecoder();
    const dir = new Map();
    let o = 8;
    for (let i = 0, n = dv.getUint32(4, true); i < n; i++) {
      const nameLen = buf[o];
      const name = td.decode(buf.subarray(o + 1, o + 1 + nameLen)); o += 1 + nameLen;
      o += 1 + buf[o];                           // npz provenance name — unused here
      const flags = buf[o]; o += 1;
      const sizePx = dv.getFloat64(o, true); o += 8;
      const off = dv.getUint32(o, true); o += 8;
      dir.set(name, { name, linear: !!(flags & 1), sizePx, off });
    }
    return { buf, dv, dir };
  }

  // one set out of the bundle, in the exact per-candidate shape the scanner
  // uses (insertion order = char × phx order — tie-break-significant)
  function materializeSet(bundle, name) {
    const d = bundle.dir.get(name);
    if (!d) return null;
    const { buf, dv } = bundle;
    const byPhy = new Map();
    let maxAsc = 0, maxDesc = 0;
    let o = d.off;
    const nChars = dv.getUint32(o, true); o += 4;
    for (let ci = 0; ci < nChars; ci++) {
      const ch = String.fromCodePoint(dv.getUint32(o, true)); o += 4;
      const adv = dv.getFloat64(o, true); o += 8;
      const nPh = buf[o]; o += 1;
      for (let pi = 0; pi < nPh; pi++) {
        const phx = buf[o] / 4, phy = buf[o + 1] / 2;
        const dx = dv.getInt16(o + 2, true), dy = dv.getInt16(o + 4, true);
        const w = dv.getUint16(o + 6, true), h = dv.getUint16(o + 8, true);
        o += 10;
        if (!w) continue;
        const bytes = buf.subarray(o, o + w * h);
        const alpha = buf.subarray(o + w * h, o + 2 * w * h);
        o += 2 * w * h;
        const ink = [];
        let inkLeft = w;
        for (let c = 0; c < w; c++)
          for (let rr = 0; rr < h; rr++)
            if (bytes[rr * w + c] < 255) { ink.push(rr * w + c); if (c < inkLeft) inkLeft = c; }
        // hot-loop precomputation: per ink pixel its column, row, raster byte
        // and alpha (the candidate trial loop runs millions of times per page)
        const inkC = new Int16Array(ink.length), inkR = new Int16Array(ink.length),
          inkB = new Uint8Array(ink.length), inkA = new Uint8Array(ink.length);
        for (let k = 0; k < ink.length; k++) {
          inkC[k] = ink[k] % w; inkR[k] = (ink[k] / w) | 0;
          inkB[k] = bytes[ink[k]]; inkA[k] = alpha[ink[k]];
        }
        if (!byPhy.has(phy)) byPhy.set(phy, []);
        byPhy.get(phy).push({ ch, adv, phx, w, h, dx, dy,
          bytes, alpha, ink, inkC, inkR, inkB, inkA, inkLeft });
        maxAsc = Math.max(maxAsc, -dy);
        maxDesc = Math.max(maxDesc, dy + h);
      }
    }
    return { name, sizePx: d.sizePx, linear: d.linear, byPhy, maxAsc, maxDesc };
  }

  let _sets = null;
  // loadSets(list?) — entries may be set names ("times16"), legacy glyph-JSON
  // urls (mapped to names), or a glyphs.bin url. A bare .bin entry loads
  // EVERY set in the bundle (Recto's index.json lists exactly that — Recto
  // ships them all); no list = DEFAULT_SETS from BUNDLE_URL.
  // { bundle }: a bundle somebody has open already (parseBundleDir) instead of
  // a fetch: no list = every set in it. It is not kept: the caller has it.
  async function loadSets(list, { bundle: opened = null } = {}) {
    if (opened) return (list?.length ? list.map(setName) : [...opened.dir.keys()]).map(n => materializeSet(opened, n)).filter(Boolean);
    if (_sets) return _sets;
    let url = BUNDLE_URL, names = DEFAULT_SETS, all = false;
    if (list && list.length) {
      const bin = list.find(u => /\.bin($|\?)/.test(u));
      const rest = list.filter(u => u !== bin).map(setName);
      if (bin) { url = bin; names = rest; all = !rest.length; }
      else { url = list[0].replace(/[^/]*$/, 'glyphs.bin'); names = rest; }
    }
    // An address with a content hash (Recto's ?v=…) never changes what it holds: the browser may keep it.
    // Without one the bundle of a rebuilt set would be read from the cache, so it is asked for again.
    const r = await fetch(url, { cache: /[?&]v=/.test(url) ? 'default' : 'no-store' });
    if (!r.ok) throw new Error(`glyph bundle fetch failed: ${url} (${r.status})`);
    const bundle = parseBundleDir(new Uint8Array(await r.arrayBuffer()));
    const out = [];
    for (const n of all ? [...bundle.dir.keys()] : names) {
      const s = materializeSet(bundle, n);
      if (s) out.push(s);                        // unknown name: skip (parked/renamed set)
    }
    _sets = out;
    return out;
  }

  // ---- colored ink (color pages) ----
  // Keep the palette and the coverage intervals for colored text while the
  // RGB pixels are available. Gray-only cached pages use the older sum rule.
  function whitenColored(page, rgba) {
    const { w, h } = page, n = w * h, g = page.gray;
    if (rgba) {
      // ONE implementation of the colour law (Engine.colourInk, LAWS §9):
      // coloured TEXT is read as the coverage it is, through its pen; what
      // no pen explains is whitened as before
      const rgbQuant = Engine.rgbQuantMap(rgba);
      // The page's own colours go along: the browser's missing-picture icon is
      // looked for in them (LAWS §16), and on a palette page the engine redraws
      // a line through the producer's palette step (§4), which needs every
      // pixel's entry and the pens. A page of more colours has no such step.
      const rgb = new Uint8Array(3 * n);
      for (let i = 0, o = 0, p = 0; i < n; i++, o += 4) { rgb[p++] = rgba[o]; rgb[p++] = rgba[o + 1]; rgb[p++] = rgba[o + 2]; }
      const pictures = Engine.missingPictures({ w, h, rgb });
      const c = Engine.colourInk(w, h, rgba, 4, !!rgbQuant, pictures);
      const own = { pictures, ...(rgbQuant ? { rgb, pens: c.pens, penAt: c.penAt ?? null } : { shown: rgb }) };      // (shown: for the account of all ink only)
      if (!c.removed && !c.convertedN) {
        let same = true;
        for (let i = 0; i < n && same; i++) if (c.gray[i] !== g[i]) same = false;
        if (same) return rgbQuant ? { ...page, rgbQuant, ...own } : page;
      }
      return { w, h, gray: Float32Array.from(c.gray), rgbQuant, colorRemoved: c.removed, colorRead: c.convertedN,
        converted: c.convertedN ? c.converted : null, bandLo: c.bandLo, bandHi: c.bandHi,
        whitened: c.removed ? c.whitened : null,            // detectObjects: neutral residue inside whitened colour is a graphic's
        graphics: c.graphics?.length ? c.graphics : null,
        lost: c.lost,                                       // scanLine: text-like colour no pen explains is not certified
        ...own };
    }
    // no RGBA (cached page): fractional gray = non-neutral (sum-only law)
    const colored = new Uint8Array(n), stack = [];
    for (let i = 0; i < n; i++) {
      if (g[i] >= 255) continue;
      if (g[i] !== Math.floor(g[i])) { colored[i] = 1; stack.push(i); }
    }
    if (!stack.length) return page;
    const gray = Float32Array.from(g);
    while (stack.length) {                             // flood over connected ink
      const i = stack.pop(), x = i % w, y = (i / w) | 0;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          const j = ny * w + nx;
          if (!colored[j] && gray[j] < 255) { colored[j] = 1; stack.push(j); }
        }
    }
    let removed = 0;
    for (let i = 0; i < n; i++) if (colored[i]) { gray[i] = 255; removed++; }
    return { w, h, gray, colorRemoved: removed };
  }

  // entries: glyphs plus □ stand-ins for unreadable clusters, in pen order.
  // Returns per-entry text offsets so the app can build boxes at measured pens.
  //
  // How many spaces a gap is. spaceAdv is the SET's space on this page —
  // readPage calibrates one per set: a 16-px Times header and a 13-px
  // Courier body on one page have different spaces (4.0 and 7.7 px), and one
  // calibration for both wrote every Courier space as two (measured
  // 2026-09-15 on EFTA00434905 p1: 98 of 98 breaks). Within a line the unit
  // is the line's own: a justified line stretches every gap alike, so gaps
  // that agree with each other within two snaps (0.7 px between the widest
  // and the narrowest) are one space each whatever their width (48 of 315
  // breaks on a justified Times page were two or three spaces before); where
  // they do not agree, a gap counts against the line's narrowest-half median
  // (its single space) — a typist's double space after a period is twice its
  // neighbours, a stretched single is not. A lone gap has no neighbours and
  // counts against the set's space, as before.
  function lineEntries(L, spaceAdv) {
    // Keep the evidence on the entry itself. Sorting in □ and expanding
    // ligatures means text offsets need not equal glyph indices.
    const entries = L.glyphs.map(g => ({ ch: g.ch, pen: g.pen, adv: g.adv, score: 1,
      ...(g.clip != null ? { clip: g.clip, visible: g.visible, unproven: g.unproven } : g.unproven ? { unproven: true } : {}),
      ...(g.ink ? { ink: g.ink } : {}) }));
    for (const col of L.fails) entries.push({ ch: '□', pen: col, adv: 8, score: 0 });
    entries.sort((a, b) => a.pen - b.pen);
    const boxes = L.boxes ?? [];
    const gaps = [];
    for (let i = 1; i < entries.length; i++) {
      const gap = entries[i].pen - (entries[i - 1].pen + entries[i - 1].adv);
      const isBox = Engine.boxBetween(boxes, entries[i - 1], entries[i]);
      gaps.push({ gap, isBox, space: !isBox && !!spaceAdv && gap > 0.55 * spaceAdv });
    }
    const widths = gaps.filter(g => g.space).map(g => g.gap).sort((a, b) => a - b);
    const uniform = widths.length >= 2 && widths[widths.length - 1] - widths[0] <= 0.7;
    const unit = widths.length >= 2 ? widths[(widths.length - 1) >> 1] : spaceAdv;
    let text = '';
    for (let i = 0; i < entries.length; i++) {
      if (i) {
        const g = gaps[i - 1];
        if (g.isBox) text += ' ';   // a redaction box: one separator, never measured spaces
        else if (g.space) text += ' '.repeat(uniform ? 1 : Math.max(1, Math.round(g.gap / unit)));
      }
      entries[i].i = text.length;
      const ch = entries[i].ch;
      text += ch === 'ﬁ' ? 'fi' : ch === 'ﬂ' ? 'fl' : ch;  // ligatures transcribe as letters
    }
    return { entries, text };
  }

  // ---- per-page driver ----
  // page: {w, h, gray} (the engine's own buffer — Float32 with integral values
  // on native gray pages; run color pages through whitenColored first).
  // opts: {tol, quant, union, progress, halt}. progress(done, total) is called
  // between bands; the read yields to the event loop so the UI stays alive.
  // halt() is called at every line tried; what it throws ends the read.
  async function readPage(page, sets, opts) {
    // opts.carry = cross-page layout hints for sequential whole-document
    // reads (see ocr-engine.js): certified picks keyed by BASELINE y, plus
    // the last (set, phy) and the built union pools, carried page to page.
    // Callers scope one carry per (document, pass config) — mixing pass
    // configs would smuggle e.g. a union pool into a stricter pass.
    const carry = opts?.carry;
    // union pools group by PIXEL SIZE, not into one global pool: fonts mixed
    // within a line (bold label + regular value) share their size, while a
    // global pool lets a foreign-size font byte-match glyph fragments and
    // steal pixels (a times sliver ate courier 'e's — measured on courier_1)
    if (opts?.union && sets.length > 1) {
      if (carry?.usets) sets = carry.usets;
      else {
        const bySize = new Map();
        for (const s of sets) {
          if (!bySize.has(s.sizePx)) bySize.set(s.sizePx, []);
          bySize.get(s.sizePx).push(s);
        }
        sets = [...bySize.values()].map(g => g.length > 1 ? Engine.unionSets(g) : g[0]);
        if (carry) carry.usets = sets;
      }
    }
    const { lines: kept, objects } = await Engine.readPage(page, sets,
      { tol: opts?.tol, quant: opts?.quant, shadow: opts?.shadow, formFields: opts?.formFields,
        halt: opts?.halt, carry, progress: opts?.progress });
    return shape(kept, objects, L => L.set?.name);
  }

  // The lines as the UI wants them: text, entries and spaces.
  // One space calibration per SET on the page (a Times header and a Courier
  // body differ), the page's over every line as the fallback for a set with
  // too few gaps to cluster; each line carries the one it was shaped with.
  // `of(line)` names its set. A reader that reads one font with several pools
  // names the font most of a line's letters are of, or each pool would have a
  // space of its own.
  function shape(kept, objects, of) {
    const spaceAdv = Engine.spaceCalib(kept);
    const bySet = new Map();
    for (const L of kept) { const n = of(L); if (!n) continue; if (!bySet.has(n)) bySet.set(n, []); bySet.get(n).push(L); }
    const spaceAdvBySet = {};
    for (const [n, ls] of bySet) spaceAdvBySet[n] = Engine.spaceCalib(ls) ?? spaceAdv;
    for (const L of kept) {
      L.spaceAdv = (of(L) && spaceAdvBySet[of(L)]) || spaceAdv;
      const { entries, text } = lineEntries(L, L.spaceAdv);
      L.entries = entries; L.text = text;
    }
    return { lines: kept, objects, spaceAdv, spaceAdvBySet };
  }

  // ---- escalating auto-read (shared by the app and any embedder) ----
  // All BYTE-EXACT machinery first: plain per-band pick (both compositor
  // models are in the set list), palette quantization (v4/email-P1-family
  // producers palettize the final page), same-size mixed-font union pools
  // (bold label + regular value on ONE line) — and only then per-pixel
  // tolerances for producers with sub-model rounding stragglers, ±10 last
  // for near-identical renderers we haven't modelled. Certificates are
  // labelled with the actual pass used.
  // {tol:2, union} is the NEW/calibri family's pass: per-page ±1-quanta
  // render state needs tol 2 AND the body line mixes sets (calibri +
  // gray-23 twin + bullets) — same-size pooling mirrors the bench's '+'.
  const blindPasses = [
    { tol: 0 }, { tol: 0, quant: true },
    { tol: 0, union: true }, { tol: 0, quant: true, union: true },
    { tol: 1 }, { tol: 2 }, { tol: 2, union: true }, { tol: 10 },
  ];

  function passLabel(pass) {
    return (pass.tol ? ` (±${pass.tol})` : '') + (pass.quant ? ' (palette)' : '') +
      (pass.union ? ' (mixed-font)' : '');
  }

  const symbolsOnly = set => {
    for (const glyphs of set.byPhy.values()) for (const g of glyphs) if (/[\p{L}\p{N}]/u.test(g.ch)) return false;
    return true;
  };

  // Look for whole glyphs through the page's palette, or directly in the
  // bytes of a linear grayscale page. Index 2×2 tiles to locate candidates
  // cheaply, then check every ink sample.
  // This only selects sets to try: the ordinary scanner must still read
  // the lines, composites, masks and all, at tolerance zero.
  function observedSets(page, sets) {
    const { w, h, gray, rgbQuant, converted, bandLo, bandHi } = page;
    if (!sets.some(s => s.linear) || gray.length > 4_000_000) return null;
    // Over white the blend skips 127, and the linear producer adds one
    // from 128 up. Require the two shoulders of that gap, so pure black
    // and white scans never pay for a font probe. This is only a hint.
    if (!rgbQuant && (converted || gray.includes(127) || gray.includes(128) ||
        !gray.includes(126) || !gray.includes(129))) return null;
    const grayMap = rgbQuant || Uint8Array.from({ length: 256 }, (_, i) => i);
    const tiles = new Map();
    let edges = 0;
    const colour = new Uint8Array(256);
    // Skip constant tiles. Avoid building an unbounded index for pictures
    // and skip patterns too common to give useful candidate locations.
    const maxLocations = 256;
    const tile = (a, b, c, d) => a === b && b === c && c === d ? null :
      (a << 24) | (b << 16) | (c << 8) | d;
    for (let y = 0; y < h - 1; y++) for (let i = y * w; i < (y + 1) * w - 1; i++) {
      const a = gray[i], b = gray[i + 1], c = gray[i + w], d = gray[i + w + 1];
      const key = tile(a, b, c, d);
      if (key === null) continue;
      if (a > 0 && a < 255 && a !== b) edges++;
      let loc = tiles.get(key);
      if (!loc) {
        if (tiles.size >= 65536) return null;
        tiles.set(key, loc = []);
      }
      if (loc.length <= maxLocations) loc.push(i);
      // A converted colour is an interval. A representative value is
      // sufficient to index it; verification below uses the actual band.
      if (converted?.[i]) colour.fill(a, bandLo[i], bandHi[i] + 1);
    }
    const maps = converted ? [grayMap, colour] : [grayMap];
    const hits = new Map(), rows = new Set();
    let count = 0, plain = 0;
    for (const set of sets) {
      const baselines = new Set();
      for (const glyphs of set.byPhy.values()) for (const g of glyphs) {
        if (g.inkB.length < 12) continue; // punctuation alone is poor evidence
        for (const q of maps) {
          let loc = null, dx, dy;
          const a = g.bytes;
          for (let y = 0; y < g.h - 1 && (!loc || loc.length > 3); y++)
            for (let x = 0; x < g.w - 1; x++) {
              const i = y * g.w + x;
              if (a[i] === 255 || a[i + 1] === 255 || a[i + g.w] === 255 || a[i + g.w + 1] === 255) continue;
              const key = tile(q[a[i]], q[a[i + 1]], q[a[i + g.w]], q[a[i + g.w + 1]]);
              if (key === null) continue;
              const at = tiles.get(key);
              if (!at) { loc = []; break; }
              if (!loc || at.length < loc.length) { loc = at; dx = x; dy = y; }
            }
          if (!loc || loc.length > maxLocations) continue;
          position: for (const pos of loc) {
            if (!!converted?.[pos] !== (q === colour)) continue;
            const x = pos % w - dx, y = Math.floor(pos / w) - dy;
            if (x < 0 || y < 0 || x + g.w > w || y + g.h > h) continue;
            for (let k = 0; k < g.inkB.length; k++) {
              const j = (y + g.inkR[k]) * w + x + g.inkC[k], v = g.inkB[k];
              if (converted?.[j] ? v < bandLo[j] || v > bandHi[j] : gray[j] !== grayMap[v]) continue position;
            }
            baselines.add(y - g.dy);
            rows.add(y - g.dy);
            count++;
            if (!set.linear) plain++;
          }
        }
      }
      if (baselines.size) hits.set(set, baselines);
    }
    // A page-wide shortcut needs evidence of a common linear compositor
    // across several lines. In grayscale, require agreement on the blend
    // law and more than one size: duplicate builds of a single face often
    // match the same letters. An indexed form can have a few fields filled
    // with a different compositor. Each glyph retains its own blend law.
    if (count < 24 || rows.size < 3 || hits.size < 2 || plain * 10 > count) return null;
    if (!rgbQuant && (plain || new Set([...hits.keys()].map(s => s.sizePx)).size < 2)) return null;
    const groups = [];
    // A set of symbols alone (the real Times New Roman a Word export embeds
    // for its dashes and quotes beside unembedded, substituted letters) seldom
    // has a glyph of 12 samples to be found by: a thin dash has 8. It belongs
    // to the letters of its size and law, and comes with them.
    const withSymbols = group => {
      const more = sets.filter(s => !group.includes(s) && symbolsOnly(s) &&
        group.some(t => !symbolsOnly(t) && t.linear === s.linear && t.sizePx === s.sizePx));
      return group.concat(more);
    };
    for (const [s, baselines] of hits) {
      // Pool small capitals with their initials when both sizes occur
      // together repeatedly, or exclusively on one shared heading.
      const group = groups.find(g => g.some(t => {
        if (t.sizePx === s.sizePx) return true;
        const other = hits.get(t);
        const need = baselines.size === 1 && other.size === 1 ? 1 : 2;
        let shared = 0;
        for (const y of baselines) if (other.has(y) && ++shared >= need) return true;
        return false;
      }));
      if (group) group.push(s);
      else groups.push([s]);
    }
    const pools = groups.map(withSymbols);
    return { sets: pools.map(g => g.length > 1 ? Engine.unionSets(g) : g[0]),
      edges, pass: { tol: 0, quant: !!rgbQuant, union: pools.some(g => g.length > 1) } };
  }

  // Run the ladder on one page: { res, pass }.
  // opts: { passHint, carry, progress(pass, done, total),
  // onPass(pass, res, ms) — called after every rung that ran (tools/ladder-bench.mjs times the ladder with it),
  // passes — the caller's own rungs in place of blindPasses, in order: a corpus
  // read that wants tolerance 0 and nothing else stops at the byte-exact rungs,
  // and one that holds the PDF gives the palette rungs the page's TRUE map
  // (quant: a 256-entry LUT) instead of the histogram's guess (quant: true) }.
  // A document's producer doesn't change page to page — pass the previous
  // page's winning pass back in as passHint to try it first. opts.carry is a
  // caller-owned per-DOCUMENT object for sequential whole-document reads
  // (cross-page baseline hints); it is scoped per pass config here so a
  // hint can never carry one pass's machinery (a union pool, a palette
  // read) into a stricter pass and weaken its certificate label.
  //
  // What a rung leaves unread: its □s, and one more for a row nobody read. A row of colour that was taken off, or
  // of what the cleanup masks (`unsaid`), is not counted: no rung brings it back, so on a page that has one no rung would be good enough to stop at,
  // and a tolerant one could win over a full exact read (EFTA00320308 p21: 7 rungs for 1).
  const unreadIn = lines => lines.reduce((n, L) => n + (L.wiped || (L.unsaid && !L.set) ? 0 : L.fails.length + (!L.set && !L.fragOnly ? 1 : 0)), 0);
  async function readPageAuto(page, sets, opts) {
    const key = p => `${p.tol}|${p.quant ? 1 : 0}|${p.union ? 1 : 0}`;
    const hint = opts?.passHint;
    const ladder = opts?.passes ?? blindPasses;
    const passes = hint ? [hint, ...ladder.filter(p => key(p) !== key(hint))] : ladder;
    const doc = opts?.carry;
    if (doc) doc.passes ??= new Map();
    // The pass that EXPLAINS THE MOST INK wins: score = glyphs read − unread
    // clusters, ties to the earliest (weakest-machinery) rung. "Fewest
    // failures" used to decide, and it preferred a page whose unreadable lines
    // stayed unread bands (one failure each) over the same page half-read at
    // a tolerant rung (a □ per gap) — EFTA00009865 p1: tol 0 read 82 glyphs
    // with 57 failures, tol 2 (union) 278 with 164, and the ladder showed the
    // 82. The ±10 rung is a last resort and only competes when no rung up to
    // ±2 read anything at all. A pass with no failures still stops the ladder.
    let best = null;
    const selected = !opts?.passes && observedSets(page, sets);
    async function run(pass, local) {
      // A page-specific pool must never lend its sets to the next page.
      let carry = local ? null : doc?.passes.get(key(pass));
      if (!local && doc && !carry) doc.passes.set(key(pass), carry = {});
      const t0 = Date.now();
      const r = await readPage(page, local ? selected.sets : sets, { tol: pass.tol,
        quant: pass.quant, union: !local && pass.union, formFields: local && pass.union, carry,
        progress: opts?.progress && ((d, t) => opts.progress(pass, d, t)) });
      if (opts?.onPass) opts.onPass(pass, r, Date.now() - t0);
      const fails = unreadIn(r.lines);
      const glyphs = r.lines.reduce((s, L) => s + L.glyphs.length, 0);
      return { res: r, pass, fails, glyphs };
    }
    for (const pass of selected ? [selected.pass, ...passes] : passes) {
      if (pass.tol > 2 && best && best.glyphs > 0) continue;   // the last resort only when nothing read
      const local = pass === selected?.pass;
      const { res: r, fails, glyphs } = await run(pass, local);
      if (local) {
        // A few repeating labels above an unknown body are insufficient.
        // Compare explained samples with the page's antialiased edges.
        const ink = r.lines.reduce((s, l) => s + l.glyphs.reduce((n, g) => n + g.exact, 0), 0);
        if (pass.quant && glyphs >= 24 && ink * 4 >= selected.edges) return { res: r, pass };
        if (!pass.quant && glyphs >= 24 && ink * 4 >= 3 * selected.edges && fails * 40 <= glyphs) {
          // A few rounding stragglers can cost a letter. Only take the
          // labelled ±1 read if it completes the page without losing ink.
          if (fails && fails * 200 <= glyphs) {
            const retry = await run({ ...pass, tol: 1 }, true);
            if (!retry.fails && retry.glyphs >= glyphs && retry.res.lines.every(l => l.clean || l.wiped || (l.unsaid && (!l.set || (!l.fails.length && l.residual === l.unsaidInk)))))
              return { res: retry.res, pass: retry.pass };
          }
          return { res: r, pass };
        }
      }
      const rank = ladder.findIndex(p => key(p) === key(pass));
      const score = glyphs - fails;
      const lastResort = pass.tol > 2;
      if (!best || (lastResort ? best.glyphs === 0 && glyphs > 0
                               : score > best.score || (score === best.score && rank < best.rank)))
        best = { res: r, pass, fails, glyphs, score, rank };
      if (best.fails === 0) break;                     // fully read — stop here
      // "good enough" gives up only after the strongest tol-2 machinery
      // (WITH union) ran — stopping at plain {tol:2} starved the calibri
      // family's union pass of its chance to clear the remaining □s
      if (pass.tol >= 2 && pass.union && glyphs >= fails * 8) break;
    }
    return { res: best.res, pass: best.pass };
  }

  const api = { loadSets, readPage, readPageAuto, shape, unreadIn, blindPasses, passLabel, boxBetween: Engine.boxBetween,
    detectObjects: Engine.detectObjects, findBands: Engine.findBands,
    scanLine: Engine.scanLine, whitenColored, quantMap: Engine.quantMap, snapConverted: Engine.snapConverted,
    unionSets: Engine.unionSets, parseBundleDir, materializeSet };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BlindOCR = api;
})(typeof self !== 'undefined' ? self : this);
