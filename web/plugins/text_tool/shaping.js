// shaping.js — text measurement with HarfBuzz, in the browser.
//
// Two calls, a request object in and a response object out:
//
//   await Shaping.widths({ strings, family, bold, italic, size, scale, kerning,
//                          ligatures, force_uppercase, space_width })
//       → { results: [{ text, width, chars: [{ c, x }] }] }
//   await Shaping.widths({ …, report: true })
//       → the same, plus each result's `missing` (the characters the face has
//         no glyph for — they measured as its .notdef) and `face`: { file,
//         family, style, substitute } — the face that measured, and whether it
//         is another than the one asked for (no such family, or no such style)
//   await Shaping.widths({ …, chars: false })
//       → the widths alone, for lists of thousands
//   await Shaping.widths({ strings: [text], …, mode: 'justified', block_w })
//       → { space_width }
//   await Shaping.fontMetrics({ family, bold, italic, size_px })
//       → { family, bold, italic, file, sizePx, upem, space, adv, kern, missing } | null
//   await Shaping.faceMetrics({ family, bold, italic })
//       → { family, bold, italic, file, upem, ascender, descender, lineGap, capHeight,
//           xHeight, underlinePos/Size, strikePos/Size, superSize/Offset, subSize/Offset,
//           space, features: [OpenType tags] } | null      (font units)
//
// `size` is in POINTS and `scale` is px-per-pt as a percentage (GEO.docScale());
// `family` is resolved through the font catalogue with fixed fallbacks
// (bold italic → bold → italic → regular → Times New Roman), and the
// legacy `font: 'times.ttf'` file form still works.
//
// HarfBuzz is vendor/harfbuzz (harfbuzzjs 1.6.1 = HarfBuzz 14.4.0, the version
// the goldens were recorded with). Its build leaves out the legacy `kern`
// TABLE — and the old Windows faces (Times New Roman, Arial, Georgia, …) kern
// through nothing else. applyKernTable() below does what HarfBuzz's kern
// machine does with that table, under HarfBuzz's own condition (kerning asked
// for, and no `kern` feature in GPOS for the text's script); tests/shaping.test.mjs holds the result
// to the recorded reference numbers, digit for digit.
//
// A classic script. The measuring core (ShapingCore) has no DOM in it, so the
// node tests load this very file; the browser glue at the bottom adds
// window.Shaping over the font catalogue and fetch().
(function () {
  const FALLBACK_FAMILY = 'Times New Roman';
  const STYLE_CHAIN = {
    bolditalic: ['bolditalic', 'bold', 'italic', 'regular'],
    bold: ['bold', 'regular'],
    italic: ['italic', 'regular'],
    regular: ['regular'],
  };
  const styleKey = (bold, italic) => bold && italic ? 'bolditalic' : bold ? 'bold' : italic ? 'italic' : 'regular';

  // The characters a metrics table covers (font_metrics.py CHARS).
  const CHARS = [
    ...Array.from({ length: 0x7f - 0x21 }, (_, i) => String.fromCharCode(0x21 + i)),
    ...'‘’“”–—•…§©®°±·',
    ...'ÀÁÂÄÇÉÈÊËÍÎÏÑÓÔÖÚÛÜß',
    ...'àáâäçéèêëíîïñóôöúûüÿ',
    'ﬁ', 'ﬂ',
  ];

  // Python's round(x, 6) for a pixel size (exact ties do not occur in practice).
  const round6 = x => Number(x.toFixed(6));

  // ── the legacy kern table ────────────────────────────────────────────────

  // OpenType `kern`, version 0: horizontal format-0 subtables → one Map per
  // subtable, keyed left << 16 | right. Anything else (Apple's version 1,
  // format 2, cross-stream or minimum subtables) is left alone, as rare as it
  // is in the faces a document names.
  function parseKernTable(bytes) {
    if (!bytes || bytes.byteLength < 4) return [];
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint16(0) !== 0) return [];
    const subtables = [];
    let offset = 4;
    for (let t = 0, n = dv.getUint16(2); t < n && offset + 14 <= dv.byteLength; t++) {
      const length = dv.getUint16(offset + 2), coverage = dv.getUint16(offset + 4);
      const format = coverage >> 8, horizontal = coverage & 1, minimum = coverage & 2, crossStream = coverage & 4;
      if (format === 0 && horizontal && !minimum && !crossStream) {
        const nPairs = dv.getUint16(offset + 6), pairs = new Map();
        for (let i = 0, p = offset + 14; i < nPairs && p + 6 <= dv.byteLength; i++, p += 6)
          pairs.set(dv.getUint16(p) * 65536 + dv.getUint16(p + 2), dv.getInt16(p + 4));
        subtables.push(pairs);
      }
      if (!length) break;
      offset += length;
    }
    return subtables;
  }

  // The OpenType script HarfBuzz will shape a string in (guess_segment_properties:
  // the first character that has a script), for the scripts these faces cover.
  const SCRIPTS = [['latn', /\p{Script=Latin}/u], ['cyrl', /\p{Script=Cyrillic}/u], ['grek', /\p{Script=Greek}/u],
                   ['arab', /\p{Script=Arabic}/u], ['hebr', /\p{Script=Hebrew}/u], ['thai', /\p{Script=Thai}/u],
                   ['armn', /\p{Script=Armenian}/u]];
  function scriptOf(text) {
    for (const ch of text)
      for (const [tag, re] of SCRIPTS) if (re.test(ch)) return tag;
    return 'latn';
  }

  // Does GPOS kern this script? HarfBuzz looks the `kern` feature up in the
  // script it chose (the text's, else DFLT, dflt, latn) under the default
  // language — a face may kern Arabic through GPOS and Latin through the
  // `kern` table (Tahoma does).
  function gposKerns(hbFace, script) {
    const scripts = hbFace.getTableScriptTags('GPOS');
    const index = [script, 'DFLT', 'dflt', 'latn'].map(tag => scripts.indexOf(tag)).find(i => i >= 0);
    if (index === undefined) return false;
    return hbFace.getLanguageFeatureTags('GPOS', index, 0xFFFF).includes('kern');
  }

  // The letters a width is added up for from a table (createShaper, tabled):
  // Latin with its accents, figures and the usual signs, each one glyph that
  // stands where it is typed. Left out is what HarfBuzz treats by rules of its
  // own: the soft hyphen, marks, other scripts.
  const PLAIN = [[0x20, 0x7e], [0xa0, 0xac], [0xae, 0x17f], [0x2010, 0x2026]].flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i));
  const PLACE = new Int16Array(0x2027).fill(-1);
  PLAIN.forEach((cp, i) => { PLACE[cp] = i; });
  const LATIN = Uint8Array.from(PLAIN, cp => /\p{Script=Latin}/u.test(String.fromCharCode(cp)));

  const isMark = cp => /\p{M}/u.test(String.fromCodePoint(cp));

  // hb_kern_machine_t::kern — for each glyph and the next one that is not a
  // mark, the pair's value is split over the two advances: the first half
  // (kern >> 1) closes the left glyph, the rest moves the right one.
  function applyKernTable(subtables, glyphs, codePoints) {
    for (const pairs of subtables) {
      for (let i = 0; i < glyphs.length;) {
        let j = i + 1;
        while (j < glyphs.length && isMark(codePoints[glyphs[j].cluster] ?? 0)) j++;
        if (j >= glyphs.length) break;
        const kern = pairs.get(glyphs[i].gid * 65536 + glyphs[j].gid);
        if (kern) {
          const kern1 = kern >> 1;
          glyphs[i].advance += kern1;
          glyphs[j].advance += kern - kern1;
        }
        i = j;
      }
    }
  }

  // ── the shaper ───────────────────────────────────────────────────────────

  // hb        the harfbuzzjs module
  // catalogue { families: [{ family, files, present }], default } (generated/fonts.json)
  // loadFont  file name → Promise<Uint8Array | ArrayBuffer>
  function createShaper({ hb, catalogue, loadFont }) {
    const families = new Map((catalogue.families || []).map(f => [f.family.toLowerCase(), f]));
    const faces = new Map();          // file → Promise<face record>
    const metricsCache = new Map();   // file|size → table

    // fonts.resolve(): the file for (family, bold, italic), through the
    // family's styles and finally the fallback family; null when nothing fits.
    function resolve(family, bold, italic) {
      const fam = families.get((family || '').trim().toLowerCase()) || families.get(FALLBACK_FAMILY.toLowerCase());
      if (!fam) return null;
      for (const key of STYLE_CHAIN[styleKey(bold, italic)])
        if (fam.files?.[key] && fam.present?.[key]) return fam.files[key];
      return fam.family !== FALLBACK_FAMILY ? resolve(FALLBACK_FAMILY, bold, italic) : null;
    }

    // The family and style a face file is, and whether it is the one a request
    // asked for: another family (none of that name is installed) or another
    // style (a family without the bold) is a substitute.
    function faceOf(file, request) {
      for (const fam of families.values())
        for (const [style, f] of Object.entries(fam.files || {}))
          if (f === file) {
            const asked = request.family ? String(request.family).trim().toLowerCase() : null;
            const substitute = asked != null && (fam.family.toLowerCase() !== asked || style !== styleKey(!!request.bold, !!request.italic));
            return { file, family: fam.family, style, substitute };
          }
      return { file, family: null, style: null, substitute: !!request.family };
    }

    // fonts.resolve_file(): the legacy `font: 'times.ttf'` form.
    function resolveFile(name) {
      if (!name) return null;
      for (const fam of families.values())
        for (const [key, file] of Object.entries(fam.files || {}))
          if (fam.present?.[key] && (file === name || file === `${name}.ttf`)) return file;
      return null;
    }

    function face(file) {
      if (!faces.has(file)) faces.set(file, (async () => {
        const data = await loadFont(file);
        const hbFace = new hb.Face(new hb.Blob(data instanceof Uint8Array ? data : new Uint8Array(data)));
        const gposKern = new Map();                     // script tag → GPOS has a kern feature for it
        return { file, hbFace, font: new hb.Font(hbFace), upem: hbFace.upem, gposKern,
                 kernTable: parseKernTable(hbFace.referenceTable('kern')), buffer: new hb.Buffer() };
      })());
      return faces.get(file);
    }

    // Shape one string: [{ gid, cluster, advance }] in font units, clusters
    // counting code points (as Python strings do).
    // latin: as part of a Latin text, whatever these characters are by themselves.
    function shape(rec, text, { kern, ligatures = true, plain = false, latin = false }) {
      const codePoints = Array.from(text, c => c.codePointAt(0));
      const features = [new hb.Feature('kern', kern ? 1 : 0)];
      if (!ligatures || plain) features.push(new hb.Feature('liga', 0), new hb.Feature('clig', 0));
      if (plain) features.push(new hb.Feature('calt', 0), new hb.Feature('dlig', 0));
      const buffer = rec.buffer;
      buffer.reset();
      buffer.addCodePoints(codePoints);
      buffer.guessSegmentProperties();
      if (latin) buffer.setScript('Latn');
      hb.shape(rec.font, buffer, features);
      const infos = buffer.getGlyphInfos(), positions = buffer.getGlyphPositions();
      const glyphs = infos.map((info, i) => ({ gid: info.codepoint, cluster: info.cluster, advance: positions[i].xAdvance }));
      if (kern && rec.kernTable.length) {
        const script = scriptOf(text);
        if (!rec.gposKern.has(script)) rec.gposKern.set(script, gposKerns(rec.hbFace, script));
        if (!rec.gposKern.get(script)) applyKernTable(rec.kernTable, glyphs, codePoints);
      }
      return { glyphs, codePoints };
    }

    // The widths of a face as numbers, so that a list of names is added up and
    // not shaped name by name. Filled from what HarfBuzz itself says of one
    // letter and of two side by side, when they first turn up: whole font
    // units, what each letter is wide and what a neighbour adds to either of
    // the two. A text in it comes out as HarfBuzz has it, to the last digit
    // (tests/width-table.test.mjs: every face, every three characters of a set,
    // the name lists). A pair that is no such sum, a ligature or a letter that
    // changes its shape beside another, is marked, and a text with one is shaped.
    const N = PLAIN.length, SUM = 1, SHAPED = 2;
    function tableOf(rec, kern, ligatures, latin) {
      const key = `${+kern}${+ligatures}${+latin}`;
      rec.tables ??= new Map();
      if (!rec.tables.has(key)) rec.tables.set(key, { options: { kern, ligatures, latin }, known: new Uint8Array(N), gid: new Int32Array(N), adv: new Int32Array(N),
        pair: new Uint8Array(N * N), left: new Int16Array(N * N), right: new Int16Array(N * N) });
      return rec.tables.get(key);
    }
    function learnOne(rec, t, a) {
      const { glyphs } = shape(rec, String.fromCharCode(PLAIN[a]), t.options);
      t.known[a] = glyphs.length === 1 ? SUM : SHAPED;
      if (glyphs.length === 1) { t.gid[a] = glyphs[0].gid; t.adv[a] = glyphs[0].advance; }
    }
    function learnPair(rec, t, a, b) {
      const { glyphs: [p, q, more] } = shape(rec, String.fromCharCode(PLAIN[a], PLAIN[b]), t.options), at = a * N + b;
      const plain = p && q && !more && p.cluster === 0 && q.cluster === 1 && p.gid === t.gid[a] && q.gid === t.gid[b];
      t.pair[at] = plain ? SUM : SHAPED;
      if (plain) { t.left[at] = p.advance - t.adv[a]; t.right[at] = q.advance - t.adv[b]; }
    }
    // → glyphs as shape() has them, in two arrays used again by the next call:
    //   { n, gids, advances }; null: this text has to be shaped
    const gids = [], advances = [], places = [];
    function tabled(rec, text, { kern, ligatures }) {
      const n = text.length;
      let latin = false;
      for (let i = 0; i < n; i++) {
        const cp = text.charCodeAt(i), at = cp < PLACE.length ? PLACE[cp] : -1;
        if (at < 0) return null;
        places[i] = at;
        latin ||= LATIN[at] === 1;
      }
      const t = tableOf(rec, kern, ligatures, latin);
      for (let i = 0, before = -1; i < n; i++) {
        const at = places[i];
        if (!t.known[at]) learnOne(rec, t, at);
        if (t.known[at] === SHAPED) return null;
        gids[i] = t.gid[at];
        advances[i] = t.adv[at];
        if (i) {
          const pair = before * N + at;
          if (!t.pair[pair]) learnPair(rec, t, before, at);
          if (t.pair[pair] === SHAPED) return null;
          advances[i - 1] += t.left[pair];
          advances[i] += t.right[pair];
        }
        before = at;
      }
      return { n, gids, advances };
    }

    const spaceGlyph = (rec, kern) => shape(rec, ' ', { kern }).glyphs[0]?.gid ?? null;

    function facePath(request) {
      if (request.family) return resolve(request.family, !!request.bold, !!request.italic);
      return resolveFile(String(request.font || '')) || resolve(catalogue.default || FALLBACK_FAMILY, false, false);
    }

    // POST /widths
    async function widths(request) {
      const strings = request.strings || [];
      const file = facePath(request);
      const fail = error => ({ results: strings.map(text => ({ text, width: 0, error })) });
      if (!file) return request.mode === 'justified' ? { space_width: null } : fail(`Font ${request.family || request.font} not found`);

      const size = Number(request.size || 12);
      const scaleFactor = Number(request.scale || 133) / 100.0;
      const upper = !!request.force_uppercase;
      const kern = request.kerning === undefined ? true : !!request.kerning;
      const ligatures = request.ligatures === undefined ? true : !!request.ligatures;
      const spaceWidth = request.space_width == null ? null : Number(request.space_width);

      let rec;
      try { rec = await face(file); } catch (e) { return request.mode === 'justified' ? { space_width: null } : fail(String(e?.message || e)); }
      const spaceGid = spaceGlyph(rec, kern);

      if (request.mode === 'justified') {
        // the space width that makes the shaped line exactly block_w wide
        const blockW = Number(request.block_w || 0), text = strings[0] || '';
        if (!text || !(blockW > 0) || spaceGid === null) return { space_width: null };
        let other = 0.0, spaces = 0;
        for (const g of shape(rec, upper ? text.toUpperCase() : text, { kern }).glyphs) {
          if (g.gid === spaceGid) spaces += 1;
          else other += (g.advance / rec.upem) * size * scaleFactor;
        }
        return { space_width: spaces ? Math.max(0.0, (blockW - other) / spaces) : null };
      }

      const report = !!request.report, pens = request.chars !== false;
      const results = strings.map(text => {
        if (!text) return report ? { text, width: 0, missing: [] } : { text, width: 0 };
        const own = upper ? text.toUpperCase() : text, sum = tabled(rec, own, { kern, ligatures });
        if (sum) {
          let total = 0;
          const chars = pens ? [] : null, missing = [];
          for (let i = 0; i < sum.n; i++) {
            const gid = sum.gids[i];
            if (chars) chars.push({ c: own[i], x: total });
            if (report && gid === 0 && !missing.includes(own[i])) missing.push(own[i]);
            total += (spaceWidth !== null && spaceGid !== null && gid === spaceGid) ? spaceWidth : (sum.advances[i] / rec.upem) * size * scaleFactor;
          }
          return { text, width: total, ...(chars ? { chars } : {}), ...(report ? { missing } : {}) };
        }
        const { glyphs, codePoints } = shape(rec, own, { kern, ligatures });
        let total = 0;
        const chars = [], missing = [];
        for (const g of glyphs) {
          const c = g.cluster < codePoints.length ? String.fromCodePoint(codePoints[g.cluster]) : '';
          chars.push({ c, x: total });
          if (report && g.gid === 0 && !missing.includes(c)) missing.push(c);
          total += (spaceWidth !== null && spaceGid !== null && g.gid === spaceGid)
            ? spaceWidth
            : (g.advance / rec.upem) * size * scaleFactor;
        }
        return { text, width: total, ...(pens ? { chars } : {}), ...(report ? { missing } : {}) };
      });
      return report ? { results, face: faceOf(file, request) } : { results };
    }

    // GET /font-metrics: the face's own advances and every kern pair at one
    // pixel size, ligatures off — the table a page's pens are judged against.
    async function fontMetrics({ family, bold, italic, size_px }) {
      family = family || catalogue.default || FALLBACK_FAMILY;
      bold = bold === true || bold === 1 || bold === '1';
      italic = italic === true || italic === 1 || italic === '1';
      const sizePx = round6(Number(size_px || 16));
      if (!(sizePx > 0 && sizePx <= 512)) return null;
      const file = resolve(family, bold, italic);
      if (!file) return null;

      const key = `${file}|${sizePx}`;
      if (!metricsCache.has(key)) {
        const rec = await face(file);
        const measure = (text, kern) => {
          const { glyphs } = shape(rec, text, { kern, plain: true });
          let units = 0;
          for (const g of glyphs) units += g.advance;
          return { width: units / rec.upem * sizePx, gids: glyphs.map(g => g.gid) };
        };
        const adv = {}, missing = [];
        for (const ch of CHARS) {
          const m = measure(ch, false);
          if (m.gids.length && m.gids[0] !== 0) adv[ch] = m.width; else missing.push(ch);
        }
        const kern = {}, present = Object.keys(adv);
        for (const a of present)
          for (const b of present) {
            const m = measure(a + b, true);
            if (m.gids.length !== 2) continue;      // a substitution happened despite the flags: not a plain pair
            const k = m.width - adv[a] - adv[b];
            if (Math.abs(k) > 1e-6) kern[a + b] = k;
          }
        metricsCache.set(key, { file, sizePx, upem: rec.upem, space: measure(' ', false).width, adv, kern, missing });
      }
      return { family, bold, italic, ...metricsCache.get(key) };
    }

    // The face's vertical metrics and the OpenType features it carries, in
    // font units (divide by upem): what a text frame places its first
    // baseline, its leading and its decorations with, and what the
    // Typography panel offers. HarfBuzz's own metrics with their fallbacks
    // (hb_ot_metrics_get_position_with_fallback): the ascender is OS/2's
    // typo value when the face says USE_TYPO_METRICS, else hhea's.
    async function faceMetrics({ family, bold, italic }) {
      bold = bold === true || bold === 1 || bold === '1';
      italic = italic === true || italic === 1 || italic === '1';
      const file = resolve(family || catalogue.default || FALLBACK_FAMILY, bold, italic);
      if (!file) return null;
      const rec = await face(file);
      if (!rec.metrics) {
        const T = hb.MetricsTag, at = tag => rec.font.getMetricPositionWithFallback(tag);
        const ext = rec.font.hExtents();
        const tags = table => { try { return rec.hbFace.getTableFeatureTags(table); } catch { return []; } };
        // The tables' own values, the ones Affinity sets text with: hhea's line
        // spacing, post's underline, OS/2's strikeout, typographic values and
        // (version ≥ 2) x and cap height. null where the face has no table.
        const table = (tag, len) => {
          const b = rec.hbFace.referenceTable(tag);
          return b && b.byteLength >= len ? new DataView(b.buffer, b.byteOffset, b.byteLength) : null;
        };
        const hhea = table('hhea', 10), post = table('post', 12), os2 = table('OS/2', 78);
        const os2v2 = os2 && os2.getUint16(0) >= 2 && os2.byteLength >= 90;
        // and what the outlines say: the tops of H, x and l, the bottom of q
        const top = ch => { const g = rec.font.glyph(ch.codePointAt(0)); const e = g ? rec.font.glyphExtents(g) : null; return e ? e.yBearing : null; };
        const bottom = ch => { const g = rec.font.glyph(ch.codePointAt(0)); const e = g ? rec.font.glyphExtents(g) : null; return e ? e.yBearing + e.height : null; };
        rec.metrics = {
          file, upem: rec.upem,
          ascender: ext.ascender, descender: ext.descender, lineGap: ext.lineGap,
          hheaAscender: hhea ? hhea.getInt16(4) : null, hheaDescender: hhea ? hhea.getInt16(6) : null, hheaLineGap: hhea ? hhea.getInt16(8) : null,
          postUnderlinePosition: post ? post.getInt16(8) : null, postUnderlineThickness: post ? post.getInt16(10) : null,
          os2StrikeoutSize: os2 ? os2.getInt16(26) : null, os2StrikeoutPosition: os2 ? os2.getInt16(28) : null,
          typoAscender: os2 ? os2.getInt16(68) : null, typoDescender: os2 ? os2.getInt16(70) : null, typoLineGap: os2 ? os2.getInt16(72) : null,
          winAscent: os2 ? os2.getUint16(74) : null, winDescent: os2 ? os2.getUint16(76) : null,
          os2XHeight: os2v2 ? os2.getInt16(86) : null, os2CapHeight: os2v2 ? os2.getInt16(88) : null,
          topH: top('H'), topX: top('x'), topL: top('l'), bottomQ: bottom('q'),
          capHeight: at(T.CAP_HEIGHT), xHeight: at(T.X_HEIGHT),
          underlinePos: at(T.UNDERLINE_OFFSET), underlineSize: at(T.UNDERLINE_SIZE),
          strikePos: at(T.STRIKEOUT_OFFSET), strikeSize: at(T.STRIKEOUT_SIZE),
          superSize: at(T.SUPERSCRIPT_EM_Y_SIZE), superOffset: at(T.SUPERSCRIPT_EM_Y_OFFSET),
          subSize: at(T.SUBSCRIPT_EM_Y_SIZE), subOffset: at(T.SUBSCRIPT_EM_Y_OFFSET),
          space: shape(rec, ' ', { kern: false, plain: true }).glyphs[0]?.advance ?? rec.upem / 4,
          features: [...new Set([...tags('GSUB'), ...tags('GPOS')])].sort(),
        };
      }
      return { family, bold, italic, ...rec.metrics };
    }

    // The Word model positions unshaped glyphs. Only use the requested
    // face, and only when the PDF writer can embed the same TrueType file.
    //   → advance(c), a letter's width in ems, with what the face says of
    //     letters side by side, as Word reads it, ems too:
    //       advance.kern(a, b)        what b stands further from a than a is wide
    //       advance.openKern(a, b)    the same where ligatures are on as well
    //       advance.ligature(text, i) { n, em }: n letters from i on are one
    //                                 glyph; null: they are not
    //     a, b: one letter each, or the letters of a ligature.
    // With kerning alone Word takes the pairs HarfBuzz takes. With ligatures on
    // it goes by OpenType: a face whose GPOS kerns any script at all is then
    // kerned by GPOS only, so Tahoma, which kerns Arabic there and Latin in the
    // old table, is not (measured on Word 365's files, 9 faces).
    async function wordFace(request) {
      const file = resolve(request.family, request.bold, request.italic);
      if (!file || !/\.ttf$/i.test(file) || faceOf(file, request).substitute) return null;
      const rec = await face(file), { font, upem } = rec;
      if (!rec.word) {
        const total = (text, options) => { const { glyphs } = shape(rec, text, options); return { n: glyphs.length, units: glyphs.reduce((sum, g) => sum + g.advance, 0) }; };
        const kept = (map, key, make) => { if (!map.has(key)) map.set(key, make()); return map.get(key); };
        const pairs = new Map(), openPairs = new Map(), joined = new Map();
        const advance = c => {
          const gid = font.glyph(c.codePointAt(0));
          return gid ? font.glyphHAdvance(gid) / upem : null;
        };
        const between = (a, b, plain) => {
          const on = total(a + b, { kern: true, plain }), off = total(a + b, { kern: false, plain });
          return on.n === off.n ? (on.units - off.units) / upem : 0;
        };
        const openKerned = !rec.kernTable.length || rec.hbFace.getTableScriptTags('GPOS').every((_, i) => !rec.hbFace.getLanguageFeatureTags('GPOS', i, 0xFFFF).includes('kern'));
        advance.kern = (a, b) => kept(pairs, `${a}|${b}`, () => between(a, b, true));
        advance.openKern = (a, b) => kept(openPairs, `${a}|${b}`, () => (openKerned || gposKerns(rec.hbFace, 'latn') ? between(a, b, false) : 0));
        const glyphOf = letters => kept(joined, letters, () => { const g = total(letters, { kern: false }); return g.n === 1 ? g.units / upem : null; });
        advance.ligature = (text, i) => {
          const [a, b, c] = [text[i], text[i + 1], text[i + 2]];
          if (!b || !/\p{L}/u.test(a) || !/\p{L}/u.test(b)) return null;
          const two = glyphOf(a + b), three = c && (two != null || a + b === 'ff') ? glyphOf(a + b + c) : null;
          return three != null ? { n: 3, em: three } : two != null ? { n: 2, em: two } : null;
        };
        rec.word = advance;
      }
      return rec.word;
    }

    return { widths, fontMetrics, faceMetrics, wordFace, resolve, face, shape, tabled };
  }

  globalThis.ShapingCore = { createShaper, parseKernTable, CHARS, PLAIN };

  // ── browser glue: window.Shaping ─────────────────────────────────────────

  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  let shaper = null;
  function ready() {
    if (!shaper) shaper = (async () => {
      const absolute = path => new URL(assetURL(path), document.baseURI).href;
      const [hb, catalogue] = await Promise.all([
        import(absolute('vendor/harfbuzz/index.mjs')),
        fetch('generated/fonts.json', { cache: 'no-cache' }).then(r => r.json()),
      ]);
      const byFile = new Map();
      for (const fam of catalogue.families || [])
        for (const [style, file] of Object.entries(fam.files || {})) byFile.set(file, fam.hashes?.[style]);
      const loadFont = async file => {
        const v = byFile.get(file);
        const r = await fetch(`${catalogue.static}${file}${v ? `?v=${v}` : ''}`);   // the URL the @font-face rule uses: one download
        if (!r.ok) throw new Error(`${file}: ${r.status}`);
        return new Uint8Array(await r.arrayBuffer());
      };
      return createShaper({ hb, catalogue, loadFont });
    })();
    return shaper;
  }

  window.Shaping = {
    widths: async request => (await ready()).widths(request),
    fontMetrics: async request => (await ready()).fontMetrics(request),
    wordFace: async request => (await ready()).wordFace(request),
    faceMetrics: async request => (await ready()).faceMetrics(request),
  };
})();
