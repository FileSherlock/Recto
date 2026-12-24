// hidden-copies.mjs — copies of the text that a page does not show but the file
// still carries: text painted over in white, text outside the visible page,
// bookmark titles, replacement text inside a page's code, document properties,
// and the scan under a drawn bar. Counted and placed, never quoted.
//
// A bookmark or a title mostly repeats what a page says openly. It matters when
// it says more: `unseen` counts its words that stand on no page.

import { streamBytes, forEachResources } from './pdf-objects.mjs';

const isSpace = c => /\s/u.test(c);
const plain = s => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

/** The middle of a glyph, whichever way it is written. */
export const centerOf = g => [g.x + g.dir[0] * g.adv / 2 + 0.3 * g.size * g.dir[1], g.y + g.dir[1] * g.adv / 2 - 0.3 * g.size * g.dir[0]];
const within = (r, x, y, m = 0) => x > r[0] - m && x < r[2] + m && y > r[1] - m && y < r[3] + m;

/** Adds the words a page's text is made of to `words`. */
export function addWords(words, glyphs) {
  let word = '', last = null, broken = '';
  const close = () => {
    if (word) { words.add(word); for (const w of word.match(/[\p{L}\p{N}]+/gu) || []) words.add(w); }
    word = '';
  };
  for (const g of glyphs) {
    if (g.mode === 'clip') continue;
    if (last) {
      const dx = g.x - last.x, dy = g.y - last.y;
      const along = dx * last.dir[0] + dy * last.dir[1], across = Math.abs(dy * last.dir[0] - dx * last.dir[1]);
      if (across > 0.5 * last.size) {
        broken = /-$/.test(word) ? word.slice(0, -1) : '';      // a word divided at the line's end
        close();
        word = '';
      } else if (along - last.adv > 0.18 * last.size || along < -0.5 * last.size) close();
    }
    if (isSpace(g.c)) { if (broken && word) words.add(broken + word); broken = ''; close(); }
    else word += plain(g.c);
    last = g;
  }
  close();
}

/** How many words of `texts` stand on no page; null when the pages have no text to compare with. */
export function unseenWords(texts, words) {
  if (!words.size) return null;
  const out = new Set();
  for (const t of texts) for (const w of plain(t).match(/[\p{L}\p{N}]{3,}/gu) || []) if (!words.has(w)) out.add(w);
  return out.size;
}

/** Characters a later, opaque, light shape covers: white-out. A dark one is a bar. */
export function coveredText(walk, obscured) {
  const covers = walk.fills.filter(f => f.cover && f.alpha >= 0.99 && f.lum > 0.25);
  if (!covers.length) return 0;
  const key = g => `${g.c}|${Math.round(g.x)}|${Math.round(g.y)}`;
  const hidden = [], shown = new Set();
  for (const g of walk.glyphs) {
    const [x, y] = centerOf(g);
    const covered = covers.some(f => f.seq > g.seq && within(f.cover, x, y));
    // Exclude even a single covered character from neighbouring text and
    // anchors, independently of the minimum count for a document finding.
    if (covered) obscured?.add(g);
    if ((g.mode !== 'fill' && g.mode !== 'stroke') || g.alpha < 0.1 || isSpace(g.c)) continue;
    if (covered) hidden.push(g); else shown.add(key(g));
  }
  return hidden.filter(g => !shown.has(key(g))).length;      // drawn again on top: seen after all
}

/** Characters outside the part of the page a viewer shows. */
export function offPageText(walk, obscured) {
  return walk.glyphs.filter(g => {
    if (within(walk.bounds, ...centerOf(g), 1)) return false;
    obscured?.add(g);
    return (g.mode === 'fill' || g.mode === 'stroke') && !isSpace(g.c);
  }).length;
}

/** The titles of the bookmarks. */
export function bookmarkTitles(doc) {
  const titles = [], visit = (items, depth) => {
    for (const it of items || []) {
      if (titles.length >= 20000 || depth > 32) return;
      if (it.title) titles.push(it.title);
      visit(it.down, depth + 1);
    }
  };
  try { visit(doc.loadOutline(), 0); } catch { /* a damaged outline */ }
  return titles;
}

