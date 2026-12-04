// wordlist-parse.mjs — browser-safe word-list decoding and merging (no node:fs),
// matching tools/cli/wordlist.mjs line for line.

export function parseWordlistBytes(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { text = new TextDecoder('latin1').decode(buf); }
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let w = lines[i];
    if (w.indexOf('#') === 0) continue;
    w = w.split('/')[0].trim();
    if (!w || (i === 0 && /^\d+$/.test(w))) continue;
    out.push(w);
  }
  return out;
}

export function mergeWordlists(lists) {
  const set = new Set();
  let entries = 0;
  const names = [];
  for (const { name, bytes } of lists) {
    names.push(name);
    for (const w of parseWordlistBytes(bytes)) {
      entries++;
      set.add(w);
      const cap = w[0].toLocaleUpperCase('de-CH') + w.slice(1);
      if (cap !== w) set.add(cap);
    }
  }
  return { words: [...set], names, entries };
}
