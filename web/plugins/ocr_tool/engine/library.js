// library.js — the glyph dictionary and its lookup index as ONE file.
//
// The index of the font lookup (lookup.js) says where a glyph's pixels lie in
// glyphs.bin. Shipped as two files, the two could come from different builds —
// a tab that was open during an update asks for old addresses and gets new
// files — and the lookup would compare the page with the wrong pixels. One file
// cannot be of two builds. It is also smaller: 13 MB, 5.1 gzipped, for 17.8 and
// 3.5, because the coverage plane of a glyph follows from its gray plane.
//
//   'GLB1' | u32 header length | JSON header, spaces up to 4 bytes | body | chunks
//   header  { version: of the index, sha256: of glyphs.bin, rest: sha256 of all
//             that follows the header, body: [at, length], chunks: [{ sets, at, length }] }
//   body    the directory of glyphs.bin as it is; then per set 256 bytes, the
//           coverage of every gray, and its records with the gray plane only
//   chunks  the .glx files of lookup.js pack(), each on a 4-byte boundary
//
// What an opened library gives: { bundle, index, setOf(name), all(), unions }.
// A set is unpacked when it is first asked for: a page needs a few of the 127,
// and all of them take 0.3 s and 100 MB. `unions` is where the reader keeps the
// pools it made of them.
//
// Loaded after blindocr.js and lookup.js. No DOM, no fetch: whoever has the bytes opens them.
(function (root) {
  'use strict';
  const node = typeof module !== 'undefined' && module.exports;
  const BlindOCR = node ? require('./blindocr.js') : root.BlindOCR;
  const Lookup = node ? require('./lookup.js') : root.OCRLookup;

  const up4 = n => (n + 3) & ~3;
  const view = u8 => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  // (crypto.subtle is there on https and on localhost only; elsewhere open() throws, and the caller reads without a library)
  const sha256 = async u8 => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', u8)), x => x.toString(16).padStart(2, '0')).join('');

  // the payloads of a bundle's directory, in its order, and where the directory ends
  function sections(u8) {
    const dv = view(u8), sets = [];
    let o = 8;
    for (let i = 0, n = dv.getUint32(4, true); i < n; i++) {
      o += 1 + u8[o];                                      // name
      o += 1 + u8[o];                                      // font
      o += 9;                                              // flags, size
      sets.push([dv.getUint32(o, true), dv.getUint32(o + 4, true)]);
      o += 8;
    }
    return { sets, end: o };
  }

  // glyphs.bin → the body. A bundle that could not be given back byte for byte is refused here.
  function squeeze(bin) {
    const dv = view(bin), { sets, end } = sections(bin), out = new Uint8Array(bin.length + 256 * sets.length);
    out.set(bin.subarray(0, end));
    let from = end, to = end;
    for (const [off, len] of sets) {
      if (off !== from) throw new Error('glyphs.bin has a gap between two sets');
      const cover = new Int16Array(256).fill(-1), table = to;
      let p = off, chars = dv.getUint32(off, true);
      to += 256;
      out.set(bin.subarray(p, p + 4), to); to += 4; p += 4;
      for (; chars > 0; chars--) {
        let phases = bin[p + 12];
        out.set(bin.subarray(p, p + 13), to); to += 13; p += 13;
        for (; phases > 0; phases--) {
          const m = dv.getUint16(p + 6, true) * dv.getUint16(p + 8, true);
          out.set(bin.subarray(p, p + 10 + m), to); to += 10 + m; p += 10;
          for (let i = 0; i < m; i++) {
            const g = bin[p + i], a = bin[p + m + i];
            if (cover[g] >= 0 && cover[g] !== a) throw new Error('glyphs.bin has two coverages for one gray in one set');
            cover[g] = a;
          }
          p += 2 * m;
        }
      }
      from = off + len;
      if (p !== from) throw new Error('glyphs.bin has a set of another length than its directory says');
      for (let g = 0; g < 256; g++) out[table + g] = Math.max(0, cover[g]);
    }
    if (from !== bin.length) throw new Error('glyphs.bin has bytes after its last set');
    return out.subarray(0, to);
  }

  // the body → glyphs.bin
  function expand(body) {
    const dv = view(body), { sets, end } = sections(body), last = sets[sets.length - 1];
    const out = new Uint8Array(last ? last[0] + last[1] : end);
    out.set(body.subarray(0, end));
    let o = end;
    for (const [off] of sets) {
      const cover = body.subarray(o, o + 256); o += 256;
      let p = off, chars = dv.getUint32(o, true);
      out.set(body.subarray(o, o + 4), p); o += 4; p += 4;
      for (; chars > 0; chars--) {
        let phases = body[o + 12];
        out.set(body.subarray(o, o + 13), p); o += 13; p += 13;
        for (; phases > 0; phases--) {
          const m = dv.getUint16(o + 6, true) * dv.getUint16(o + 8, true);
          out.set(body.subarray(o, o + 10 + m), p); o += 10; p += 10 + m;
          for (let i = 0; i < m; i++) out[p + i] = cover[body[o + i]];
          o += m; p += m;
        }
      }
    }
    return out;
  }

  /**
   * await pack(glyphs.bin, chunks) → the file's bytes, not compressed.
   * chunks: [{ sets, bytes }], the .glx files of an index that was checked
   * against this glyphs.bin (tools/lookup-index.mjs loadIndex does that).
   */
  async function pack(bin, chunks) {
    const body = squeeze(bin), at = [];
    let length = up4(body.length);
    for (const c of chunks) { at.push(length); length = up4(length + c.bytes.length); }
    const rest = new Uint8Array(length);
    rest.set(body);
    chunks.forEach((c, i) => rest.set(c.bytes, at[i]));
    const head = new TextEncoder().encode(JSON.stringify({ version: Lookup.PARAMS.version, sha256: await sha256(bin), rest: await sha256(rest),
      body: [0, body.length], chunks: chunks.map((c, i) => ({ sets: c.sets, at: at[i], length: c.bytes.length })) }));
    const n = up4(head.length), out = new Uint8Array(8 + n + length).fill(32, 8, 8 + n);
    out.set([71, 76, 66, 49]); view(out).setUint32(4, n, true);
    out.set(head, 8); out.set(rest, 8 + n);
    return out;
  }

  /** await open(bytes) → a library. Throws on anything that is not whole, or is not this reader's. */
  async function open(bytes) {
    if (bytes.length < 8 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'GLB1') throw new Error('not a glyph library');
    const n = view(bytes).getUint32(4, true);
    const head = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + n))), rest = bytes.subarray(8 + n);
    if (head.version !== Lookup.PARAMS.version) throw new Error(`a glyph library of version ${head.version}, this reader needs ${Lookup.PARAMS.version}`);
    // before anything in it is believed: a wrong count would keep expand() busy for minutes
    if (await sha256(rest) !== head.rest) throw new Error('the glyph library is damaged');
    const buf = expand(rest.subarray(head.body[0], head.body[0] + head.body[1]));
    if (await sha256(buf) !== head.sha256) throw new Error('the glyph library does not give back its glyphs.bin');
    const bundle = BlindOCR.parseBundleDir(buf), names = head.chunks.map(c => c.sets), { dir } = bundle;
    if (names.flat().join() !== [...dir.keys()].join()) throw new Error('the index in the glyph library is of other sets');
    const chunks = head.chunks.map(c => Lookup.unpack(rest.subarray(c.at, c.at + c.length)));
    return make(bundle, Lookup.joinChunks(chunks, names, buf, s => dir.get(s).off, s => dir.get(s)));
  }

  /** make(bundle, index) → a library of what a Node tool has open already (glyph-bundle.mjs readBundle, lookup-index.mjs loadIndex) */
  function make(bundle, index) {
    const open = bundle.dv ? bundle : { ...bundle, dv: view(bundle.buf) }, sets = new Map();
    const setOf = name => {
      if (!sets.has(name)) sets.set(name, BlindOCR.materializeSet(open, name));       // null for a name the bundle does not have
      return sets.get(name);
    };
    return { bundle: open, index, setOf, all: () => [...open.dir.keys()].map(setOf), unions: new Map() };
  }

  const api = { pack, open, make };
  if (node) module.exports = api;
  else root.OCRLibrary = api;
})(typeof self !== 'undefined' ? self : this);
