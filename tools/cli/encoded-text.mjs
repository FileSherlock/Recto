// encoded-text.mjs — files printed as base64. A mail program that shows a
// message's source prints its attachments, or the whole message it answers, as
// line after line of base64. To a redactor that is noise; to a reader of the
// file it is the original, unredacted. Found from the page's letters alone
// (printed or read by OCR), and reported as pages, size and kind: never what
// the code says.

// A mail header's signatures (DKIM, ARC: five or six lines each) are base64 too,
// and copy nothing: a few lines that decode to nothing known are not reported.
const MIN_CHARS = 40, MIN_LINES = 3, MIN_UNKNOWN = 20;
const ALPHABET = /[A-Za-z0-9+/=]/g;

// A line of base64: no words, nearly every character in the alphabet (an OCR
// slips now and then), capitals, small letters and digits mixed as in code and
// nowhere else. `inside`: within a block a line may be one letter repeated
// (the zeros of a picture).
function isCode(text, inside = false) {
  const t = text.replace(/^[\s>|]+/, '').trimEnd(), s = t.replace(/\s/g, '');
  if (s.length < MIN_CHARS || t.split(/\s+/).length > 1 + s.length / 20) return false;
  if ((s.match(ALPHABET) || []).length < 0.95 * s.length || /[.?&=%_-][a-z]+=|:\/\//i.test(s)) return false;
  if (inside) return true;
  const share = re => (s.match(re) || []).length / s.length;
  return share(/[A-Z]/g) >= 0.2 && share(/[a-z]/g) >= 0.2 && share(/[0-9]/g) >= 0.04;
}

/** A page's lines as text, top to bottom: each glyph joins the line whose last
 *  one stands nearest its own height, so a scan fed in askew keeps its lines whole. */
function linesOf(glyphs) {
  const rows = { i: [], v: [] };
  const level = glyphs.filter(g => g.mode !== 'clip' && (g.dir ? g.dir[0] > 0.99 : g.horizontal)).sort((a, b) => a.x - b.x);
  for (const g of level) {
    const all = rows[g.mode === 'invisible' ? 'i' : 'v'];
    let best = null, off = 0.4 * g.size;
    for (const r of all) { const d = Math.abs(r[r.length - 1].y - g.y); if (d < off) { off = d; best = r; } }
    if (best) best.push(g); else all.push([g]);
  }
  return [...rows.i, ...rows.v].map(r => {
    let text = '';
    r.forEach((g, i) => {
      const p = r[i - 1];
      if (p && !/\s$/.test(text) && g.x - (p.x + p.adv) > 0.8 * g.size) text += ' ';
      text += g.c;
    });
    return { y: r[0].y, seen: r[0].mode !== 'invisible', text };
  }).sort((a, b) => a.seen - b.seen || a.y - b.y);
}

/** The lines of code on one page: strings of the alphabet, or none. */
export function encodedLines(glyphs) {
  const out = [];
  let run = [];
  const close = () => { if (run.length >= MIN_LINES) out.push(...run); run = []; };
  for (const l of linesOf(glyphs)) {
    if (isCode(l.text, run.length > 0)) run.push(l.text.replace(/^[\s>|]+/, '').replace(/\s/g, ''));
    else if (run.length && l.text.trim().length > 1) close();
  }
  close();
  return out;
}

const MAGIC = [[/^JVBER/, 'pdf'], [/^(\/9j\/|iVBOR|R0lG|Qk|SUkq|TU0A)/, 'image'], [/^(UEsD|0M8R)/, 'office_or_zip'], [/^e1xydG/, 'text']];
const decode = s => { try { return atob(s.replace(/[^A-Za-z0-9+/]/g, 'A')); } catch { return ''; } };
const PIECE = 8;   // characters: six bytes

// How much of the code reads as words. An OCR drops letters, and after a dropped
// letter the rest of the line is out of step: so short pieces are decoded, each
// in the four steps there are. Of a picture's bytes 1 piece in 100 comes out as
// text in one of them, of a mail's nearly every one without a misread letter.
function readableShare(lines) {
  let pieces = 0, read = 0;
  for (const l of lines) for (let i = 0; i + PIECE + 3 <= l.length; i += PIECE) {
    pieces++;
    for (let k = 0; k < 4; k++) if (/^[\t\r\n -~]{6}$/.test(decode(l.slice(i + k, i + k + PIECE)))) { read++; break; }
  }
  return pieces ? read / pieces : 0;
}

/** What the code is: 'text' (a mail, a letter: whatever reads as words), 'pdf',
 *  'image', 'office_or_zip' or 'unknown'. */
export function encodedKind(lines) {
  if (readableShare(lines) >= 0.5) return 'text';
  for (const l of lines.slice(0, 3)) for (const [re, kind] of MAGIC) if (re.test(l)) return kind;
  return 'unknown';
}

/** All pages together: null, or { pages, lines, bytes, kind }. */
export function encodedCopy(byPage) {
  const pages = [...byPage].filter(([, l]) => l.length).sort((a, b) => a[0] - b[0]);
  if (!pages.length) return null;
  const lines = pages.flatMap(([, l]) => l);
  const kind = encodedKind(lines);
  if (kind === 'unknown' && lines.length < MIN_UNKNOWN) return null;
  return { pages: pages.map(([p]) => p).slice(0, 20), lines: lines.length, bytes: Math.round(0.75 * lines.reduce((n, l) => n + l.length, 0)), kind };
}
