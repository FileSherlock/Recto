// Use the page's pixels to shortlist fonts for readlookup.js. BlindOCR.readPageAuto does
// not use this index.
//
// Build it offline with tools/lookup-index.mjs and the raw library.js bundle. Each distinct
// glyph image has a list of owners (set, character, phase and offset) and up to two 2×2
// tiles.
//
// Larger 3×4 tiles found more matches at ≤8 grays in a simulation. Of 1.06 million rendered
// pages, 692 had 3–16 grays and only 17 had more than two ink rows. Neither tile size gave
// a clean line there.
//
// Map tiles through the page palette before matching. Plain pages share one table. Rank
// fonts by unexplained ink so an `l` inside a `d` rarely adds a font. Pool fonts that share
// rows. The exact reader decides which glyphs fit. Retry open rows with more sizes
// (opts.more), missing signs and other ink colours.
//
// A missed tile can exclude a font. Report only what this index found (docs/METHOD.md rule
// 3).
(function (root) {
  'use strict';

  const node = typeof module !== 'undefined' && module.exports;
  const Engine = node ? require('./ocr-engine.js') : root.OCREngine;

  // Bump the version when these settings change so old indexes cannot load.
  const PARAMS = { version: 2, smallInk: 12, tiles: 2, minInk: 2 };

  const LIMITS = {
    minLevels: 3,         // Bilevel pages lack distinctive tiles.
    maxChecks: 3e6,       // Stop and report this limit on comparisons per scan.
    maxChain: 6000,       // Skip tiles with longer chains because they match too many images.
    maxSets: 16,          // Font limit per page read, shared by both tiers
    minEvidence: 12,      // Minimum weighted ink score for letters
    minMark: 5,           // Minimum new ink pixels for marks on selected rows
    maxMarks: 4,          // Extra fonts chosen for marks
    shortBand: 80,        // Try narrow bands without hits up to this width in pixels.
    maxPens: 8,           // Maximum ink colours per scan
    penProof: 3,          // Minimum certified letters per pen, with ≥3 distinct kinds
    penRounds: 2,         // Initial strict tries per ink before favouring proven pens
    twin: .8,             // Keep weak alternatives whose previous score reaches this fraction of a selected font's.
  };

  // Return [[x, y, score], …]. Pick a tile with many grays from each vertical slice. One
  // edge may touch another glyph. Prefer solid ink because white margins are common. For
  // thin stems or dashes, include one pixel of paper (x or y can be −1).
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

  // Build one chunk per group of sets. Store identical images once. Only affected chunks
  // need rebuilding. sets = [{ name, glyphs: [{ off, cp, ph, dx, dy, w, h }] }]. off is
  // relative to the set payload. ph packs horizontal and vertical phases (phx·4 | (phy·2 <<
  // 2)). bytesOf(i, g) returns pixels.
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

  // Chunk layout is GLX1, a u32 header length, a JSON header { arrays: [[name, type, offset,
  // length]] } and arrays aligned to 4 bytes.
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

  // Join a tier's chunks over buf. names[i] lists the sets in chunk i. base(name) gives the
  // payload offset and card(name) returns { sizePx, linear }.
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
    // Sets with the same size and compositing law are kin. nominate prefers kin for marks.
    const alike = ix.sets.map(n => { const c = card?.(n); return c ? c.sizePx + (c.linear ? 'l' : 'p') : n; });
    ix.kin = (a, b) => alike[a] === alike[b];
    ix.sizeOf = ix.sets.map(n => card?.(n)?.sizePx ?? 0);
    return ix;
  }

  const mix = k => { const h = Math.imul(k, 0x9E3779B1); return h ^ (h >>> 15); };
  // Filter by page hashes first. A collision only costs a table slot.
  const SHOWN = 1 << 20;
  /** Project tiles through palette Q (null for plain pages). With shown, keep only possible
   * page tiles. Pages use a few thousand tiles. Building a million-entry table took 90% of
   * the second tier's time. */
  function project(ix, Q, shown = null) {
    const T = ix.tT, n = ix.tR.length, own = [], keys = [];
    let flat = 0;
    for (let i = 0, o = 0; i < n; i++, o += 4) {
      const a = Q ? Q[T[o]] : T[o], b = Q ? Q[T[o + 1]] : T[o + 1], c = Q ? Q[T[o + 2]] : T[o + 2], d = Q ? Q[T[o + 3]] : T[o + 3];
      if (a === b && b === c && c === d) { flat++; continue; }       // Palette mapping erased the tile's contrast.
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

  /** Include white in the gray count. */
  function grayLevels(gray) {
    const seen = new Uint8Array(256); let n = 0;
    for (let i = 0; i < gray.length; i++) { const v = gray[i]; if (!seen[v]) { seen[v] = 1; n++; } }
    return n;
  }

  /** pensOf(page, Q, most) → { of, maps }. Each converted colour accepts its own gray
   * intervals. Assume connected ink shares a colour. Combine pieces with compatible
   * intervals, starting with the most intervals because dots fit several maps. of[i] is the
   * map index plus one, or zero for plain gray. */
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
   * scan(ix, page, opts) → { hits, … }. opts takes quant, mask and limits. hits stores
   * [raster, x, y, …] from each image's top left.
   *
   * Test all exposed ink against the page, allowing the gray interval for converted
   * colours. Use pensOf for coloured tiles. Skip masked tiles. A matching pixel in rule
   * padding (mask 4) still counts. For partial images require at least ¾ of the ink and at
   * least 12 ink pixels in view.
   */
  function scan(ix, page, opts = {}) {
    const lim = { ...LIMITS, ...opts.limits }, t0 = now();
    const { w, h } = page, gray = page.gray instanceof Uint8Array ? page.gray : Uint8Array.from(page.gray);
    const Q = opts.quant || null, mask = opts.mask || null;
    const levels = grayLevels(gray), out = { levels, probes: 0, checks: 0, common: 0, hits: [], exhausted: false, projectMs: 0, scanMs: 0, gray, quant: Q, white: Q ? Q[255] : 255 };
    if (levels < lim.minLevels) { out.reason = 'too few gray levels'; return out; }
    const conv = page.converted && page.bandLo && page.bandHi ? page.converted : null, lo = page.bandLo, hi = page.bandHi;
    const pens = conv ? opts.inks ?? pensOf({ ...page, gray }, Q, lim.maxPens) : null;
    // Build maps on demand. A retry may need only one of eight colours.
    const maps = [Q, ...(pens?.maps ?? [])], tables = []; let shown = null;
    // Uniform rows have no useful tiles.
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

    const veiled = i => mask && (mask[i] || mask[i + 1] || mask[i + w] || mask[i + w + 1]);
    const penAt = i => (pens ? pens.of[i] || pens.of[i + 1] || pens.of[i + w] || pens.of[i + w + 1] : 0);
    // Would the scan find tile j at (x, y)?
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
        // Only the first matching tile reports this image at this position.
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

  // Treat the half phase above row 234 as row 234 because its image shifts down 1 px.
  const rowOf = (baseline, phy) => baseline + (phy ? 1 : 0);

  /**
   * nominate(ix, found, page, opts) → { fonts, offered, cut, cover }. Each font has { set,
   * index, evidence, hits, rows, twins?, mark? }. rows counts contributing hits by row.
   * offered counts eligible fonts before selection. cut counts omitted choices. opts takes
   * mask, limits, excluded sets (without) and earlier ink coverage (cover).
   *
   * Count visible ink once. More than half a hit must be new. Free hits score one point per
   * new pixel, half for marks under 12 ink pixels. A hit touching unexplained ink may be a
   * fragment. Give it a third, or zero if small or single-gray.
   *
   * One free letter can identify a font. Keep close alternatives as twins because touching
   * letters can decide the match. On email p1 only the runner-up read everything (54,082
   * versus 54,077 ink pixels).
   *
   * Word can mix fonts for quotes and dashes. Try free marks on selected rows at a lower
   * threshold, favouring the same size and compositing law.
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
        if (s === last || out.has(s)) continue;           // Owners from the same set are adjacent.
        last = s;
        let l = bySet.get(s); if (!l) bySet.set(s, l = { hits: [], rows: [] });
        l.hits.push(k); l.rows.push(rowOf(hits[3 * k + 2] - oDy[o], oPh[o] >> 2));
      }
    }
    const cover = opts.cover ? opts.cover.slice() : new Uint8Array(w * h), stamp = new Uint32Array(w * h), shown = new Array(n);
    let turn = 0;
    const each = (k, f) => {                               // Call f(page index, glyph byte) for visible ink.
      const r = hits[3 * k], gw = rW[r], gh = rH[r];
      for (let y = 0, o = rAt[r]; y < gh; y++) for (let x = 0, i = (hits[3 * k + 2] + y) * w + hits[3 * k + 1]; x < gw; x++, o++, i++)
        if (buf[o] !== 255 && !(mask && mask[i] && (mask[i] !== 4 || !found.accept(i, buf[o])))) f(i, buf[o]);
    };
    const show = k => {
      if (!shown[k]) { let ink = 0, v = -1, flat = true; each(k, (i, p) => { const q = Q ? Q[p] : p; ink++; if (v < 0) v = q; else if (q !== v) flat = false; }); shown[k] = { ink, flat }; }
      return shown[k];
    };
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
    // Earlier scores bound the remaining evidence. Recount the leader first.
    const queue = [...bySet].map(([s, l]) => ({ s, l, e: weigh(l, null, letters) })).filter(q => q.e >= lim.minEvidence), offered = queue.length;
    while (queue.length && fonts.length < lim.maxSets) {
      let top = 0; for (let i = 1; i < queue.length; i++) if (queue[i].e > queue[top].e || (queue[i].e === queue[top].e && queue[i].s < queue[top].s)) top = i;
      const q = queue[top], e = fonts.length ? weigh(q.l, null, letters) : q.e;
      if (e < q.e) {
        if (e >= lim.minEvidence) { q.e = e; continue; }
        const f = fonts.find(f => q.e >= f.evidence * lim.twin); if (f) (f.twins ??= []).push(ix.sets[q.s]);
        queue.splice(top, 1); continue;
      }
      // Break ties within one letter's evidence in library order.
      let at = top, best = q, ink = e;
      for (let i = 0; i < queue.length; i++) if (queue[i].s < best.s && queue[i].e > e - lim.minEvidence) {
        const near = fonts.length ? weigh(queue[i].l, null, letters) : queue[i].e;
        if (near > e - lim.minEvidence) { at = i; best = queue[i]; ink = near; }
      }
      add(best.s, best.l, ink, letters);
      queue.splice(at, 1);
    }
    let cut = fonts.length >= lim.maxSets ? queue.filter(q => weigh(q.l, null, letters) >= lim.minEvidence).length : 0;
    // Count marks excluded by limits in cut.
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

  /** Pool fonts that share a row. Library order breaks ties. */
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

  // Score explained ink minus residue and costs per glyph and □. At four grays, doubling the
  // glyphs covered 11% more ink by fitting dots to strokes. Still reward a period that
  // replaces a □.
  const PIECE = 6;
  const worthOf = lines => lines.reduce((n, L) => n + L.glyphs.reduce((m, g) => m + g.exact - PIECE, 0) - PIECE * L.fails.length - (L.residual || 0) + (L.passedOver || 0), 0);
  // Count even forgiven bar fragments (frags). A different font can explain them, as with
  // regular `>` on a bold line (courier_2 p1).
  const open = L => (L.set ? L.fails.length > 0 || L.residual > 0 : !L.fragOnly);
  const loose = L => open(L) || (L.frags?.length ?? 0) > 0;
  // Keep every clean line's characters at the same pens on the same row without □. A longer
  // reading may reach bar residue (`Cc:` grows to `Cc: <`).
  const keepsClean = (was, now) => was.every(L => {
    if (!L.set || !L.clean) return true;
    const row = rowOf(L.baseline, L.phy), have = new Set();
    for (const M of now) if (M.set && !M.fails.length && rowOf(M.baseline, M.phy) === row && (M.clean || M.glyphs.length > L.glyphs.length)) for (const g of M.glyphs) have.add(g.ch + '@' + g.pen);
    return L.glyphs.every(g => have.has(g.ch + '@' + g.pen));
  });

  /**
   * readPage(ix, page, opts) → { lines, objects, report } at tolerance 0. Cache detection
   * in page._det. Engine lines may carry ambiguous alternatives. Nonblack glyphs use ink
   * (#rrggbb). A rival at a bar can make a glyph unproven.
   *
   * Supply sets(name) → glyph set, quant, without, limits and a reusable unions Map.
   * Restrict passes with rungs for measurements. more() supplies a second index or null for
   * open rows or bar checks. inks: false disables other pens. formFields allows values
   * offset from labels. Throw in progress(done, total) to cancel between bands or before a
   * pass. Pen retries can use propose for loose candidates and alsoFonts for extra sets.
   *
   * UNKNOWN_FONT means no font identified in that band. Try single fonts before twins,
   * shared pools and a taller window. Pools first saved a fifth of the time but could
   * attribute an identical I to the wrong font. Keep improvements only if clean lines
   * survive (docs/METHOD.md rule 4).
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
    // Add 2 px to the search height to separate close rows. Arial's `1` in rows 9 px apart
    // needed a taller window.
    const taller = list => { const key = list.join('+') + '^'; if (!union.has(key)) { const u = Engine.unionSets(list.map(opts.sets)); u.maxAsc += 2; union.set(key, u); } return union.get(key); };
    const passes = [], best = new Map(), from = new Map(), seen = bands.map(() => false);
    async function pass(kind, sets, which) {
      const t = now(), only = bands.filter((_, i) => which[i]);
      // Short pages can finish before the engine checks Stop.
      if (opts.progress) { opts.progress(0, only.length); await new Promise(r => setTimeout(r, 0)); }
      const formFields = !!opts.formFields && /pools|taller/.test(kind);
      const r = await Engine.readPage({ ...page, _det: { ...det, bands: only, part: true } }, sets, { tol: 0, quant, progress: opts.progress, propose: opts.propose, formFields });
      const by = new Map(); for (const L of r.lines) { const i = bandOf(L); if (!by.has(i)) by.set(i, []); by.get(i).push(L); }
      passes.push({ kind, bands: only.length, ms: now() - t });
      return by;
    }

    // Try short bands even without a hit. Touching letters (`Xxx`) can hide every tile.
    // Avoid repeated misses because a 78×8 px scrap took 3 s per pass.
    function bandsOf(ix, found, fonts, ask) {
      const mine = new Set(fonts.map(f => ix.sets.indexOf(f.set))), rows = new Uint8Array(page.h + 1);
      for (let k = 0; k < found.hits.length; k += 3) {
        const r = found.hits[k];
        let ours = false; for (let o = ix.oFrom[r]; o < ix.oFrom[r + 1] && !ours; o++) ours = mine.has(ix.oSet[o]);
        if (ours) rows.fill(1, found.hits[k + 2], found.hits[k + 2] + ix.rH[r]);
      }
      const holds = bands.map(([a, b], i) => { if (ask[i]) for (let y = a; y < b; y++) if (rows[y]) return true; return false; });
      return { holds, tryOn: bands.map(([a, b], i) => holds[i] || (ask[i] && fonts.length > 0 && (b - a <= 2 || widthOf(page, det.mask, a, b) <= lim.shortBand))) };      // A two-row underscore band can lack usable tiles.
    }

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

    /** Retry open rows with other pens. A dash can match many grays. Trust existing page
     * pens. To prove a new pen, require penProof glyphs of at least three distinct
     * characters across the page. Count matches with ≥12 exact pixels on clean lines or
     * lines flagged passedOver. Palette reconstruction must verify loose proposals. */
    async function otherLook() {
      const old = bands.map((_, i) => linesOf(i)), look = Engine.otherInks(page, det, quant, bands.filter((_, i) => old[i].some(open)), old.flat());
      if (!look) return null;
      const t = now(), key = C => C.join(), rows = look.bands.map(([top, bot], k) => ({ top, bot, k, inks: look.groups.map((g, j) => ({ g, j })).filter(x => x.g.band === k), won: null }))
        .filter(r => r.inks.length).sort((a, b) => a.top - b.top);
      for (const r of rows) r.bands = bands.map((_, i) => i).filter(i => bands[i][0] < r.bot && bands[i][1] > r.top && old[i].some(open));
      for (const r of rows) for (const x of r.inks) x.tried = new Set();
      const proof = new Map(), certified = R => R.some(L => L.set) && !R.some(open), exact = R => R.some(L => L.set) && !R.some(L => open(L) && !L.passedOver);
      // Use the most votes from pixels below gray 128. Tinted edges made 112 black letters
      // suggest gray (84,84,84) on EFTA01140206 p1. −1 means no current group.
      const groupAt = new Map(); for (const r of rows) for (const x of r.inks) for (const i of x.g.px) groupAt.set(i, x.j);
      const penOf = (L, g) => {
        const votes = new Map(); inkOf(library(), page.w, L, g, (i, p) => { if (p < 128) { const j = groupAt.get(i) ?? -1; votes.set(j, (votes.get(j) ?? 0) + 1); } });
        return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? -1;
      };
      const letters = (r, x) => r.won.lines.flatMap(L => (L.set && (L.clean || L.passedOver) ? L.glyphs.filter(g => g.exact >= PARAMS.smallInk && penOf(L, g) === x.j) : []));
      // Tinted or neutral edges need no separate proof if the letters' pens or palette
      // reconstruction explain every pixel.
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
      // Exact letters still support the pen even if the row stays open.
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
          for (const x of r.inks) x.right = lines.some(L => L.set) && lines.every(L => !L.set || !L.fails.some(c => x.g.on(c) || x.g.on(c + 1))) && lines.some(L => L.set && L.glyphs.some(g => x.g.on(Math.floor(g.pen + g.adv / 2)))) && !lines.some(L => !L.set && !L.fragOnly);
        }
        count();
      };
      // List the pixels that stand for other bytes than the page's own (like settleLine's moved).
      const leaned = (p, L) => {
        const out = [...L.moved ?? []], have = new Set(out.map(m => m[1] * page.w + m[0]));
        for (let y = L.y0 ?? 0; y < (L.y1 ?? 0); y++) for (let x = L.xFrom, i = y * page.w + x; x < L.xTo; x++, i++)
          if (p.converted[i] && (!det.mask[i] || det.mask[i] === 4) && p.gray[i] !== 255 && !have.has(i) && (!page.converted?.[i] || page.bandLo[i] !== p.bandLo[i] || page.bandHi[i] !== p.bandHi[i])) out.push([x, y, Math.min(p.bandLo[i], p.bandHi[i]), Math.max(p.bandLo[i], p.bandHi[i])]);
        return out;
      };
      // Try compatible pens proven elsewhere, strongest first.
      const proven = x => [...proof.values()].filter(p => p.n >= lim.penProof && p.kinds.size >= 3).sort((a, b) => b.n - a.n).map(p => p.pen).filter(C => x.g.can(C));
      const right = x => x.right && (x.g.own.has(key(x.pen)) || isProven(x, x.pen));
      const next = r => {
        let news = 0;                                      // 1 untried, 2 proven on another row
        for (const x of r.inks) {
          const other = proven(x).filter(C => !x.tried.has(key(C)));
          const C = right(x) ? x.pen : other[0] ?? x.g.pens.find(C => !x.tried.has(key(C)));
          x.next = C ?? x.pen ?? x.g.pens[0];
          if (!x.tried.has(key(x.next))) { x.tried.add(key(x.next)); news = Math.max(news, C && C === other[0] ? 2 : 1); }
        }
        return news;
      };
      // Of 4,961 rows, 1,371 of 2,658 with visible pen colour read fully. Only 43 of the
      // other 2,303 did, all but three beside letters. Delay these rows until a pen is
      // proven unless there are at most four rows. A second pen recovered 76 more rows and a
      // third only three.
      const anyProven = () => [...proof.values()].some(p => p.n >= lim.penProof && p.kinds.size >= 3);
      for (let n = 0; n <= lim.penRounds + 1; n++) {
        const todo = rows.filter(r => !sure(r) && (rows.length <= 4 || r.inks.every(x => x.g.shown) || anyProven()) && next(r) > ((r.looks ?? 0) < lim.penRounds + (r.inks.some(x => x.g.byBlack) ? 1 : 0) ? 0 : 1));
        if (!todo.length) break;
        for (const r of todo) r.looks = (r.looks ?? 0) + 1;
        await round(todo, false);
      }
      // Loose matching can shift gray by only one level. Retry coloured rows or gray rows
      // scoring above zero (one point per glyph, −4 per □ and −8 per line without a set).
      // The best strict match can fail reconstruction.
      for (let n = 0; quant && n < 3; n++) {
        const todo = rows.filter(r => {
          if (!r.won || (n ? sure(r) : certified(r.won.lines)) || !(r.inks.some(x => x.g.kind !== 'gray') || r.won.lines.reduce((n, L) => n + (L.set ? L.glyphs.length - 4 * L.fails.length : -8), 0) > 0)) return false;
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
      const taken = [];
      for (const r of rows) {
        if (!r.won) continue;
        const mine = r.bands, was = mine.flatMap(i => old[i]);
        const whole = certified(r.won.lines);
        // Even a clean line in a mixed row needs a proven pen.
        if (!whole && !stands(r) && r.won.lines.some(L => L.set && L.clean)) continue;
        if (whole ? !sure(r) || !keepsClean(was, r.won.lines) : !(r.won.lines.some(L => L.set) && worthOf(r.won.lines) > worthOf(was) && keepsClean(was, r.won.lines))) continue;
        for (const i of mine) old[i] = whole ? [] : notMet(old[i], r.won.lines);
        taken.push(r);
      }
      const lines = old.flat();
      for (const r of taken) for (const L of r.won.lines) { const at = lines.findIndex(M => M.top > L.top); lines.splice(at < 0 ? lines.length : at, 0, L); }
      // Check against the final text.
      for (const L of lines) if (L.set && L.inks && L.clean) passedOver(L, lines);
      return { lines, rows: rows.length, taken: taken.length, whole: taken.filter(r => certified(r.won.lines)).length, reads, ms: now() - t,
        by: taken.map(r => ({ top: r.top, bot: r.bot, whole: certified(r.won.lines), loose: r.won.loose, inks: r.inks.map(x => [x.g.kind, key(x.pen)]) })), fonts: [...fontsSeen].sort((a, b) => b[1] - a[1]).map(f => f[0]),
        pens: [...proof.values()].map(p => [key(p.pen), p.n, p.kinds.size]) };
    }

    // First tier of fonts found in documents
    const t1 = now(), found = scan(ix, page, { quant, mask: det.mask, limits: lim }), t2 = now();
    const nom = nominate(ix, found, page, { mask: det.mask, without: opts.without, limits: lim });
    const pools = poolsOf(nom.fonts), t3 = now();
    await climb({ fonts: nom.fonts, pools, all: byIndex(nom.fonts).map(f => f.set), tag: '', ...bandsOf(ix, found, nom.fonts, bands.map(() => true)) });

    // Try more stock sizes only on open rows so nearby sizes cannot displace finished
    // readings. Rank by remaining ink and pool with first-tier fonts on the same row.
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
    // Use fonts from elsewhere on the page when no local glyph identifies one.
    const more = (opts.alsoFonts ?? []).filter(n => !fonts.some(f => f.set === n));
    if (more.length) {
      const left = bands.map((_, i) => !best.has(i) || !best.get(i).some(L => L.set));      // Letters already identified a font.
      if (left.some(Boolean)) await climb({ fonts: more.map(n => ({ set: n, index: ix.sets.indexOf(n), rows: new Map() })), pools: [], all: [], tag: 'page: ', holds: left.slice(), tryOn: left });
    }

    // Underscores sit 2 px below the baseline and can form a separate band. Read both bands
    // together to avoid duplicate underscores (EFTA00405023 p1 y156). Accept a complete
    // reading that retains all letters and adds only underscores. Check explicitly for `_`
    // because an isolated one can also match `–` seven rows lower.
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

    /** Retry one or two □ with at least six letters per □. Require a complete result that
     * keeps clean lines. A four-pixel italic period cannot nominate its font (EFTA00463249
     * p6). Another Times version supplied `<` on EFTA00527055 p1. Use fontsAt because
     * pooling all same-size fonts took up to 5 s per row. */
    async function readWhole() {
      const all = tiers.flatMap(x => x.sets), sum = (R, f) => R.reduce((n, L) => n + f(L), 0);
      for (let i = 0; i < bands.length; i++) {
        const was = best.get(i) ?? [], marks = sum(was, L => (L.set ? L.fails.length : L.fragOnly ? 0 : 9));
        if (!marks || marks > 2 || sum(was, L => L.glyphs.length) < 6 * marks) continue;
        const asked = was.flatMap(L => (L.set ? L.fails.map(c => fontsAt(tiers, page, det.mask, found.accept, L, L.failPix?.get(c) ?? [], without)) : []));
        if (!asked.every(names => names.size)) continue;             // No candidate for at least one sign.
        const names = new Set([...asked.flatMap(names => [...names]), ...was.flatMap(L => (L.set ? L.glyphs.map(g => g.src ?? L.font) : []))]);
        const now = [...(await pass('last signs', [pooled(all.filter(n => names.has(n)))], bands.map((_, k) => k === i))).values()].flat();
        if (!now.some(L => L.set) || now.some(open) || !keepsClean(was, now)) continue;
        best.set(i, now); from.set(i, 'last signs');
        for (const L of now) if (L.set) for (const g of L.glyphs) { const n = g.src ?? L.font; if (!fonts.some(f => f.set === n)) fonts.push({ set: n, index: all.indexOf(n), evidence: 0, hits: 1, rows: new Map([[i, 1]]), mark: true }); }
      }
    }
    if (!opts.rungs) await readWhole();

    // Check rivals at the same size across available tiers. If a rival fits a clipped glyph,
    // remove the glyph and report its residue (frags). Keep other disputed glyphs as
    // unproven and list their alternatives.
    let refused = 0, unsure = 0, unproven = 0;
    const barred = det.objects.some(o => o.type === 'box'), tBars = now();
    for (const L of [...best.values()].flat()) {
      const gone = new Set();
      for (const g of barred ? L.glyphs : []) {
        if (!g.clip && !underBar(tiers, det.mask, page.w, L, g)) continue;
        const also = rivalsAtBar(library(), page, det.mask, found.accept, L, g, without);
        // Count thin evidence only on characters that survive this check.
        if (!also) { if (g.unproven) unproven++; continue; }
        // Do not measure from unproven letters.
        if (g.clip) gone.add(g); else { (L.ambiguous ??= []).push({ pen: g.pen, ch: g.ch, also }); g.unproven = true; unsure++; }
      }
      if (!gone.size) continue;
      refused += gone.size;
      // tips records visible columns [from, to). Hidden text may extend past the black edge.
      for (const g of gone) {
        let from = page.w, to = 0;
        inkOf(tiers, page.w, L, g, i => { if ((det.mask[i] && det.mask[i] !== 4) || page.gray[i] > 244) return; const x = i % page.w; from = Math.min(from, x); to = Math.max(to, x + 1); });
        if (to) (L.tips ??= []).push([from, to]);
      }
      L.glyphs = L.glyphs.filter(g => !gone.has(g)); L.frags = [...L.frags ?? [], ...[...gone].map(g => Math.floor(g.pen))];
      if (!L.glyphs.length && !L.fails.length && !L.residual) { L.fragOnly = true; L.set = null; }   // Only bar residue remains.
    }
    const t5 = now();
    const linesOf = i => { if (seen[i]) return best.get(i) ?? []; const u = unreadBand(page, det, bands[i][0], bands[i][1]); return u ? [u] : []; };
    let read = bands.flatMap((_, i) => linesOf(i)); const regions = [];
    const inks = opts.inks === false || found.levels < lim.minLevels ? null : await otherLook();
    if (inks) read = inks.lines;
    // Drop a clean line of underscores only if other lines on its baseline, with other
    // characters too, already contain every underscore at its position.
    read = read.filter(L => !(L.set && L.clean && L.glyphs.length && L.glyphs.every(g => g.ch === '_') && L.glyphs.every(g => read.some(M => M !== L && M.set && M.baseline === L.baseline
      && M.glyphs.some(q => q.ch !== '_') && M.glyphs.some(q => q.ch === g.ch && Math.abs(q.pen - g.pen) < 0.5)))));
    if (!page._det?.part) { onceSaid(page, det.mask, read); Engine.crossed(page, det.mask, read, quant); }
    const t6 = now();
    // Unexplained colour or ink also leaves a row open.
    const said = Engine.withWiped(read, Engine.wipedRows(page, det, read)), lines = page._det?.part ? said : Engine.withAccount(page, said, det.objects);
    const shortlist = fonts.flatMap(f => [f.set, ...lines.some(L => f.twins?.includes(L.font) || L.glyphs.some(g => f.twins?.includes(g.src))) ? f.twins : []]).map(opts.sets);
    const mixed = shortlist.length ? twins(shortlist, quant) : null;
    // A search stopped by a limit cannot rule out a font.
    const cut = nom.cut + (second?.nom.cut ?? 0), limited = found.exhausted || !!second?.found.exhausted || cut > 0;
    for (const L of lines) {
      if (L.set && mixed && !L.inks) markAmbiguous(L, mixed, quant);      // Preserve marks from the pen retry.
      if (open(L)) regions.push({ top: L.top, bot: L.bot, baseline: L.baseline ?? null, marks: L.fails.length,
        reason: L.set ? 'UNEXPLAINED_INK' : L.wiped ? 'UNKNOWN_COLOUR' : L.unsaid ? 'UNEXPLAINED_INK' : limited ? 'BUDGET_EXHAUSTED' : seen[bandOf(L)] ? 'NO_FONT_READS_IT' : 'UNKNOWN_FONT' });
      // Keep pens assigned during the second look.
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

  // Return an unread band, or null for dust and box spill.
  function unreadBand(page, det, top, bot) {
    let x0 = page.w, x1 = -1, ink = 0, colour = 0;
    for (let y = top; y < bot; y++) for (let x = 0, i = y * page.w; x < page.w; x++, i++) if (page.gray[i] < 255 && !det.mask[i]) { ink++; if (page.converted?.[i]) colour++; if (x < x0) x0 = x; if (x > x1) x1 = x; }
    if (!ink || (ink <= 12 && (ink <= 2 || (x1 - x0 + 1) * (bot - top) >= 20 * ink))) return null;
    const spill = det.objects.some(o => o.type === 'box' && x0 >= o.x0 - 2 && x1 < o.x1 + 2 && top >= o.y0 - 3 && bot <= o.y1 + 3);
    return { top, bot, baseline: null, glyphs: [], fails: spill ? [] : [x0], fragOnly: spill, colour: colour * 2 >= ink, residual: 0,
      boxes: det.objects.filter(o => o.type === 'box' && o.y0 < bot && o.y1 > top).map(o => [o.x0 - 2, o.x1 + 2]), objects: [], set: null };
  }

  const pictureOf = (ix, set, ch, ph) => {
    const key = (s, cp, q) => (s * 16 + q) * 0x110000 + cp;
    if (!ix._pictures) { ix._pictures = new Map(); for (let r = 0; r < ix.rAt.length; r++) for (let o = ix.oFrom[r]; o < ix.oFrom[r + 1]; o++) ix._pictures.set(key(ix.oSet[o], ix.oCp[o], ix.oPh[o]), [r, o]); }
    return ix._pictures.get(key(set, ch.codePointAt(0), ph));
  };
  // Compare sizes in 64ths of a pixel. 13.33 px and 853/64 px draw alike.
  const sizeKey = px => Math.trunc(px * 64 + 1e-6);
  // Return [image, owner, …] for every owner at this size. One image can have several
  // owners.
  const ofSize = (ix, size) => {
    ix._ofSize ??= new Map();
    if (!ix._ofSize.has(size)) { const own = ix.sizeOf.map(px => sizeKey(px) === size), l = []; for (let r = 0; r < ix.rAt.length; r++) for (let o = ix.oFrom[r]; o < ix.oFrom[r + 1]; o++) if (own[ix.oSet[o]]) l.push(r, o); ix._ofSize.set(size, Uint32Array.from(l)); }
    return ix._ofSize.get(size);
  };
  const pixels = (ix, r, x0, y0, w, f) => { for (let y = 0, o = ix.rAt[r]; y < ix.rH[r]; y++) for (let x = 0; x < ix.rW[r]; x++, o++) if (ix.buf[o] !== 255 && f((y0 + y) * w + x0 + x, ix.buf[o]) === false) return false; return true; };
  // Call f(page index, byte) for each placed ink pixel. Return false if no tier has the
  // image.
  const inkOf = (tiers, w, L, g, f) => {
    const name = g.src ?? L.font, ix = tiers.find(x => x.sets.includes(name)), pen = Math.floor(g.pen);
    const p = ix && pictureOf(ix, ix.sets.indexOf(name), g.ch, Math.round((g.pen - pen) * 4) | (L.phy ? 4 : 0));
    if (p) pixels(ix, p[0], pen + ix.oDx[p[1]], L.baseline + ix.oDy[p[1]], w, f);
    return !!p;
  };
  /** nameInks(tiers, page, mask, L) sets ink (#rrggbb) for identified nonblack pens. Choose
   * the most frequent pen among glyph pixels below gray 128 outside boxes. If none qualify,
   * use all such ink below 255. Without a pen ID, use a fully covered pixel or borrow a
   * nearby resolved colour when available. */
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
  /** uncovered(tiers, page, L, all, mask, rims) returns unexplained ink on L's rows in pixels
   * of its palest pen. Check between letters and 12 px beyond them. Use only object masks
   * and final lines (all). Cleanup or an earlier reading can hide a missing period
   * (EFTA01039843). Ignore near-white ink, other □ on the row, declared fragments and
   * coloured borders continuing above and below the letters. rims collects columns against
   * bars. */
  const uncovered = (tiers, page, L, all, mask, rims) => {
    const { w, h, rgb } = page, inkAt = rgb ? i => 255 - Math.min(rgb[3 * i], rgb[3 * i + 1], rgb[3 * i + 2]) : i => 255 - page.gray[i];
    const full = Math.min(255, ...(L.rowInks ?? L.inks ?? []).map(c => Math.max(24, 255 - Math.min(...c.split(',').map(Number))))), least = Math.max(11, 0.08 * full);
    // Look beyond bars starting within 12 px. The comma in `Dear ███,` shows two columns
    // there (EFTA00359627).
    const past = (x, d) => { const y = Math.max(0, L.baseline - 4) * w, bar = q => q >= 0 && q < w && mask[y + q] === 2; let q = x; if (!bar(q)) for (let k = 1; k <= 12; k++) if (bar(x - k * d)) { q = x - k * d; break; } if (!bar(q)) return x; while (bar(q)) q += d; return d > 0 ? Math.max(x, Math.min(w, q + 3)) : Math.min(x, Math.max(0, q - 2)); };
    const last = L.glyphs[L.glyphs.length - 1], from = past(Math.max(0, Math.floor(L.glyphs[0].pen) - 12), -1), to = past(Math.min(w, Math.ceil(last.pen + last.adv) + 12), 1), on = new Set(), bare = new Set(); let sum = 0, top = L.baseline;
    for (const M of all) if (M.set && Math.abs(M.baseline - L.baseline) < 40) for (const g of M.glyphs) inkOf(tiers, w, M, g, i => { on.add(i); if (M === L) top = Math.min(top, Math.floor(i / w)); });
    for (const M of all) if (M !== L) for (const c of M.fails) for (const k of M.failPix?.get(c) ?? []) on.add((k & 0xffff) * w + (k >> 16));      // Another line already reports this □.
    const runsOn = x => { if (!page.whitened) return false; for (let y = Math.max(0, L.baseline - 13); y < Math.min(h, L.baseline + 5); y++) if (!page.whitened[y * w + x]) return false; return true; };
    top = Math.max(0, Math.min(top, L.baseline - 9));      // Include small-letter height for low signs such as a semicolon's dot.
    for (let y = top; y < L.baseline; y++) for (let x = from, i = y * w + x; x < to; x++, i++)              // Avoid the previous line.
      if ((!mask[i] || mask[i] === 4) && inkAt(i) > least && !on.has(i) && !L.frags?.some(f => x >= f - 1 && x <= f + 3) && !runsOn(x)) bare.add(i);
    // Treat a piece whose dark pixels all touch a bar as a rim (LAWS §8). See the digit
    // after `Phone:` on EFTA00954345.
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
  // Keep lines in other columns on separate baselines. Replacing the whole band lost `View
  // Profile` on EFTA00701921.
  const notMet = (was, now) => {
    const end = L => L.glyphs[L.glyphs.length - 1].pen;
    return was.filter(L => L.set && L.glyphs.length && !now.some(M => M.set && M.glyphs.length && Math.abs(M.baseline - L.baseline) < 8 && M.glyphs[0].pen <= end(L) + 4 && end(M) + 4 >= L.glyphs[0].pen));
  };
  const underBar = (tiers, mask, w, L, g) => { let under = false; inkOf(tiers, w, L, g, i => { if (mask[i] === 2) under = true; }); return under; };
  /** rivalsAtBar(ixs, page, mask, accept, L, g, without) returns alternative characters, null
   * for no rival or no bar contact, or [] for no independent evidence (including a missing
   * clipped image). Check indexed same-size images except excluded sets. Ignore bar edges
   * and nearby strokes. Match independent pixels with no extra exposed ink. Other sizes and
   * two-character replacements remain unchecked. */
  function rivalsAtBar(ixs, page, mask, accept, L, g, without = null) {
    const tiers = [].concat(ixs), { w } = page, row = rowOf(L.baseline, L.phy), name = g.src ?? L.font, home = tiers.find(x => x.sets.includes(name));
    const hidden = (i, p) => mask[i] && (mask[i] !== 4 || !accept(i, p));
    let barred = false; const near = new Set(), own = new Set();
    if (!inkOf(tiers, w, L, g, i => { if (mask[i] === 2) barred = true; })) return g.clip ? [] : null;
    if (!barred) return null;
    for (const q of L.glyphs) if (q !== g && Math.abs(q.pen - g.pen) < 40) inkOf(tiers, w, L, q, i => { near.add(i); });
    inkOf(tiers, w, L, g, (i, p) => { if (!hidden(i, p) && !near.has(i) && accept(i, p)) own.add(i); });
    if (!own.size) return [];
    // Anchor on the independent pixel closest to midgray.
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
  // Try same-size images on row that match pixel at. ask(index, owner) filters owners. Stop
  // trying positions for this image when f(index, picture, owner, x0, y0) returns true.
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

  /** fontsAt(tiers, page, mask, accept, L, px, without) returns a Set of same-size fonts that
   * could fill a □ on L's row. px packs x << 16 | y. Ignore masked or shared strokes when
   * checking fit. Skip areas larger than one em square. Prefer unclaimed pixels and sample
   * the leftmost, rightmost and closest to gray 128. Any can suggest a font because the
   * final reading must resolve the row. Each probed pixel costs 20 ms. Probing every pixel
   * of a drawing took 22 s (EFTA00649311 p2). */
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

  /** onceSaid(page, mask, lines) removes duplicate □ across overlapping reads. Drop one only
   * if it reaches above the font, ends above the baseline, lies over 30 px from the letters
   * and touches another line's □. A table digit also appeared as a □ 150 px away on
   * EFTA00575869 p1. */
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
          if (px.length > 400) return true;             // Skip likely drawings.
          for (let v = Math.max(0, y - 1); v <= Math.min(h - 1, y + 1); v++) for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 1); u++) { const j = v * w + u; if (!seen.has(j) && inkOn(j)) { seen.add(j); px.push(j); } }
        }
        if (top >= high || bot >= L.baseline - 2 || (x1 >= from && x0 <= to)) return true;
        others ??= new Set(lines.flatMap(M => (M !== L && M.set && M.failPix ? M.fails.flatMap(d => (M.failPix.get(d) ?? []).map(k => (k & 0xffff) * w + (k >> 16))) : [])));
        return !px.some(i => others.has(i));
      });
      if (keep.length < L.fails.length) { L.fails = keep; L.clean = !keep.length && !L.residual; }
    }
  }

  // twins(sets, Q) returns { chars, rec } for the fonts tried. chars groups identical mapped
  // images on the same row (DejaVu Sans Mono `–` and `—`). rec finds glyph records by set,
  // phase and character. Keep the reader's choice. Without alternatives the line remains
  // UNPROVEN because this check never splits glyphs differently.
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