const latin1 = b => new TextDecoder('latin1').decode(b);
const utf16 = s => {
  if (!/^\xfe\xff/.test(s)) return s;
  let out = '';
  for (let i = 2; i + 1 < s.length; i += 2) out += String.fromCharCode(s.charCodeAt(i) << 8 | s.charCodeAt(i + 1));
  return out;
};
// A PDF string starting at s[i]: "(…)" or "<…>".
function stringAt(s, i) {
  if (s[i] === '<') {
    const hex = s.slice(i + 1, s.indexOf('>', i)).replace(/[^0-9a-f]/gi, '');
    return utf16((hex.match(/../g) || []).map(h => String.fromCharCode(parseInt(h, 16))).join(''));
  }
  let out = '', depth = 1;
  for (let k = i + 1; k < s.length; k++) {
    let c = s[k];
    if (c === '\\') {
      const oct = /^[0-7]{1,3}/.exec(s.slice(k + 1, k + 4));
      if (oct) { out += String.fromCharCode(parseInt(oct[0], 8) & 255); k += oct[0].length; continue; }
      c = s[++k];
      if (c !== '\n') out += { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[c] ?? c;
      continue;
    }
    if (c === '(') depth++;
    if (c === ')' && --depth === 0) break;
    out += c;
  }
  return utf16(out);
}

/** The replacement texts (/ActualText, /Alt, /E) in the pages' own code. */
export function inlineTexts(doc) {
  const texts = [], isNull = o => !o || o.isNull();
  const scan = stream => {
    let s;
    try { s = latin1(streamBytes(stream)); } catch { return; }
    if (!s.includes('/ActualText') && !s.includes('/Alt') && !s.includes('/E')) return;
    for (const m of s.matchAll(/\/(?:ActualText|Alt|E)\s*(?=\(|<[0-9A-Fa-f\s]*>)/g)) texts.push(stringAt(s, m.index + m[0].length));
  };
  forEachResources(doc, res => {
    const props = res.get('Properties');
    if (!isNull(props) && props.isDictionary()) props.forEach(p => {
      if (isNull(p) || !p.isDictionary()) return;
      for (const k of ['ActualText', 'Alt', 'E']) { const v = p.get(k); if (!isNull(v) && v.isString()) texts.push(v.asString()); }
    });
    const xo = res.get('XObject');
    if (!isNull(xo) && xo.isDictionary()) xo.forEach(x => { if (x.isStream() && !isNull(x.get('Subtype')) && x.get('Subtype').asName() === 'Form') scan(x); });
  });
  for (let i = 0, n = doc.countPages(); i < n; i++) {
    const c = doc.findPage(i).get('Contents');
    if (isNull(c)) continue;
    if (c.isArray()) c.forEach(scan); else if (c.isStream()) scan(c);
  }
  return texts.filter(t => t.trim());
}

/** Does something printed show in `rect` (page points) of a grey picture? Letters
 *  cross a row several times and differently from row to row; a bar in the scan
 *  itself, or bare paper, does not. */
export function printUnder({ gray, w, h, scale, origin }, rect) {
  const x0 = Math.max(0, Math.ceil((rect[0] - origin[0]) * scale) + 1), x1 = Math.min(w, Math.floor((rect[2] - origin[0]) * scale) - 1);
  const y0 = Math.max(0, Math.ceil((rect[1] - origin[1]) * scale) + 1), y1 = Math.min(h, Math.floor((rect[3] - origin[1]) * scale) - 1);
  if (x1 - x0 < 6 || y1 - y0 < 4) return false;
  const hist = new Uint32Array(256);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) hist[gray[y * w + x]]++;
  const at = share => { let n = share * (x1 - x0) * (y1 - y0); for (let v = 0; v < 256; v++) if ((n -= hist[v]) <= 0) return v; return 255; };
  const dark = at(0.01), light = at(0.95);
  if (light - dark < 60) return false;
  const mid = (light + dark) / 2;
  let rows = 0;
  for (let y = y0 + 1; y < y1; y++) {
    let cross = 0, differ = 0;
    for (let x = x0; x < x1; x++) {
      const v = gray[y * w + x] < mid;
      if (x > x0 && v !== (gray[y * w + x - 1] < mid)) cross++;
      if (v !== (gray[(y - 1) * w + x] < mid)) differ++;
    }
    if (cross >= 4 && differ >= 3) rows++;
  }
  return rows >= 3;
}
