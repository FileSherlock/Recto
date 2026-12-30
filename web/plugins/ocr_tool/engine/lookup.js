// lookup.js — which fonts are on this page? A persistent index of small pixel
// patterns, asked before the reader runs, so that the reader tries the few
// fonts a page holds instead of every font the library has.
//
// Runs BESIDE the reader and changes nothing in it: readPageAuto (blindocr.js)
// does not call this file. readlookup.js does: the app's read of a page, with
// this one first. DOM-free; it takes the raw glyph bundle (library.js).
//
//   1. INDEX (offline, tools/lookup-index.mjs). Every glyph picture of the
//      library, identical pictures stored once with all their owners (set,
//      character, phase, offset). Of each picture two tiles of 2×2 pixels.
//      (3×4 tiles find more at 8 grays and below, on a page reduced to that by
//      hand. Of 1.06 M rendered corpus pages 692 have 3 to 16 grays, 17 of
//      them more than two rows of ink, and no line of theirs came out clean
//      with either tile: measured 2026-12-27, not kept.)
//   2. PROJECT. A palette page holds Q(render), so the tiles — not the whole
//      library — go through the page's palette, and a hash table is built of
//      those the page shows. A plain page uses one table for the index's life.
//   3. SCAN. Each tile of the page is looked up once; a candidate is a hit only
//      if EVERY visible ink pixel of the glyph equals the page.
//   4. NOMINATE. Fonts are taken greedily by the ink they explain that no font
//      taken before explains. A wrong font's stray matches (an `l` inside a
//      `d`) lie on ink the right font covers, so they nominate nobody.
//   5. POOL. Fonts whose own ink shares a line are pooled, the others kept
//      apart: `times16+timesbd16,cour13`, found from the page, not from a name.
//   6. READ with the pools and with the fonts one by one. The exact reader
//      (ocr-engine.js) decides every glyph; the lookup only chose what it tries.
//   7. ASK THE SECOND TIER about the rows still open: 2 to 6 again, on those
//      rows, with an index of stock faces at many more sizes
//      (tools/lookup-sizes.mjs). Only where the caller has one (opts.more).
//      Then a row that lacks a sign or two is read with every font of its size that has one there (readWhole).
//   8. LOOK AGAIN THROUGH OTHER PENS at what is open then: gray text, colour that
//      was taken off, coloured text whose pen the palette hides (otherLook).
//      1 to 7 once more, on a page that holds those rows only.
//
// A missed pattern can cost a font its nomination, so a read from here is a
// read from a SHORTLIST and says so; "no font found" is a statement about this
// index, never about the world (docs/METHOD.md rule 3).
(function (root) {
  'use strict';

  const node = typeof module !== 'undefined' && module.exports;
  const Engine = node ? require('./ocr-engine.js') : root.OCREngine;

  // Everything that decides what an index holds. A change here changes the
  // version, and an index of another version is not loaded.
  const PARAMS = { version: 2, smallInk: 12, tiles: 2, minInk: 2 };

  const LIMITS = {
    minLevels: 3,         // below it (a fax, a bilevel scan) a small tile says nothing: not looked up
    maxChecks: 3e6,       // glyph comparisons per page; past it the lookup stops and says so
    maxChain: 6000,       // a tile this common in the library locates nothing: skipped
    maxSets: 16,          // fonts tried on one page
    minEvidence: 12,      // ink pixels of its own a font needs to be tried (see nominate)
    minMark: 5,           // …and a small mark on the line of a font already taken
    maxMarks: 4,          // fonts taken for their marks alone
    shortBand: 80,        // a line this narrow is read with the page's fonts though none of their glyphs was found on it
    maxPens: 8,           // colours of ink told apart on one page
    penProof: 3,          // letters a pen found on the second look has to have read before it counts (otherLook)
    penRounds: 2,         // pens tried on one ink by the strict scan, a proven one apart
    twin: .8,             // a font that explained this much of what the one taken explains, and nothing beside it, is kept as its twin
  };

  // ---------------------------------------------------------------- tiles ----
  // The tiles of one picture: the most telling one of each vertical slice, so
  // that a glyph whose edge a neighbour touches is still found by its other
  // side. Telling = many different grays: flat and black-and-white tiles occur
  // in every font. White belongs to a tile only where the picture has no
  // all-ink tile to offer (a hyphen one row high, a one-pixel stem).
  // Returns [[x, y, score], …]; x and y may be −1: tiles reach one white pixel
  // beyond the picture.
  function chooseTiles(bytes, w, h, n) {
    const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 255 : bytes[y * w + x]);
    const pick = pad => {
      const best = new Array(n).fill(null);
      for (let y = -pad; y + 2 <= h + pad; y++) for (let x = -pad; x + 2 <= w + pad; x++) {
        const v = [at(x, y), at(x + 1, y), at(x, y + 1), at(x + 1, y + 1)], ink = v.filter(q => q < 255).length, mid = v.filter(q => q < 255 && q > 0);
        const lo = Math.min(...v), hi = Math.max(...v);
        if (lo === hi || ink < (pad ? 2 : 4)) continue;
        const score = new Set(mid).size * 4 + mid.length + new Set(v.map(q => q >> 6)).size + (hi - lo) / 256;
        const z = Math.max(0, Math.min(n - 1, Math.floor(n * (x + 1) / w)));
        if (!best[z] || score > best[z][2]) best[z] = [x, y, score];
      }
      return best.filter(Boolean);
    };
    const inside = w >= 2 && h >= 2 ? pick(0) : [];
    return inside.length ? inside : pick(1);
  }

  // ---------------------------------------------------------------- build ----
  // One chunk of the index: some sets' pictures, identical ones once. A chunk
  // depends on its own sets and on PARAMS alone, so a new font rebuilds one.
  // sets: [{ name, glyphs: [{ off, cp, ph, dx, dy, w, h }] }] — off counts from
  // the start of the set's payload, ph = phx·4 | phy·2 << 2; bytesOf(i, g) → pixels.
  function buildChunk(sets, bytesOf) {
    const byKey = new Map(), rasters = [];
    let owned = 0;
    sets.forEach((s, si) => {
      for (const g of s.glyphs) {
        const bytes = bytesOf(si, g);
        let ink = 0; for (const v of bytes) if (v < 255) ink++;
        if (ink < PARAMS.minInk) continue;
        const key = g.w + 'x' + g.h + ':' + String.fromCharCode.apply(null, bytes);
        let r = byKey.get(key);
        if (!r) { byKey.set(key, r = { set: si, off: g.off, w: g.w, h: g.h, ink, bytes, own: [] }); rasters.push(r); }
        r.own.push([si, g.cp, g.ph, g.dx, g.dy]); owned++;
      }
    });
    const n = rasters.length;
    const c = { nSets: sets.length, rSet: new Uint16Array(n), rOff: new Uint32Array(n), rW: new Uint8Array(n), rH: new Uint8Array(n), rInk: new Uint16Array(n),
      oFrom: new Uint32Array(n + 1), oSet: new Uint16Array(owned), oCp: new Uint32Array(owned), oPh: new Uint8Array(owned), oDx: new Int16Array(owned), oDy: new Int16Array(owned) };
    const T = [], R = [], X = [], Y = [];
    rasters.forEach((r, i) => {
      for (const [x, y] of chooseTiles(r.bytes, r.w, r.h, PARAMS.tiles)) {
        for (const [a, b] of [[x, y], [x + 1, y], [x, y + 1], [x + 1, y + 1]]) T.push(a < 0 || b < 0 || a >= r.w || b >= r.h ? 255 : r.bytes[b * r.w + a]);
        R.push(i); X.push(x); Y.push(y);
      }
    });
    Object.assign(c, { tT: Uint8Array.from(T), tR: Uint32Array.from(R), tX: Int8Array.from(X), tY: Int8Array.from(Y) });
    let o = 0;
    rasters.forEach((r, i) => {
      c.rSet[i] = r.set; c.rOff[i] = r.off; c.rW[i] = r.w; c.rH[i] = r.h; c.rInk[i] = Math.min(65535, r.ink); c.oFrom[i] = o;
      for (const [s, cp, ph, dx, dy] of r.own) { c.oSet[o] = s; c.oCp[o] = cp; c.oPh[o] = ph; c.oDx[o] = dx; c.oDy[o] = dy; o++; }
    });
    c.oFrom[n] = o;
    return c;
  }

  // ---------------------------------------------------------------- files ----
  // A chunk file: 'GLX1' | u32 header length | JSON header { arrays: [[name,
  // type, offset, length]] } | the arrays, each on a 4-byte boundary.
  const TYPES = { Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array };
  function pack(obj) {
    const arrays = []; let at = 0;
    const list = Object.entries(obj).filter(([, v]) => ArrayBuffer.isView(v));
    for (const [k, v] of list) { arrays.push([k, v.constructor.name, at, v.length]); at = (at + v.byteLength + 3) & ~3; }
    let head = JSON.stringify({ version: PARAMS.version, arrays }); while (head.length % 4) head += ' ';
    const out = new Uint8Array(8 + head.length + at), dv = new DataView(out.buffer);
    out.set([71, 76, 88, 49]); dv.setUint32(4, head.length, true);
    for (let i = 0; i < head.length; i++) out[8 + i] = head.charCodeAt(i);
    list.forEach(([, v], i) => out.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), 8 + head.length + arrays[i][2]));
    return out;
  }
  function unpack(bytes) {
    const u8 = bytes.byteOffset % 4 ? bytes.slice() : bytes;
    if (String.fromCharCode(u8[0], u8[1], u8[2], u8[3]) !== 'GLX1') throw new Error('not a lookup chunk');
    const n = new DataView(u8.buffer, u8.byteOffset, 8).getUint32(4, true);
    const head = JSON.parse(String.fromCharCode.apply(null, u8.subarray(8, 8 + n)));
    if (head.version !== PARAMS.version) throw new Error(`lookup chunk of version ${head.version}, this reader needs ${PARAMS.version}`);
    return Object.fromEntries(head.arrays.map(([k, type, at, len]) => [k, new TYPES[type](u8.buffer, u8.byteOffset + 8 + n + at, len)]));
  }

  // ----------------------------------------------------------------- join ----
  // The chunks of a tier as one index over the raw bundle. names[i] = the i-th
  // chunk's set names, base(name) = where that set's payload starts in `buf`,
  // card(name) = its { sizePx, linear }.
  function joinChunks(chunks, names, buf, base, card) {
    const sum = f => chunks.reduce((a, c) => a + f(c), 0);
    const nR = sum(c => c.rSet.length), nO = sum(c => c.oSet.length);
    const ix = { buf, sets: names.flat(), rAt: new Uint32Array(nR), rW: new Uint8Array(nR), rH: new Uint8Array(nR), rInk: new Uint16Array(nR),
      oFrom: new Uint32Array(nR + 1), oSet: new Uint16Array(nO), oCp: new Uint32Array(nO), oPh: new Uint8Array(nO), oDx: new Int16Array(nO), oDy: new Int16Array(nO),
      tT: new Uint8Array(sum(c => c.tT.length)), tR: new Uint32Array(sum(c => c.tR.length)), tX: new Int8Array(sum(c => c.tX.length)), tY: new Int8Array(sum(c => c.tY.length)), _plain: null };
    let r0 = 0, o0 = 0, s0 = 0, t0 = 0;
    chunks.forEach((c, k) => {
      const q = c, at = names[k].map(base);
      for (let i = 0; i < q.rSet.length; i++) { ix.rAt[r0 + i] = at[q.rSet[i]] + q.rOff[i]; ix.oFrom[r0 + i] = o0 + q.oFrom[i]; }
      ix.rW.set(q.rW, r0); ix.rH.set(q.rH, r0); ix.rInk.set(q.rInk, r0);
      for (let i = 0; i < q.oSet.length; i++) ix.oSet[o0 + i] = q.oSet[i] + s0;
      ix.oCp.set(q.oCp, o0); ix.oPh.set(q.oPh, o0); ix.oDx.set(q.oDx, o0); ix.oDy.set(q.oDy, o0);
      ix.tT.set(q.tT, t0 * 4); ix.tX.set(q.tX, t0); ix.tY.set(q.tY, t0);
      for (let i = 0; i < q.tR.length; i++) ix.tR[t0 + i] = q.tR[i] + r0;
      r0 += q.rSet.length; o0 += q.oSet.length; s0 += names[k].length; t0 += q.tR.length;
    });
    ix.oFrom[nR] = o0;
    // sets drawn alike: one size, one compositing law (card(name) → { sizePx, linear })
    const alike = ix.sets.map(n => { const c = card?.(n); return c ? c.sizePx + (c.linear ? 'l' : 'p') : n; });
    ix.kin = (a, b) => alike[a] === alike[b];
    ix.sizeOf = ix.sets.map(n => card?.(n)?.sizePx ?? 0);
    return ix;
  }

  // -------------------------------------------------------------- project ----
  const mix = k => { const h = Math.imul(k, 0x9E3779B1); return h ^ (h >>> 15); };
  // Which tiles a page shows at all, as a table of hashes: a library tile that is
  // not in it needs no place in the table below. A false yes costs a slot.
  const SHOWN = 1 << 20;
  /**
   * The hash table of an index's tiles as this page's palette (Q, or null) shows
   * them. `shown`: only of tiles the page has. A page shows a few thousand of the
   * library's tiles, and a table of a million was nine tenths of the time a
   * second tier took.
   */
  function project(ix, Q, shown = null) {
    const T = ix.tT, n = ix.tR.length, own = [], keys = [];
    let flat = 0;
    for (let i = 0, o = 0; i < n; i++, o += 4) {
      const a = Q ? Q[T[o]] : T[o], b = Q ? Q[T[o + 1]] : T[o + 1], c = Q ? Q[T[o + 2]] : T[o + 2], d = Q ? Q[T[o + 3]] : T[o + 3];
      if (a === b && b === c && c === d) { flat++; continue; }       // the palette swallowed its shape
      const k = a | b << 8 | c << 16 | d << 24;
      if (shown && !shown[mix(k) & SHOWN - 1]) continue;
      own.push(i); keys.push(k);
    }
    let cap = 1024; while (cap < own.length * 2) cap <<= 1;
    const m = cap - 1, head = new Int32Array(cap).fill(-1), key = new Int32Array(cap), len = new Int32Array(cap), next = new Int32Array(n), slot = new Int32Array(n).fill(-1);
    for (let j = 0; j < own.length; j++) {
      const i = own[j], k = keys[j];
      let h = mix(k) & m;
      while (head[h] !== -1 && key[h] !== k) h = (h + 1) & m;
      key[h] = k; next[i] = head[h]; head[h] = i; slot[i] = h; len[h]++;
    }
    return { m, head, key, len, next, slot, flat };
  }

  // ----------------------------------------------------------------- scan ----
  /** how many different grays a page shows, white included */
  function grayLevels(gray) {
    const seen = new Uint8Array(256); let n = 0;
    for (let i = 0; i < gray.length; i++) { const v = gray[i]; if (!seen[v]) { seen[v] = 1; n++; } }
    return n;
  }

  /**
   * pensOf(page, Q, most) → { of, maps }: the inks of a coloured page. A pixel
   * read as coverage (page.converted) accepts an interval of grays, and each
   * colour cuts 0…255 into its own intervals: one map from gray to page byte
   * serves one colour only. Connected ink is one colour; pieces whose intervals
   * agree share a map, the piece with most intervals first, because a dot fits
   * several. of[i] = 1 + the map of pixel i, 0 where the page is plain gray.
   */
  function pensOf(page, Q, most) {
    const { w, h, gray, converted: conv, bandLo: lo, bandHi: hi } = page, of = new Uint8Array(w * h), seen = new Uint8Array(w * h), pieces = [];
    for (let s = 0; s < w * h; s++) {
      if (!conv[s] || seen[s]) continue;
      const px = [s], cuts = new Map(); seen[s] = 1;
      for (let k = 0; k < px.length; k++) {
        const i = px[k], x = i % w; cuts.set(gray[i] << 16 | lo[i] << 8 | hi[i], 1);
        for (let dy = -w; dy <= w; dy += w) for (let dx = -1; dx <= 1; dx++) {
          const j = i + dy + dx;
          if (j < 0 || j >= w * h || (x === 0 && dx < 0) || (x === w - 1 && dx > 0) || !conv[j] || seen[j]) continue;
          seen[j] = 1; px.push(j);
        }
      }
      pieces.push({ px, cuts: [...cuts.keys()] });
    }
    const maps = [], clash = (m, cuts) => { let n = 0; for (const c of cuts) for (let v = c >> 8 & 255; v <= (c & 255); v++) if (m[v] >= 0 && m[v] !== c >> 16) n++; return n; };
    for (const { px, cuts } of pieces.sort((a, b) => b.cuts.length - a.cuts.length || a.px[0] - b.px[0])) {
      let k = maps.findIndex(m => !clash(m, cuts));
      if (k < 0 && maps.length < most) k = maps.push(new Int16Array(256).fill(-1)) - 1;
      if (k < 0) k = maps.reduce((b, m, i) => (clash(m, cuts) < clash(maps[b], cuts) ? i : b), 0);
      for (const c of cuts) for (let v = c >> 8 & 255; v <= (c & 255); v++) if (maps[k][v] < 0) maps[k][v] = c >> 16;
      for (const i of px) of[i] = k + 1;
    }
    return { of, maps: maps.map(m => Uint8Array.from(m, (g, v) => (g >= 0 ? g : Q ? Q[v] : v))) };
  }

  /**
   * scan(ix, page, opts) → { hits, … }: every glyph of the library that stands
   * on the page whole. opts: { quant, mask, limits }.
   *   hits   flat [raster, x, y, …], x/y the picture's top left corner
   * A pixel under `mask` (a redaction bar, a rule) is evidence for nothing, not
   * even where the glyph is as black as the bar: no tile is taken from it and no
   * comparison counts it; at least three quarters of a glyph's ink must be in
   * the open. In a rule's pad (mask 4) a pixel that is what the glyph says is
   * the glyph's, as the reader has it. On a coloured page a pixel accepts
   * its interval of grays (ocr-engine acceptor), and tiles over coloured ink go
   * through the map of their colour (pensOf).
   */
  function scan(ix, page, opts = {}) {
    const lim = { ...LIMITS, ...opts.limits }, t0 = now();
    const { w, h } = page, gray = page.gray instanceof Uint8Array ? page.gray : Uint8Array.from(page.gray);
    const Q = opts.quant || null, mask = opts.mask || null;
    const levels = grayLevels(gray), out = { levels, probes: 0, checks: 0, common: 0, hits: [], exhausted: false, projectMs: 0, scanMs: 0, gray, quant: Q, white: Q ? Q[255] : 255 };
    if (levels < lim.minLevels) { out.reason = 'too few gray levels'; return out; }
    const conv = page.converted && page.bandLo && page.bandHi ? page.converted : null, lo = page.bandLo, hi = page.bandHi;
    const pens = conv ? opts.inks ?? pensOf({ ...page, gray }, Q, lim.maxPens) : null;
    // one table per map, built when a tile first asks for it: a second search
    // looks at a few rows, and they may show one ink of eight
    const maps = [Q, ...(pens?.maps ?? [])], tables = []; let shown = null;
    // rows of one value from end to end hold no tile: half of an e-mail, nearly all of a second look's page
    const flat = new Int16Array(h); for (let y = 0; y < h; y++) { const v = gray[y * w]; let x = 1; while (x < w && gray[y * w + x] === v) x++; flat[y] = x === w ? v : -1; }
    const bare = y => flat[y] >= 0 && flat[y] === flat[y + 1];
    const shownBy = () => {
      const s = new Uint8Array(SHOWN);
      for (let y = 0; y + 2 <= h; y++) if (!bare(y)) for (let x = 0, i = y * w; x + 2 <= w; x++, i++) {
        const a = gray[i], b = gray[i + 1], c = gray[i + w], d = gray[i + w + 1];
        if (!(a === b && b === c && c === d) && !veiled(i)) s[mix(a | b << 8 | c << 16 | d << 24) & SHOWN - 1] = 1;
      }
      return s;
    };
    const tableOf = k => {
      if (!tables[k]) { const t = now(); tables[k] = maps[k] ? project(ix, maps[k], shown ??= shownBy()) : (ix._plain ??= project(ix, null)); out.projectMs += now() - t; }
      return tables[k];
    };
    out.pens = maps.length - 1; out.inks = pens;
    const t1 = now();
    const { tT: T, tR: R, tX: X, tY: Y, buf, rAt, rW, rH, rInk } = ix;
    const hits = out.hits;

    // the kinds of page tile that are never looked up, or in the coloured table
    const veiled = i => mask && (mask[i] || mask[i + 1] || mask[i + w] || mask[i + w + 1]);
    const penAt = i => (pens ? pens.of[i] || pens.of[i + 1] || pens.of[i + w] || pens.of[i + w + 1] : 0);
    // would library tile j, its corner at (x, y), have been looked up and found there?
    const foundBy = (j, x, y) => {
      if (x < 0 || y < 0 || x + 2 > w || y + 2 > h) return false;
      const at = y * w + x, pen = penAt(at), tab = tableOf(pen), q = maps[pen], o = j * 4;
      if (tab.slot[j] < 0 || tab.len[tab.slot[j]] > lim.maxChain || veiled(at)) return false;
      return q ? gray[at] === q[T[o]] && gray[at + 1] === q[T[o + 1]] && gray[at + w] === q[T[o + 2]] && gray[at + w + 1] === q[T[o + 3]]
        : gray[at] === T[o] && gray[at + 1] === T[o + 1] && gray[at + w] === T[o + 2] && gray[at + w + 1] === T[o + 3];
    };
    const accept = out.accept = (i, p) => (conv && conv[i] ? p >= lo[i] && p <= hi[i] : gray[i] === (Q ? Q[p] : p));
    const whole = (r, gx, gy) => {
      const gw = rW[r], gh = rH[r];
      if (gx < 0 || gy < 0 || gx + gw > w || gy + gh > h) return false;
      let hidden = 0;
      for (let y = 0, o = rAt[r]; y < gh; y++) for (let x = 0, i = (gy + y) * w + gx; x < gw; x++, o++, i++) {
        const p = buf[o];
        if (p === 255) continue;
        const m = mask ? mask[i] : 0;
        if ((m && m !== 4) || !accept(i, p)) { if (!m) return false; hidden++; }
      }
      return hidden === 0 || (hidden * 4 <= rInk[r] && rInk[r] - hidden >= PARAMS.smallInk);
    };
    const probe = (tab, k, x, y) => {
      out.probes++;
      let s = mix(k) & tab.m;
      while (tab.head[s] !== -1 && tab.key[s] !== k) s = (s + 1) & tab.m;
      if (tab.head[s] === -1) return;
      if (tab.len[s] > lim.maxChain) { out.common++; return; }
      for (let i = tab.head[s]; i !== -1; i = tab.next[i]) {
        if (out.checks >= lim.maxChecks) { out.exhausted = true; return; }
        out.checks++;
        const r = R[i], gx = x - X[i], gy = y - Y[i];
        if (!whole(r, gx, gy)) continue;
        // one hit per place: the first tile of the picture that finds it reports it (its tiles are neighbours in the list)
        let seen = false;
        for (let j = i - 1; j >= 0 && R[j] === r && !seen; j--) seen = foundBy(j, gx + X[j], gy + Y[j]);
        if (!seen) hits.push(r, gx, gy);
      }
    };
    for (let y = 0; y + 2 <= h && !out.exhausted; y++) {
      if (bare(y)) continue;
      for (let x = 0, i = y * w; x + 2 <= w && !out.exhausted; x++, i++) {
        const a = gray[i], b = gray[i + 1], c = gray[i + w], d = gray[i + w + 1];
        if ((a === b && b === c && c === d) || veiled(i)) continue;
        probe(tableOf(penAt(i)), a | b << 8 | c << 16 | d << 24, x, y);
      }
    }
    out.scanMs = now() - t1 - out.projectMs;
    out.setupMs = t1 - t0;
    return out;
  }

  // ------------------------------------------------------------- nominate ----
  // The row a glyph stands on. Half-row pictures are the whole-row ones one row
  // down, so ½ above row 234 and row 234 are one place.
  const rowOf = (baseline, phy) => baseline + (phy ? 1 : 0);

  /**
   * nominate(ix, found, page, opts) → { fonts: [{ set, evidence, hits, rows, twins?, mark? }], offered, cut }
   * The fonts worth trying, strongest first. `rows` = the rows where the font
   * has ink of its own. opts: { mask, limits, without: [set names], cover: ink
   * an earlier search's fonts explain, kept in the answer for the next one }.
   *
   * What a hit is worth, in VISIBLE ink pixels (none under a bar or a rule) that
   * no font taken before it — and no other hit of the same font — explains:
   *   all of them     a glyph standing free: whatever ink touches it, this font or one taken before it explains
   *   a third         one that touches unexplained ink: it may be a fragment of a larger glyph
   *   a half          a small free one (a dash, a dot, under 12 pixels): many fonts share it
   *   nothing         a small one or a flat one (one gray only) that touches unexplained ink, or one mostly explained already
   * One free letter is enough to try a font: `42` in a second font is two.
   *
   * Two versions of one typeface can explain the same letters, 54,082 pixels
   * against 54,077 on a page only the second reads whole (email p1): what tells
   * them apart are letters that touch and never stand whole. So a font that
   * loses to one it nearly equals is not dropped but named as its twin.
   *
   * A second round looks for marks: Word takes the quotes and dashes of a line
   * from another font than its letters, and one apostrophe is less than a
   * letter's evidence. On a line of a font already taken, a free mark nobody
   * explains is worth trying the font that has it, one of the same size and
   * law first.
   */
  function nominate(ix, found, page, opts = {}) {
    const lim = { ...LIMITS, ...opts.limits }, { w, h } = page, { hits, gray, quant: Q } = found;
    const { buf, rAt, rW, rH, oFrom, oSet, oPh, oDy } = ix, mask = opts.mask || null;
    const out = new Set((opts.without ?? []).map(n => ix.sets.indexOf(n)));
    const n = hits.length / 3, bySet = new Map();
    for (let k = 0; k < n; k++) {
      const r = hits[3 * k]; let last = -1;
      for (let o = oFrom[r]; o < oFrom[r + 1]; o++) {
        const s = oSet[o];
        if (s === last || out.has(s)) continue;           // a set's owners of one picture stand together
        last = s;
        let l = bySet.get(s); if (!l) bySet.set(s, l = { hits: [], rows: [] });
        l.hits.push(k); l.rows.push(rowOf(hits[3 * k + 2] - oDy[o], oPh[o] >> 2));
      }
    }
    const cover = opts.cover ? opts.cover.slice() : new Uint8Array(w * h), stamp = new Uint32Array(w * h), shown = new Array(n);
    let turn = 0;
    const each = (k, f) => {                               // f(page index, glyph byte) for every ink pixel of a hit that shows
      const r = hits[3 * k], gw = rW[r], gh = rH[r];
      for (let y = 0, o = rAt[r]; y < gh; y++) for (let x = 0, i = (hits[3 * k + 2] + y) * w + hits[3 * k + 1]; x < gw; x++, o++, i++)
        if (buf[o] !== 255 && !(mask && mask[i] && (mask[i] !== 4 || !found.accept(i, buf[o])))) f(i, buf[o]);
    };
    // what shows of a hit: how many ink pixels, and whether they are all one gray
    const show = k => {
      if (!shown[k]) { let ink = 0, v = -1, flat = true; each(k, (i, p) => { const q = Q ? Q[p] : p; ink++; if (v < 0) v = q; else if (q !== v) flat = false; }); shown[k] = { ink, flat }; }
      return shown[k];
    };
    // the evidence of one font, given what is covered: per hit, its ink nobody else explains
    const weigh = (l, take, per) => {
      const mine = ++turn; let e = 0;
      for (const k of l.hits) each(k, i => { stamp[i] = mine; });
      const foreign = i => gray[i] !== found.white && stamp[i] !== mine && stamp[i] !== mine + 1 && !cover[i] && !(mask && mask[i]);
      turn++;                                              // mine + 1 = counted already for this font
      l.hits.forEach((k, at) => {
        const { ink, flat } = show(k); let fresh = 0, touch = false;
        each(k, i => { if (!cover[i] && stamp[i] === mine) fresh++; });
        if (fresh * 2 <= ink) return;
        each(k, i => { if (stamp[i] === mine) stamp[i] = mine + 1; });
        each(k, i => { if (touch) return; const x = i % w; touch = (x > 0 && foreign(i - 1)) || (x < w - 1 && foreign(i + 1)) || (i >= w && foreign(i - w)) || (i + w < w * h && foreign(i + w)); });
        const small = ink < PARAMS.smallInk, v = per(fresh, small, touch, flat, l.rows[at]);
        if (v) { e += v; take?.(k, l.rows[at]); }
      });
      return e;
    };
    const letters = (fresh, small, touch, flat) => (touch ? (small || flat ? 0 : fresh / 3) : small ? fresh / 2 : fresh);
    const fonts = [];
    const add = (s, l, e, per, mark) => {
      const rows = new Map(); let count = 0;
      weigh(l, (k, row) => { count++; rows.set(row, (rows.get(row) ?? 0) + 1); }, per);
      for (const k of l.hits) each(k, i => { cover[i] = 1; });
      fonts.push({ set: ix.sets[s], index: s, evidence: Math.round(e), hits: count, rows, ...(mark ? { mark: true } : {}) });
    };
    // greedy by evidence. Taking a font can only lower the others', so a stale
    // value is an upper bound and only the leader needs counting again.
    const queue = [...bySet].map(([s, l]) => ({ s, l, e: weigh(l, null, letters) })).filter(q => q.e >= lim.minEvidence), offered = queue.length;
    while (queue.length && fonts.length < lim.maxSets) {
      let top = 0; for (let i = 1; i < queue.length; i++) if (queue[i].e > queue[top].e || (queue[i].e === queue[top].e && queue[i].s < queue[top].s)) top = i;
      const q = queue[top], e = fonts.length ? weigh(q.l, null, letters) : q.e;
      if (e < q.e) {
        if (e >= lim.minEvidence) { q.e = e; continue; }
        const f = fonts.find(f => q.e >= f.evidence * lim.twin); if (f) (f.twins ??= []).push(ix.sets[q.s]);
        queue.splice(top, 1); continue;
      }
      // less than a letter ahead is no lead: the library's order decides, as it does in the reader
      let at = top, best = q, ink = e;
      for (let i = 0; i < queue.length; i++) if (queue[i].s < best.s && queue[i].e > e - lim.minEvidence) {
        const near = fonts.length ? weigh(queue[i].l, null, letters) : queue[i].e;
        if (near > e - lim.minEvidence) { at = i; best = queue[i]; ink = near; }
      }
      add(best.s, best.l, ink, letters);
      queue.splice(at, 1);
    }
    let cut = fonts.length >= lim.maxSets ? queue.filter(q => weigh(q.l, null, letters) >= lim.minEvidence).length : 0;
    // marks on the lines of the fonts taken; one that a limit leaves out counts as cut, like a font
    for (let round = 0; fonts.length && lim.maxMarks; round++) {
      const lines = new Map(); for (const f of fonts) for (const y of f.rows.keys()) { if (!lines.has(y)) lines.set(y, []); lines.get(y).push(f.index); }
      let best = null;
      for (const [s, l] of bySet) {
        if (fonts.some(f => f.index === s)) continue;
        let kin = 0;
        const per = (fresh, small, touch, flat, row) => {
          if (touch || !lines.has(row)) return 0;
          if (ix.kin && lines.get(row).some(t => ix.kin(s, t))) kin += fresh;
          return fresh;
        };
        const e = weigh(l, null, per);
        if (e >= lim.minMark && (!best || kin > best.kin || (kin === best.kin && (e > best.e || (e === best.e && s < best.s))))) best = { s, l, e, kin, per };
      }
      if (!best) break;
      if (round >= lim.maxMarks || fonts.length >= lim.maxSets) { cut++; break; }
      add(best.s, best.l, best.e, best.per, true);
    }
    return { fonts, offered, cut, cover };
  }

  const byIndex = fonts => [...fonts].sort((a, b) => a.index - b.index);

  /** The fonts that mix on a line, together; the rest on their own. Each pool in library order, which decides ties. */
  function poolsOf(fonts) {
    const pools = [];
    for (const f of fonts) {
      const meet = pools.filter(p => p.some(g => [...f.rows.keys()].some(y => g.rows.has(y))));
      const one = [f, ...meet.flat()];
      for (const p of meet) pools.splice(pools.indexOf(p), 1);
      pools.push(one);
    }
    return pools.map(p => byIndex(p).map(f => f.set)).sort((a, b) => b.length - a.length);
  }

  // ----------------------------------------------------------------- read ----
  // What a read of a band is worth: the ink it explains, less a price for every
  // glyph and every □, less what it leaves over. With the price, dots and ticks
  // strewn over a letter's strokes are no gain (at 4 grays a pool explained 11 %
  // more ink with twice the glyphs), and a □ that becomes a full stop still is.
  const PIECE = 6;
  const worthOf = lines => lines.reduce((n, L) => n + L.glyphs.reduce((m, g) => m + g.exact - PIECE, 0) - PIECE * L.fails.length - (L.residual || 0) + (L.passedOver || 0), 0);
  // ink still unexplained on a line. A scrap beside a redaction bar counts here
  // though the reader forgives it as the bar's own (`frags`): in another font it
  // may be a glyph — courier_2 p1, the regular `>` after a barred name on a bold line
  const open = L => (L.set ? L.fails.length > 0 || L.residual > 0 : !L.fragOnly);
  const loose = L => open(L) || (L.frags?.length ?? 0) > 0;
  // every clean line of `was` is in `now`: the same letters at the same pens and
  // no □ on the row. A line that grew may carry leftover ink the shorter one did
  // not have, a bar's edge beside the text it now reaches (`Cc:` → `Cc: <`)
  const keepsClean = (was, now) => was.every(L => {
    if (!L.set || !L.clean) return true;
    const row = rowOf(L.baseline, L.phy), have = new Set();
    for (const M of now) if (M.set && !M.fails.length && rowOf(M.baseline, M.phy) === row && (M.clean || M.glyphs.length > L.glyphs.length)) for (const g of M.glyphs) have.add(g.ch + '@' + g.pen);
    return L.glyphs.every(g => have.has(g.ch + '@' + g.pen));
  });

  /**
   * readPage(ix, page, opts) → { lines, objects, report }: the page read from a
   * shortlist, at tolerance 0. lines, objects are Engine.readPage's own; a line
   * may carry `ambiguous` (see twins). A letter in another pen than black has `ink`, '#rrggbb', a letter at
   * a bar that could be another one `unproven`. The page object is not changed.
   * opts: { sets(name) → glyph set, quant, without, limits, unions: Map kept
   * between pages so that a pool is put together once, rungs: only these passes
   * (for measuring what each is worth), more() → the index of the second tier or
   * null, called when a row stays open or a letter stands at a bar, inks: false leaves
   * the second look at the pens out, formFields: a pooled read may take a form's value a
   * row or two off its label (Engine.readPage), progress(done, total): called between bands and before
   * every pass; what it throws ends the read }. For the second look's own reads: propose, a loose scan
   * may propose (Engine.readPage), and alsoFonts, set names to try on what stays open.
   *
   * Only bands in which a nominated font has a glyph, and very short ones, are
   * handed to the reader; any other is reported unread, reason UNKNOWN_FONT: no font was identified
   * there, which does not say the library has none. The reader first takes the
   * fonts one by one, then, on the bands still open, their twins (nominate; one
   * that reads more stands beside its font from there on: each version can have
   * a letter the other lacks), the pools, then all of
   * them together in a taller window (taller). A pooled read replaces a band's lines only where it
   * explains more (worthOf) and keeps every clean line: a foreign font in a pool can
   * match a fragment of a glyph (docs/METHOD.md rule 4). Pools first would be a
   * fifth faster and gives the same clean lines, but takes an `I` from the wrong
   * font where two fonts draw it alike.
   */
  async function readPage(ix, page, opts) {
    const t0 = now(), lim = { ...LIMITS, ...opts.limits }, quant = opts.quant || null, without = opts.without?.length ? new Set(opts.without) : null;
    const det = page._det && page._det.gray === page.gray ? page._det : (() => {
      const d = Engine.detectObjects(page);
      return page._det = { gray: page.gray, mask: d.mask, objects: d.objects, bands: Engine.findBands(page, d.mask), quant: null };
    })();
    const bands = det.bands, bandOf = L => { for (let i = 0; i < bands.length; i++) if (L.top < bands[i][1] && L.bot > bands[i][0]) return i; return -1; };
    const union = opts.unions ?? new Map();
    const pooled = list => {
      if (list.length === 1) return opts.sets(list[0]);
      const key = list.join('+'); if (!union.has(key)) union.set(key, Engine.unionSets(list.map(opts.sets)));
      return union.get(key);
    };
    // How far above a line the reader looks is set by the tallest letter of the
    // pool, and rows packed closer than that are sorted out better by a taller
    // window: Arial's `1` in two table rows 9 px apart was read only with a
    // bigger font in the pool. The same fonts, 2 px more to look at.
    const taller = list => { const key = list.join('+') + '^'; if (!union.has(key)) { const u = Engine.unionSets(list.map(opts.sets)); u.maxAsc += 2; union.set(key, u); } return union.get(key); };
    const passes = [], best = new Map(), from = new Map(), seen = bands.map(() => false);
    async function pass(kind, sets, which) {
      const t = now(), only = bands.filter((_, i) => which[i]);
      // (the reader pauses every few bands; a page of fewer never comes to that, so a Stop is seen here)
      if (opts.progress) { opts.progress(0, only.length); await new Promise(r => setTimeout(r, 0)); }
      const formFields = !!opts.formFields && /pools|taller/.test(kind);
      const r = await Engine.readPage({ ...page, _det: { ...det, bands: only, part: true } }, sets, { tol: 0, quant, progress: opts.progress, propose: opts.propose, formFields });
      const by = new Map(); for (const L of r.lines) { const i = bandOf(L); if (!by.has(i)) by.set(i, []); by.get(i).push(L); }
      passes.push({ kind, bands: only.length, ms: now() - t });
      return by;
    }

    // The bands of `ask` a search is to read: those a nominated font has a glyph
    // in (`holds`), and the short ones: where letters touch, their pixels are
    // both letters' and no picture stands whole (`Xxx`, `--`). A few letters cost
    // little to try once; where that reads nothing it is not tried again, because
    // a scrap of 78×8 pixels can cost the reader 3 s a pass.
    function bandsOf(ix, found, fonts, ask) {
      const mine = new Set(fonts.map(f => ix.sets.indexOf(f.set))), rows = new Uint8Array(page.h + 1);
      for (let k = 0; k < found.hits.length; k += 3) {
        const r = found.hits[k];
        let ours = false; for (let o = ix.oFrom[r]; o < ix.oFrom[r + 1] && !ours; o++) ours = mine.has(ix.oSet[o]);
        if (ours) rows.fill(1, found.hits[k + 2], found.hits[k + 2] + ix.rH[r]);
      }
      const holds = bands.map(([a, b], i) => { if (ask[i]) for (let y = a; y < b; y++) if (rows[y]) return true; return false; });
      return { holds, tryOn: bands.map(([a, b], i) => holds[i] || (ask[i] && fonts.length > 0 && (b - a <= 2 || widthOf(page, det.mask, a, b) <= lim.shortBand))) };      // (a row of underscores is two rows high and has no tile)
    }

    // One search's fonts on its bands, pass after pass, each where the ones before left something
    async function climb({ fonts, pools, all, holds, tryOn, tag }) {
      tryOn.forEach((on, i) => { if (on) seen[i] = true; });
      const twins = fonts.flatMap(f => f.twins ?? []), beside = new Map(), withTwin = list => list.flatMap(n => (beside.has(n) ? [n, beside.get(n)] : [n]));
      const rungs = [['one by one', byIndex(fonts).map(f => [f.set])], ['twins', twins.map(n => [n])], ['pools', pools], ['taller window', all.length ? [all] : []]], ran = new Set();
      for (const [kind, plain] of rungs) {
        if (!tryOn.some(Boolean)) break;
        if (!plain.length) continue;
        const lists = kind === 'one by one' || kind === 'twins' ? plain : plain.map(withTwin);
        const same = kind === 'taller window' ? kind : lists.map(l => l.join('+')).sort().join(' ');
        if (opts.rungs && !opts.rungs.includes(kind) || ran.has(same)) continue;
        ran.add(same);
        const by = await pass(tag + kind, lists.map(kind === 'taller window' ? taller : pooled), tryOn);
        for (let i = 0; i < bands.length; i++) {
          if (!tryOn[i]) continue;
          const nowL = by.get(i) ?? [], was = best.get(i);
          if (!was || (worthOf(nowL) > worthOf(was) && keepsClean(was, nowL))) { best.set(i, nowL); from.set(i, tag + kind); }
          tryOn[i] = best.get(i).some(loose) && (holds[i] || best.get(i).some(L => L.set));
        }
        if (kind === 'twins') for (const f of fonts) {
          const won = (f.twins ?? []).map(t => [t, [...from].filter(([i, k]) => k === tag + kind && best.get(i).some(L => L.font === t)).length]).sort((a, b) => b[1] - a[1])[0];
          if (won?.[1]) beside.set(f.set, won[0]);
        }
      }
    }

    /**
     * The rows still open, once more, through other pens (Engine.otherInks): gray words,
     * colour that was taken off, coloured text whose pen the palette hides. Each round
     * reads them with one pen for each ink, the likeliest first, and the last lets a loose
     * scan propose what the redrawn palette step then has to prove. A row's new lines take
     * the place of its old ones only where they explain more and keep every clean line.
     *
     * A PEN HAS TO BE PROVEN. With the pen free, a dot or a dash fits some gray by
     * itself; a word does not. A pen counts once lines certified with it hold `penProof`
     * letters of three kinds, anywhere on the page. A row with less is read with a pen
     * proven elsewhere, or stays open.
     */
    async function otherLook() {
      const old = bands.map((_, i) => linesOf(i)), look = Engine.otherInks(page, det, quant, bands.filter((_, i) => old[i].some(open)), old.flat());
      if (!look) return null;
      const t = now(), key = C => C.join(), rows = look.bands.map(([top, bot], k) => ({ top, bot, k, inks: look.groups.map((g, j) => ({ g, j })).filter(x => x.g.band === k), won: null }))
        .filter(r => r.inks.length).sort((a, b) => a.top - b.top);
      // (the bands a row takes the place of: their old lines go when it is taken)
      for (const r of rows) r.bands = bands.map((_, i) => i).filter(i => bands[i][0] < r.bot && bands[i][1] > r.top && old[i].some(open));
      for (const r of rows) for (const x of r.inks) x.tried = new Set();
      const proof = new Map(), certified = R => R.some(L => L.set) && !R.some(open), exact = R => R.some(L => L.set) && !R.some(L => open(L) && !L.passedOver);
      // The pen of a letter is that of most of its dark pixels: the tinted edge of a black letter makes a `pale` group too,
      // and 112 black letters had proven the gray 84,84,84 (EFTA01140206). -1: of no pen looked at here, so black, or read before
      const groupAt = new Map(); for (const r of rows) for (const x of r.inks) for (const i of x.g.px) groupAt.set(i, x.j);
      const penOf = (L, g) => {
        const votes = new Map(); inkOf(library(), page.w, L, g, (i, p) => { if (p < 128) { const j = groupAt.get(i) ?? -1; votes.set(j, (votes.get(j) ?? 0) + 1); } });
        return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? -1;
      };
      const letters = (r, x) => r.won.lines.flatMap(L => (L.set && (L.clean || L.passedOver) ? L.glyphs.filter(g => g.exact >= PARAMS.smallInk && penOf(L, g) === x.j) : []));
      // An ink that no letter has for its pen needs no proof, if the pens of the letters give each of its pixels, or the
      // redrawn palette step does (L.redrawn): black letters some of whose grays wear a tint, neutral edges of coloured ones
      const noPen = (r, x) => r.won.lines.every(L => !L.set || L.glyphs.every(g => {
        const j = penOf(L, g), C = j < 0 ? look.black : r.inks.find(q => q.j === j)?.pen; let ok = j !== x.j && !!C;
        if (ok) inkOf(library(), page.w, L, g, (i, p) => { if (ok && groupAt.get(i) === x.j && !L.redrawn?.has(i) && !look.gives(C, i, p)) ok = false; });
        return ok;
      }));
      const isProven = (x, C) => (proof.get(key(C))?.n ?? 0) >= lim.penProof && proof.get(key(C)).kinds.size >= 3;
      const stands = r => r.inks.every(x => x.g.own.has(key(x.pen)) || isProven(x, x.pen) || noPen(r, x));
      const sure = r => certified(r.won?.lines ?? []) && stands(r);
      const count = () => { proof.clear(); for (const r of rows) if (r.won) for (const x of r.inks) { const p = proof.get(key(x.pen)) ?? { n: 0, kinds: new Set(), pen: x.pen }; for (const g of letters(r, x)) { p.n++; p.kinds.add(g.ch); } proof.set(key(x.pen), p); } };
      const fontsSeen = new Map(); let reads = 0;
      // (such a line is open, but its letters are exact in their pen all the same: they go on proving it)
      const passedOver = (L, all) => { const rims = [], n = uncovered(library(), page, L, all, look.mask, rims); if (rims.length) L.frags = [...new Set([...L.frags ?? [], ...rims])].sort((a, b) => a - b); if (n >= 0.8) { L.passedOver = Math.ceil(n); L.residual += L.passedOver; L.clean = false; } };
      const round = async (todo, propose) => {
        const pick = look.groups.map(() => null);
        for (const r of todo) for (const x of r.inks) pick[x.j] = x.next;
        const p = look.page(pick);
        p._det.bands = look.bands.filter((_, k) => todo.some(r => r.k === k));
        const got = await readPage(ix, p, { ...opts, inks: false, propose, alsoFonts: propose ? nom.fonts.filter(f => !f.mark).slice(0, 2).map(f => f.set) : [] });
        reads++;
        for (const f of got.report.fonts) fontsSeen.set(f.set, (fontsSeen.get(f.set) ?? 0) + f.evidence);
        for (const r of todo) {
          const lines = got.lines.filter(L => (L.set ? L.baseline - 4 : L.top) < r.bot && (L.set ? L.baseline : L.bot) > r.top && L.top < r.bot && L.bot > r.top);
          const others = [...old.flatMap((R, i) => (r.bands.includes(i) ? [] : R)), ...rows.flatMap(q => (q === r ? [] : q.won?.lines ?? [])), ...got.lines];
          for (const L of lines) {
            const its = new Set(L.glyphs.map(g => penOf(L, g)));
            L.inks = [...new Set(r.inks.filter(x => !L.set || its.has(x.j)).map(x => key(x.next)))]; L.rowInks = r.inks.map(x => key(x.next));
            if (L.set && L.clean) passedOver(L, others);
          }
          for (const L of lines) { L.redrawn = new Set((L.moved ?? []).map(m => m[1] * page.w + m[0])); L.moved = leaned(p, L); }
          const w = worthOf(lines);
          if (!r.won || certified(lines) || w > r.won.worth) { r.won = { lines, worth: certified(lines) ? Infinity : w, loose: propose }; for (const x of r.inks) x.pen = x.next; }
          // an ink all of whose columns are letters without a □ has its pen; the others try another
          for (const x of r.inks) x.right = lines.some(L => L.set) && lines.every(L => !L.set || !L.fails.some(c => x.g.on(c) || x.g.on(c + 1))) && lines.some(L => L.set && L.glyphs.some(g => x.g.on(Math.floor(g.pen + g.adv / 2)))) && !lines.some(L => !L.set && !L.fragOnly);
        }
        count();
      };
      // the pixels of a line that stand for other bytes than the page's own (as settleLine's `moved`)
      const leaned = (p, L) => {
        const out = [...L.moved ?? []], have = new Set(out.map(m => m[1] * page.w + m[0]));
        for (let y = L.y0 ?? 0; y < (L.y1 ?? 0); y++) for (let x = L.xFrom, i = y * page.w + x; x < L.xTo; x++, i++)
          if (p.converted[i] && (!det.mask[i] || det.mask[i] === 4) && p.gray[i] !== 255 && !have.has(i) && (!page.converted?.[i] || page.bandLo[i] !== p.bandLo[i] || page.bandHi[i] !== p.bandHi[i])) out.push([x, y, Math.min(p.bandLo[i], p.bandHi[i]), Math.max(p.bandLo[i], p.bandHi[i])]);
        return out;
      };
      // the pens other rows have proven that this ink could be of, the best proven first
      const proven = x => [...proof.values()].filter(p => p.n >= lim.penProof && p.kinds.size >= 3).sort((a, b) => b.n - a.n).map(p => p.pen).filter(C => x.g.can(C));
      const right = x => x.right && (x.g.own.has(key(x.pen)) || isProven(x, x.pen));
      const next = r => {
        let news = 0;                                      // 1: a pen not tried yet, 2: one another row has proven
        for (const x of r.inks) {
          const other = proven(x).filter(C => !x.tried.has(key(C)));
          const C = right(x) ? x.pen : other[0] ?? x.g.pens.find(C => !x.tried.has(key(C)));
          x.next = C ?? x.pen ?? x.g.pens[0];
          if (!x.tried.has(key(x.next))) { x.tried.add(key(x.next)); news = Math.max(news, C && C === other[0] ? 2 : 1); }
        }
        return news;
      };
      // Which rows are worth a look, measured on 4,961 of them: those of a word that shows its pen, 1,371 of 2,658
      // came out whole; of the others, most of them scans, 43 of 2,303, all but 3 beside letters. So they
      // wait until a pen is proven on the page (a page with few rows is asked at once). A second pen brought 76 rows more, a third 3:
      // that one is for a pen proven meanwhile.
      const anyProven = () => [...proof.values()].some(p => p.n >= lim.penProof && p.kinds.size >= 3);
      for (let n = 0; n <= lim.penRounds + 1; n++) {
        const todo = rows.filter(r => !sure(r) && (rows.length <= 4 || r.inks.every(x => x.g.shown) || anyProven()) && next(r) > ((r.looks ?? 0) < lim.penRounds + (r.inks.some(x => x.g.byBlack) ? 1 : 0) ? 0 : 1));
        if (!todo.length) break;
        for (const r of todo) r.looks = (r.looks ?? 0) + 1;
        await round(todo, false);
      }
      // the loose look: with the pens that read most, and once more where it has proven one since.
      // For coloured rows, and gray ones that read but for a sign in five: a gray is moved by one
      // level at most, and with more □ than that the font is another
      // (a row that reads but for a few signs is asked a third time, through the next pen: the one the strict scan
      // read most with is not always the one the redrawing proves)
      for (let n = 0; quant && n < 3; n++) {
        const todo = rows.filter(r => {
          if (!r.won || (n ? sure(r) : certified(r.won.lines)) || !(r.inks.some(x => x.g.kind !== 'gray') || r.won.lines.reduce((n, L) => n + (L.set ? L.glyphs.length - 4 * L.fails.length : -8), 0) > 0)) return false;
          // first the pens that read most; then, for a row that reads but for a few signs, the next choice of pens not tried
          const near = n > 0 && r.won.lines.some(L => L.set) && r.won.lines.every(L => !L.set || L.glyphs.length > L.fails.length);
          const lists = r.inks.map(x => (right(x) && (!near || r.inks.length > 1) ? [x.pen]
            : [...proven(x).slice(0, 1), x.pen, ...(near ? [...r.inks.map(q => q.pen).filter(C => x.g.can(C)), ...x.g.pens.slice(0, 3)] : [])].filter((C, i, A) => A.findIndex(D => key(D) === key(C)) === i)));
          let all = [[]]; for (const l of lists.slice(0, 4)) all = all.flatMap(a => l.map((C, i) => [...a, [C, i]]));
          const next = all.sort((a, b) => a.reduce((m, q) => m + q[1], 0) - b.reduce((m, q) => m + q[1], 0)).find((a, i) => (near || !i) && !(r.loosely ??= []).includes(a.map(q => key(q[0])).join(' ')));
          if (!next) return false;
          r.inks.forEach((x, k) => { x.next = next[k]?.[0] ?? lists[k][0]; });
          return r.loosely.push(next.map(q => key(q[0])).join(' '));
        });
        if (!todo.length) break;
        await round(todo, true);
      }
      // what is taken: whole and proven, or more than was read before
      const taken = [];
      for (const r of rows) {
        if (!r.won) continue;
        const mine = r.bands, was = mine.flatMap(i => old[i]);
        const whole = certified(r.won.lines);
        // (nor does a clean line of a row with others open stand on a pen nobody has proven)
        if (!whole && !stands(r) && r.won.lines.some(L => L.set && L.clean)) continue;
        if (whole ? !sure(r) || !keepsClean(was, r.won.lines) : !(r.won.lines.some(L => L.set) && worthOf(r.won.lines) > worthOf(was) && keepsClean(was, r.won.lines))) continue;
        for (const i of mine) old[i] = whole ? [] : notMet(old[i], r.won.lines);
        taken.push(r);
      }
      const lines = old.flat();
      for (const r of taken) for (const L of r.won.lines) { const at = lines.findIndex(M => M.top > L.top); lines.splice(at < 0 ? lines.length : at, 0, L); }
      // the last word on every line: against the text as it leaves here
      for (const L of lines) if (L.set && L.inks && L.clean) passedOver(L, lines);
      return { lines, rows: rows.length, taken: taken.length, whole: taken.filter(r => certified(r.won.lines)).length, reads, ms: now() - t,
        by: taken.map(r => ({ top: r.top, bot: r.bot, whole: certified(r.won.lines), loose: r.won.loose, inks: r.inks.map(x => [x.g.kind, key(x.pen)]) })), fonts: [...fontsSeen].sort((a, b) => b[1] - a[1]).map(f => f[0]),
        pens: [...proof.values()].map(p => [key(p.pen), p.n, p.kinds.size]) };
    }

    // ---- the first tier: every row, the fonts that have read documents ----
    const t1 = now(), found = scan(ix, page, { quant, mask: det.mask, limits: lim }), t2 = now();
    const nom = nominate(ix, found, page, { mask: det.mask, without: opts.without, limits: lim });
    const pools = poolsOf(nom.fonts), t3 = now();
    await climb({ fonts: nom.fonts, pools, all: byIndex(nom.fonts).map(f => f.set), tag: '', ...bandsOf(ix, found, nom.fonts, bands.map(() => true)) });

    // ---- the second tier: the rows still open, stock faces at many sizes ----
    // Asked second and only there, so that a page the first tier reads costs
    // nothing more, and so that a neighbouring size never competes for a row
    // that is read. Its fonts are nominated by ink the first tier's do not
    // explain, and pooled with those of the first that stand on the same row.
    const t4 = now(), tiers = [ix], isOpen = bands.map(([top, bot], i) => (best.has(i) ? best.get(i).some(open) : (u => !!u && !u.fragOnly)(unreadBand(page, det, top, bot))));
    let second = null;
    const library = () => { if (tiers.length < 2) { const more = opts.more?.(); if (more) tiers.push(more); } return tiers; };
    if (opts.more && isOpen.some(Boolean) && found.levels >= lim.minLevels && library()[1]) {
      const more = tiers[1], mask = new Uint8Array(det.mask.length).fill(1);
      bands.forEach(([a, b], i) => { if (isOpen[i]) mask.set(det.mask.subarray(a * page.w, b * page.w), a * page.w); });
      const f2 = scan(more, page, { quant, mask, limits: lim, inks: found.inks });
      const n2 = nominate(more, f2, page, { mask, without: opts.without, limits: { ...lim, maxSets: Math.max(0, lim.maxSets - nom.fonts.length) }, cover: nom.cover });
      for (const f of n2.fonts) { f.index += ix.sets.length; f.tier = 2; }
      const own = new Set(n2.fonts.map(f => f.set)), mixed = poolsOf([...nom.fonts, ...n2.fonts]).filter(p => p.some(n => own.has(n)));
      const all = byIndex([...nom.fonts, ...n2.fonts]).map(f => f.set).filter(n => mixed.some(p => p.includes(n)));
      const t = now();
      if (n2.fonts.length) await climb({ fonts: n2.fonts, pools: mixed, all, tag: 'sizes: ', ...bandsOf(more, f2, n2.fonts, isOpen) });
      second = { found: f2, nom: n2, bands: isOpen.filter(Boolean).length, readMs: now() - t };
    }
    const fonts = [...nom.fonts, ...second?.nom.fonts ?? []];
    // fonts the caller knows from the rest of the page (otherLook), where none of the row's own letters named one
    const more = (opts.alsoFonts ?? []).filter(n => !fonts.some(f => f.set === n));
    if (more.length) {
      const left = bands.map((_, i) => !best.has(i) || !best.get(i).some(L => L.set));      // (rows with letters have shown their font)
      if (left.some(Boolean)) await climb({ fonts: more.map(n => ({ set: n, index: ix.sets.indexOf(n), rows: new Map() })), pools: [], all: [], tag: 'page: ', holds: left.slice(), tryOn: left });
    }

    // A row of underscores and the line it stands on. `_` is drawn two rows under the baseline: where no other letter hangs down, a row
    // of paper makes a band of its own of it. Read alone, the two `_` of `Je_Travel_Instructions.docx` came out once more as a line, and
    // `_____/` or `> _____` as two. So the two bands are read again as one, with the fonts that read them, and that read takes their
    // place if it has every letter of both, none more but a `_`, and nothing open
    // (Read alone a `_` can be a `–` as well, seven rows further down: the one behind a Courier link was certified as that. On the rows of a `_` it is asked as one)
    const DASH = /^[-_–—]$/;
    for (let j = 1; j < bands.length; j++) {
      const i = j - 1, low = best.get(j) ?? [], up = best.get(i) ?? [], was = [...up, ...low];
      if (bands[j][1] - bands[j][0] > 4 || bands[j][0] - bands[i][1] > 8 || !low.some(L => !L.fragOnly) || low.some(L => L.set && L.glyphs.some(g => !DASH.test(g.ch))) || !up.some(M => M.set && bands[j][0] >= M.baseline && bands[j][0] - M.baseline <= 5)) continue;
      const names = [...new Set(was.flatMap(L => (L.set?.parts ?? (L.set ? [L.set] : [])).map(q => q.name)))], own = R => R.filter(L => L.set).flatMap(L => L.glyphs.map(g => ({ y: L.baseline, ch: g.ch, pen: g.pen })));
      const { lines: now } = await Engine.readPage({ ...page, _det: { ...det, bands: [[bands[i][0], bands[j][1]]], part: true } }, [pooled(names)], { tol: 0, quant, progress: opts.progress, propose: opts.propose });
      const all = !was.some(open), had = own(was.filter(L => L.set && L.clean)), got = own(now), dashes = new Set(low.flatMap(L => (L.set ? L.glyphs.filter(g => g.ch !== '_').map(g => g.pen) : [])));
      const like = p => p.ch !== '_' && DASH.test(p.ch) && dashes.has(p.pen) && p.y > bands[i][1], has = (R, p) => R.some(q => (p.ch === q.ch && p.pen === q.pen && Math.abs(p.y - q.y) <= 1) || ((like(p) ? q.ch === '_' : like(q) && p.ch === '_') && Math.abs(p.pen - q.pen) < 6));
      if (!now.some(L => L.set) || now.some(open) || !had.every(p => has(got, p)) || (all && (now.length >= was.length || !got.every(p => p.ch === '_' || has(had, p))))) continue;
      best.set(i, now); best.set(j, []); from.set(i, 'with its underscores');
    }

    /**
     * The last □ or two of a row: once more, with every font of its size that has a sign for the □ (fontsAt). The italic full
     * stop of an upright line has 4 pixels of ink, too few to name a font by (EFTA00463249 p6), and of two versions of Times
     * the one found by its letters lacks the `<` that the other has (EFTA00527055 p1). The app's ladder reads with all fonts of a size
     * in one pool; that took up to 5 s for such a row. Taken only if the row is whole then.
     */
    async function readWhole() {
      const all = tiers.flatMap(x => x.sets), sum = (R, f) => R.reduce((n, L) => n + f(L), 0);
      for (let i = 0; i < bands.length; i++) {
        const was = best.get(i) ?? [], marks = sum(was, L => (L.set ? L.fails.length : L.fragOnly ? 0 : 9));
        if (!marks || marks > 2 || sum(was, L => L.glyphs.length) < 6 * marks) continue;
        const asked = was.flatMap(L => (L.set ? L.fails.map(c => fontsAt(tiers, page, det.mask, found.accept, L, L.failPix?.get(c) ?? [], without)) : []));
        if (!asked.every(names => names.size)) continue;             // no font has it
        const names = new Set([...asked.flatMap(names => [...names]), ...was.flatMap(L => (L.set ? L.glyphs.map(g => g.src ?? L.font) : []))]);
        const now = [...(await pass('last signs', [pooled(all.filter(n => names.has(n)))], bands.map((_, k) => k === i))).values()].flat();
        if (!now.some(L => L.set) || now.some(open) || !keepsClean(was, now)) continue;
        best.set(i, now); from.set(i, 'last signs');
        for (const L of now) if (L.set) for (const g of L.glyphs) { const n = g.src ?? L.font; if (!fonts.some(f => f.set === n)) fonts.push({ set: n, index: all.indexOf(n), evidence: 0, hits: 1, rows: new Map([[i, 1]]), mark: true }); }
      }
    }
    if (!opts.rungs) await readWhole();

    // Letters with ink under a redaction bar: one that another character could
    // be just as well is no reading. More than half hidden (`clip`), it was only
    // accepted for being the one character of a small pool that fits: it goes,
    // and what shows of it is the bar's own residue (`frags`). Half or more of
    // it visible, it stays, and the line says what else it could be. The whole
    // library is asked, the second tier too, whatever fonts read the page.
    let refused = 0, unsure = 0, unproven = 0;
    const barred = det.objects.some(o => o.type === 'box'), tBars = now();
    for (const L of [...best.values()].flat()) {
      const gone = new Set();
      for (const g of barred ? L.glyphs : []) {
        if (!g.clip && !underBar(tiers, det.mask, page.w, L, g)) continue;
        const also = rivalsAtBar(library(), page, det.mask, found.accept, L, g, without);
        // Count thin evidence only on characters that survive this check.
        if (!also) { if (g.unproven) unproven++; continue; }
        // (`unproven`, as the reader marks a letter of which next to nothing shows: nothing is measured from it)
        if (g.clip) gone.add(g); else { (L.ambiguous ??= []).push({ pen: g.pen, ch: g.ch, also }); g.unproven = true; unsure++; }
      }
      if (!gone.size) continue;
      refused += gone.size;
      // (`tips`: the columns [from, to) where it shows. The hidden text reaches out to there, so nothing beside the bar may be measured as if it ended at the black)
      for (const g of gone) {
        let from = page.w, to = 0;
        inkOf(tiers, page.w, L, g, i => { if ((det.mask[i] && det.mask[i] !== 4) || page.gray[i] > 244) return; const x = i % page.w; from = Math.min(from, x); to = Math.max(to, x + 1); });
        if (to) (L.tips ??= []).push([from, to]);
      }
      L.glyphs = L.glyphs.filter(g => !gone.has(g)); L.frags = [...L.frags ?? [], ...[...gone].map(g => Math.floor(g.pen))];
      if (!L.glyphs.length && !L.fails.length && !L.residual) { L.fragOnly = true; L.set = null; }   // no letter left: the bar's residue, no line
    }
    const t5 = now();
    const linesOf = i => { if (seen[i]) return best.get(i) ?? []; const u = unreadBand(page, det, bands[i][0], bands[i][1]); return u ? [u] : []; };
    let read = bands.flatMap((_, i) => linesOf(i)); const regions = [];
    const inks = opts.inks === false || found.levels < lim.minLevels ? null : await otherLook();
    if (inks) read = inks.lines;
    // (…and where they stay two lines, what other lines on its baseline hold letter for letter is no line of its own)
    read = read.filter(L => !(L.set && L.clean && L.glyphs.length && L.glyphs.every(g => g.ch === '_') && L.glyphs.every(g => read.some(M => M !== L && M.set && M.baseline === L.baseline
      && M.glyphs.some(q => q.ch !== '_') && M.glyphs.some(q => q.ch === g.ch && Math.abs(q.pen - g.pen) < 0.5)))));
    if (!page._det?.part) { onceSaid(page, det.mask, read); Engine.crossed(page, det.mask, read, quant); }
    const t6 = now();
    // (colour no pen explains is an open row too, and so is what the account of all ink leaves)
    const said = Engine.withWiped(read, Engine.wipedRows(page, det, read)), lines = page._det?.part ? said : Engine.withAccount(page, said, det.objects);
    const shortlist = fonts.flatMap(f => [f.set, ...lines.some(L => f.twins?.includes(L.font) || L.glyphs.some(g => f.twins?.includes(g.src))) ? f.twins : []]).map(opts.sets);
    const mixed = shortlist.length ? twins(shortlist, quant) : null;
    // a search cut short proves nothing about a row nobody read: neither that the font is unknown nor that none reads it
    const cut = nom.cut + (second?.nom.cut ?? 0), limited = found.exhausted || !!second?.found.exhausted || cut > 0;
    for (const L of lines) {
      if (L.set && mixed && !L.inks) markAmbiguous(L, mixed, quant);      // (a line of the second look has its marks from that read)
      if (open(L)) regions.push({ top: L.top, bot: L.bot, baseline: L.baseline ?? null, marks: L.fails.length,
        reason: L.set ? 'UNEXPLAINED_INK' : L.wiped ? 'UNKNOWN_COLOUR' : L.unsaid ? 'UNEXPLAINED_INK' : limited ? 'BUDGET_EXHAUSTED' : seen[bandOf(L)] ? 'NO_FONT_READS_IT' : 'UNKNOWN_FONT' });
      // (the letters of a line of the second look have their pens from that read; black is no other pen)
      if (!L.inks) nameInks(tiers, page, det.mask, L);
      else if (!(L.inks = L.inks.filter(c => c !== '0,0,0')).length) delete L.inks;
    }
    const t7 = now(), cardOf = f => ({ set: f.set, evidence: f.evidence, hits: f.hits, rows: f.rows.size, ...(f.tier ? { tier: f.tier } : {}), ...(f.twins ? { twins: f.twins } : {}), ...(f.mark ? { mark: true } : {}) });
    return { lines, objects: det.objects, report: {
      search: limited ? 'BUDGET_EXHAUSTED' : 'SHORTLIST',
      levels: found.levels, pens: found.pens ?? 0, probes: found.probes, checks: found.checks + (second?.found.checks ?? 0), hits: found.hits.length / 3, common: found.common,
      fonts: fonts.map(cardOf), offered: nom.offered + (second?.nom.offered ?? 0), cut, pools,
      second: second && { bands: second.bands, fonts: second.nom.fonts.length, checks: second.found.checks, hits: second.found.hits.length / 3 },
      bands: bands.length, bandsRead: seen.filter(Boolean).length, refusedUnderBars: refused, ambiguousUnderBars: unsure,
      unprovenUnderBars: unproven, passes, regions,
      won: [...from.values()].reduce((m, k) => ({ ...m, [k]: (m[k] ?? 0) + 1 }), {}),
      ms: { objects: t1 - t0, project: found.projectMs, scan: found.scanMs, nominate: t3 - t2, read: t4 - t3,
        ...(second ? { sizesProject: second.found.projectMs, sizes: tBars - t4 - second.found.projectMs - second.readMs, sizesRead: second.readMs } : {}), bars: t5 - tBars, inks: t6 - t5, twins: t7 - t6, total: t7 - t0 },
      ...(inks ? { inks: { rows: inks.rows, taken: inks.taken, whole: inks.whole, reads: inks.reads, by: inks.by, ms: Math.round(inks.ms), pens: inks.pens, fonts: inks.fonts } } : {}) } };
  }

  const widthOf = (page, mask, top, bot) => { let x0 = page.w, x1 = -1; for (let y = top; y < bot; y++) for (let x = 0, i = y * page.w; x < page.w; x++, i++) if (page.gray[i] < 255 && !mask[i]) { if (x < x0) x0 = x; if (x > x1) x1 = x; } return x1 - x0 + 1; };

  // a band handed to nobody, as the reader reports one it could not read; null for dust and box spill
  function unreadBand(page, det, top, bot) {
    let x0 = page.w, x1 = -1, ink = 0, colour = 0;
    for (let y = top; y < bot; y++) for (let x = 0, i = y * page.w; x < page.w; x++, i++) if (page.gray[i] < 255 && !det.mask[i]) { ink++; if (page.converted?.[i]) colour++; if (x < x0) x0 = x; if (x > x1) x1 = x; }
    if (!ink || (ink <= 12 && (ink <= 2 || (x1 - x0 + 1) * (bot - top) >= 20 * ink))) return null;
    const spill = det.objects.some(o => o.type === 'box' && x0 >= o.x0 - 2 && x1 < o.x1 + 2 && top >= o.y0 - 3 && bot <= o.y1 + 3);
    return { top, bot, baseline: null, glyphs: [], fails: spill ? [] : [x0], fragOnly: spill, colour: colour * 2 >= ink, residual: 0,
      boxes: det.objects.filter(o => o.type === 'box' && o.y0 < bot && o.y1 > top).map(o => [o.x0 - 2, o.x1 + 2]), objects: [], set: null };
  }

  // ---------------------------------------------------- letters at a bar ----
  const pictureOf = (ix, set, ch, ph) => {
    const key = (s, cp, q) => (s * 16 + q) * 0x110000 + cp;
    if (!ix._pictures) { ix._pictures = new Map(); for (let r = 0; r < ix.rAt.length; r++) for (let o = ix.oFrom[r]; o < ix.oFrom[r + 1]; o++) ix._pictures.set(key(ix.oSet[o], ix.oCp[o], ix.oPh[o]), [r, o]); }
    return ix._pictures.get(key(set, ch.codePointAt(0), ph));
  };
  // One size, whichever tier says it: 13.33 px and 853/64 px draw the same letters
  const sizeKey = px => Math.trunc(px * 64 + 1e-6);
  // the pictures of one size, each with one of its owners: [picture, owner, picture, owner, …]
  const ofSize = (ix, size) => {
    ix._ofSize ??= new Map();
    if (!ix._ofSize.has(size)) { const own = ix.sizeOf.map(px => sizeKey(px) === size), l = []; for (let r = 0; r < ix.rAt.length; r++) for (let o = ix.oFrom[r]; o < ix.oFrom[r + 1]; o++) if (own[ix.oSet[o]]) l.push(r, o); ix._ofSize.set(size, Uint32Array.from(l)); }
    return ix._ofSize.get(size);
  };
  const pixels = (ix, r, x0, y0, w, f) => { for (let y = 0, o = ix.rAt[r]; y < ix.rH[r]; y++) for (let x = 0; x < ix.rW[r]; x++, o++) if (ix.buf[o] !== 255 && f((y0 + y) * w + x0 + x, ix.buf[o]) === false) return false; return true; };
  // f(page index, byte) for every ink pixel of a glyph the reader placed; false where no tier has its picture
  const inkOf = (tiers, w, L, g, f) => {
    const name = g.src ?? L.font, ix = tiers.find(x => x.sets.includes(name)), pen = Math.floor(g.pen);
    const p = ix && pictureOf(ix, ix.sets.indexOf(name), g.ch, Math.round((g.pen - pen) * 4) | (L.phy ? 4 : 0));
    if (p) pixels(ix, p[0], pen + ix.oDx[p[1]], L.baseline + ix.oDy[p[1]], w, f);
    return !!p;
  };
  /**
   * nameInks(tiers, page, mask, L): every letter of `L` that is not black gets its pen as `ink`, '#rrggbb'.
   * A letter's pen is that of most of its dark pixels (a dash can have none: then of all) that no bar covers.
   * Where the page does not say which pen a coloured pixel is of (one of more than 256 colours), the pen is the
   * colour of a pixel the letter covers fully, and a letter too thin to have one is of its neighbour's pen.
   */
  function nameInks(tiers, page, mask, L) {
    if (!L.set || !page.converted) return;
    const NONE = 0, UNSAID = -1, { rgb, pens } = page, hex = C => '#' + C.map(v => v.toString(16).padStart(2, '0')).join('');
    const unsaid = [];
    for (const g of L.glyphs) {
      const votes = new Map(); let full = -1;
      for (const dark of [128, 255]) if (!votes.size) inkOf(tiers, page.w, L, g, (i, p) => {
        if (p >= dark || mask[i] === 2) return;
        const pen = page.converted[i] ? page.penAt?.[i] || UNSAID : NONE;
        votes.set(pen, (votes.get(pen) ?? 0) + 1);
        if (p === 0 && pen === UNSAID) full = i;
      });
      const pen = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? NONE;
      if (pen === UNSAID) { if (full >= 0 && rgb) g.ink = hex([...rgb.subarray(3 * full, 3 * full + 3)]); unsaid.push(g); }
      else if (pen !== NONE && pens[pen - 1].slice(0, 3).some(v => v > 0)) g.ink = hex(pens[pen - 1].slice(0, 3));
    }
    for (const list of [unsaid, [...unsaid].reverse()]) list.forEach((g, k) => { if (!g.ink && list[k - 1]?.ink) g.ink = list[k - 1].ink; });
  }
  /**
   * uncovered(tiers, page, L, all, mask, rims) → NOTHING PASSED OVER: how much ink of the page's own colours lies on the rows of line
   * `L`, between its letters or up to 12 px beside them, on which no letter of the lines `all` lies, in pixels of the line's palest pen.
   *
   * The reader forgives what it takes for a rule's crumbs or for dust, and `…@gmailcom` was clean with the dot in the underline's
   * pad (2026-12-28). So: only what an object covers is no ink. `mask` has to say that and nothing else — no debris in it (Engine.otherInks) — and `all`
   * is the text as it will stand, not an earlier reading of the same row: that one had the very letter this one lacks (2026-12-29).
   * Not counted: what is almost white, which the palette step does; what another line of the row has as a □ (`Non` beside `-stop`); what the line names as the rest of a bar or a table's line (frags); a coloured
   * line of a table or frame, taken off the page too, that runs on above and below the letters. `rims` gets the columns of what only lies against a bar.
   */
  const uncovered = (tiers, page, L, all, mask, rims) => {
    const { w, h, rgb } = page, inkAt = rgb ? i => 255 - Math.min(rgb[3 * i], rgb[3 * i + 1], rgb[3 * i + 2]) : i => 255 - page.gray[i];
    const full = Math.min(255, ...(L.rowInks ?? L.inks ?? []).map(c => Math.max(24, 255 - Math.min(...c.split(',').map(Number))))), least = Math.max(11, 0.08 * full);
    // (where a bar begins within these 12 px, on to its other side: the comma of `Dear ███,` shows two columns there, EFTA00359627)
    const past = (x, d) => { const y = Math.max(0, L.baseline - 4) * w, bar = q => q >= 0 && q < w && mask[y + q] === 2; let q = x; if (!bar(q)) for (let k = 1; k <= 12; k++) if (bar(x - k * d)) { q = x - k * d; break; } if (!bar(q)) return x; while (bar(q)) q += d; return d > 0 ? Math.max(x, Math.min(w, q + 3)) : Math.min(x, Math.max(0, q - 2)); };
    const last = L.glyphs[L.glyphs.length - 1], from = past(Math.max(0, Math.floor(L.glyphs[0].pen) - 12), -1), to = past(Math.min(w, Math.ceil(last.pen + last.adv) + 12), 1), on = new Set(), bare = new Set(); let sum = 0, top = L.baseline;
    for (const M of all) if (M.set && Math.abs(M.baseline - L.baseline) < 40) for (const g of M.glyphs) inkOf(tiers, w, M, g, i => { on.add(i); if (M === L) top = Math.min(top, Math.floor(i / w)); });
    for (const M of all) if (M !== L) for (const c of M.fails) for (const k of M.failPix?.get(c) ?? []) on.add((k & 0xffff) * w + (k >> 16));      // (another line's □: said already)
    const runsOn = x => { if (!page.whitened) return false; for (let y = Math.max(0, L.baseline - 13); y < Math.min(h, L.baseline + 5); y++) if (!page.whitened[y * w + x]) return false; return true; };
    top = Math.max(0, Math.min(top, L.baseline - 9));      // (a line of low signs reaches up as far as a small letter: the dot of a `;` alone)
    for (let y = top; y < L.baseline; y++) for (let x = from, i = y * w + x; x < to; x++, i++)              // (above its highest letter begins the line before)
      if ((!mask[i] || mask[i] === 4) && inkAt(i) > least && !on.has(i) && !L.frags?.some(f => x >= f - 1 && x <= f + 3) && !runsOn(x)) bare.add(i);
    // piece by piece: one that lies against a bar with all its dark pixels is the rim of what the bar hides
    // (LAWS §8), and marked as such: the first column of a digit after `Phone:` (EFTA00954345)
    for (const s of bare) {
      const px = [s]; bare.delete(s);
      for (let k = 0; k < px.length; k++) for (let dy = -w; dy <= w; dy += w) for (let dx = -1; dx <= 1; dx++) if (bare.delete(px[k] + dy + dx)) px.push(px[k] + dy + dx);
      const atBar = i => { for (let dy = -w; dy <= w; dy += w) for (let dx = -1; dx <= 1; dx++) if (mask[i + dy + dx] === 2) return true; return false; };
      const dark = Math.max(...px.map(inkAt));
      if (px.every(i => inkAt(i) < 0.25 * dark || atBar(i))) rims?.push(Math.min(...px.map(i => i % w)));
      else for (const i of px) sum += inkAt(i) / full;
    }
    return sum;
  };
  // Of a band's old lines those with letters that a new reading of part of it does not meet: another column, on its own
  // baseline. They stay: `4 photos` and `View Profile` were read, and gone with the row beside them (EFTA00701921)
  const notMet = (was, now) => {
    const end = L => L.glyphs[L.glyphs.length - 1].pen;
    return was.filter(L => L.set && L.glyphs.length && !now.some(M => M.set && M.glyphs.length && Math.abs(M.baseline - L.baseline) < 8 && M.glyphs[0].pen <= end(L) + 4 && end(M) + 4 >= L.glyphs[0].pen));
  };
  const underBar = (tiers, mask, w, L, g) => { let under = false; inkOf(tiers, w, L, g, i => { if (mask[i] === 2) under = true; }); return under; };
  /**
   * rivalsAtBar(…) → the other characters that glyph `g` of line `L` could be,
   * for all its visible pixels say; null where there is none, or none of its
   * ink is under a bar. Asked is every picture of that size in the index — or in
   * all of a list of indexes, the tiers of a library — but those of the sets
   * named in `without`, at every column of the row and in both of its
   * phases (rowOf). A rival must be exact on every pixel that shows the letter
   * and nothing else, and may show no ink the page lacks. Pixels under the bar,
   * its edge included, and pixels a neighbour's ink reaches say nothing for or
   * against it. [] = nothing visible is the letter's own: anything fits.
   * Not asked: other sizes, and two characters side by side.
   */
  function rivalsAtBar(ixs, page, mask, accept, L, g, without = null) {
    const tiers = [].concat(ixs), { w } = page, row = rowOf(L.baseline, L.phy), name = g.src ?? L.font, home = tiers.find(x => x.sets.includes(name));
    const hidden = (i, p) => mask[i] && (mask[i] !== 4 || !accept(i, p));
    let barred = false; const near = new Set(), own = new Set();
    if (!inkOf(tiers, w, L, g, i => { if (mask[i] === 2) barred = true; })) return g.clip ? [] : null;
    if (!barred) return null;
    for (const q of L.glyphs) if (q !== g && Math.abs(q.pen - g.pen) < 40) inkOf(tiers, w, L, q, i => { near.add(i); });
    inkOf(tiers, w, L, g, (i, p) => { if (!hidden(i, p) && !near.has(i) && accept(i, p)) own.add(i); });
    if (!own.size) return [];
    // every rival covers this pixel, the one of its own that is least like black or white
    const at = [...own].reduce((a, i) => (Math.abs(page.gray[i] - 128) < Math.abs(page.gray[a] - 128) ? i : a));
    const also = new Set(), me = g.ch.codePointAt(0), size = sizeKey(home.sizeOf[home.sets.indexOf(name)]);
    picturesOver(tiers, page, accept, size, row, at, without, (ix, o) => ix.oCp[o] !== me && !also.has(String.fromCodePoint(ix.oCp[o])), (ix, r, o, x0, y0) => {
      let n = 0;
      const fits = pixels(ix, r, x0, y0, w, (i, v) => { if (hidden(i, v) || (near.has(i) && !own.has(i))) return true; if (!accept(i, v)) return false; if (own.has(i)) n++; return true; }) && n === own.size;
      if (fits) also.add(String.fromCodePoint(ix.oCp[o]));
      return fits;
    });
    return also.size ? [...also] : null;
  }
  // Every picture of one size that stands on `row` with ink of the page's own gray on pixel `at`, at every column it can:
  // f(index, picture, owner, x0, y0); true ends the search with this picture. ask(index, owner): is it wanted at all?
  function picturesOver(tiers, page, accept, size, row, at, without, ask, f) {
    const { w, h } = page, ax = at % w, ay = (at - ax) / w;
    for (const ix of tiers) {
      const list = ofSize(ix, size), out = without && ix.sets.map(n => without.has(n));
      for (let k = 0; k < list.length; k += 2) {
        const r = list[k], o = list[k + 1], y0 = row + ix.oDy[o] - (ix.oPh[o] >> 2 ? 1 : 0), ry = ay - y0;
        if (ry < 0 || ry >= ix.rH[r] || y0 < 0 || y0 + ix.rH[r] > h || (out && out[ix.oSet[o]]) || !ask(ix, o)) continue;
        for (let c = 0; c < ix.rW[r]; c++) {
          const p = ix.buf[ix.rAt[r] + ry * ix.rW[r] + c], x0 = ax - c;
          if (p === 255 || x0 < 0 || x0 + ix.rW[r] > w || !accept(at, p)) continue;
          if (f(ix, r, o, x0, y0)) break;
        }
      }
    }
  }

  /**
   * fontsAt(tiers, page, mask, accept, L, px, without) → the fonts (Set of names) of line `L`'s size that have a picture, standing on its row, with ink
   * of its own on the ink `px` of a □ (x << 16 | y each, as `failPix` has them) and nothing against it: every pixel is the page's, or under
   * a bar, or one where a letter of the line has ink too.
   * Three pixels of the □ are asked, its first, its last and the one least like black or white: a row is only taken whole, so its signs
   * cover them all. A pixel takes 20 ms, and a □ may have hundreds (22 s on EFTA00649311 p2, a drawing). More ink than a square of the
   * letters' size is no sign.
   */
  function fontsAt(tiers, page, mask, accept, L, px, without = null) {
    const { w } = page, own = [...new Set(px.map(k => (k & 0xffff) * w + (k >> 16)).filter(i => !mask[i] || mask[i] === 4))], home = tiers.find(x => x.sets.includes(L.font)), out = new Set(), near = new Set();
    const em = home?.sizeOf[home.sets.indexOf(L.font)];
    if (!home || !own.length || own.length > em ** 2) return out;
    for (const g of L.glyphs) inkOf(tiers, w, L, g, i => { near.add(i); });
    const free = (i, v) => near.has(i) || (mask[i] && (mask[i] !== 4 || !accept(i, v))) || accept(i, v), size = sizeKey(em);
    const bare = own.filter(i => !near.has(i)), pick = f => (bare.length ? bare : own).reduce((a, i) => (f(i) < f(a) ? i : a));
    for (const at of new Set([pick(i => i % w), pick(i => -(i % w)), pick(i => Math.abs(page.gray[i] - 128))])) picturesOver(tiers, page, accept, size, rowOf(L.baseline, L.phy), at, without, (ix, o) => !out.has(ix.sets[ix.oSet[o]]), (ix, r, o, x0, y0) => {
      const fits = pixels(ix, r, x0, y0, w, (i, v) => free(i, v));
      if (fits) out.add(ix.sets[ix.oSet[o]]);
      return fits;
    });
    return out;
  }

  /**
   * onceSaid(page, mask, lines): one piece of ink is one □, also where two reads of overlapping rows each made one of it. The reader
   * sees to that within a read; the rows here come from several. A `1` between two rows of a table was a □ on the upper one,
   * and its foot one more on `Description:` 150 px to the left (EFTA00575869 p1). The mark goes from line `L` only where the
   * piece cannot be L's: it reaches higher than any letter of L's font, ends over L's baseline, stands more than 30 px from L's letters
   * (another column's, as the account of all ink has it) and touches ink that another line has as its □. There it stays said.
   */
  function onceSaid(page, mask, lines) {
    const { w, h, gray } = page, COLUMN = 30, inkOn = i => gray[i] < 255 && !(mask[i] && mask[i] !== 4);
    for (const L of lines) {
      if (!L.set || !L.fails.length || !L.glyphs.length || !L.failPix) continue;
      const last = L.glyphs[L.glyphs.length - 1], from = L.glyphs[0].pen - COLUMN, to = last.pen + last.adv + COLUMN, high = L.baseline - L.set.maxAsc; let others = null;
      const keep = L.fails.filter(c => {
        const px = [...new Set((L.failPix.get(c) ?? []).map(k => (k & 0xffff) * w + (k >> 16)))]; if (!px.length || px.length > 400) return true;
        const seen = new Set(px); let top = h, bot = 0, x0 = w, x1 = 0;
        for (let k = 0; k < px.length; k++) {
          const i = px[k], x = i % w, y = (i - x) / w; if (y < top) top = y; if (y > bot) bot = y; if (x < x0) x0 = x; if (x > x1) x1 = x;
          if (px.length > 400) return true;             // no sign, a drawing
          for (let v = Math.max(0, y - 1); v <= Math.min(h - 1, y + 1); v++) for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 1); u++) { const j = v * w + u; if (!seen.has(j) && inkOn(j)) { seen.add(j); px.push(j); } }
        }
        if (top >= high || bot >= L.baseline - 2 || (x1 >= from && x0 <= to)) return true;
        others ??= new Set(lines.flatMap(M => (M !== L && M.set && M.failPix ? M.fails.flatMap(d => (M.failPix.get(d) ?? []).map(k => (k & 0xffff) * w + (k >> 16))) : [])));
        return !px.some(i => others.has(i));
      });
      if (keep.length < L.fails.length) { L.fails = keep; L.clean = !keep.length && !L.residual; }
    }
  }

  // ----------------------------------------------------------- ambiguity ----
  // Two characters whose pictures are the same pixels on this page, on the same
  // row, cannot be told apart by it: `–` and `—` of DejaVu Sans Mono. twins()
  // finds them among the fonts tried; the line keeps the reader's choice and
  // says what else it could be. This compares glyph for glyph. It does not try
  // other ways to cut a line into glyphs, so a line without the mark is
  // UNPROVEN, not unique: UNIQUE_AMONG_TRIED needs the verifier of PLAN.md §4.
  const shapeOf = (g, phy, Q) => {
    let a = g.w, b = -1, c = g.h, d = -1; const v = i => (Q ? Q[g.inkB[i]] : g.inkB[i]), white = Q ? Q[255] : 255;
    for (let k = 0; k < g.inkB.length; k++) if (v(k) !== white) { const x = g.inkC[k], y = g.inkR[k]; if (x < a) a = x; if (x > b) b = x; if (y < c) c = y; if (y > d) d = y; }
    if (b < 0) return null;
    const w = b - a + 1, px = new Array(w * (d - c + 1)).fill(white);
    for (let k = 0; k < g.inkB.length; k++) { const x = g.inkC[k] - a, y = g.inkR[k] - c; if (x >= 0 && y >= 0 && x < w && y <= d - c) px[y * w + x] = v(k); }
    return (g.dy + c - (phy ? 1 : 0)) + '|' + w + '|' + String.fromCharCode.apply(null, px);
  };
  function twins(sets, Q) {
    const chars = new Map();
    for (const s of sets) for (const [phy, glyphs] of s.byPhy) for (const g of glyphs) {
      const k = shapeOf(g, phy, Q); if (k === null) continue;
      let c = chars.get(k); if (!c) chars.set(k, c = new Set()); c.add(g.ch);
    }
    const rec = new Map(sets.map(s => [s.name, new Map([...s.byPhy].map(([phy, glyphs]) => [phy, new Map(glyphs.map(g => [g.ch + '|' + g.phx, g]))]))]));
    return { chars, rec };
  }
  function markAmbiguous(L, { chars, rec }, Q) {
    L.identity = L.ambiguous ? 'AMBIGUOUS' : 'UNPROVEN';
    for (const g of L.glyphs) {
      const r = rec.get(g.src ?? L.font)?.get(L.phy)?.get(g.ch + '|' + (g.pen - Math.floor(g.pen)));
      const k = r && shapeOf(r, L.phy, Q), c = k && chars.get(k);
      if (c && c.size > 1) { (L.ambiguous ??= []).push({ pen: g.pen, ch: g.ch, also: [...c].filter(x => x !== g.ch) }); L.identity = 'AMBIGUOUS'; }
    }
  }

  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  const api = { PARAMS, LIMITS, chooseTiles, buildChunk, pack, unpack, joinChunks, project, grayLevels, scan, nominate, poolsOf, worthOf, readPage, rivalsAtBar, fontsAt, onceSaid, uncovered, notMet, rowOf };
  if (node) module.exports = api;
  else root.OCRLookup = api;
})(typeof self !== 'undefined' ? self : this);
