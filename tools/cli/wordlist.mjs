// wordlist.mjs — the word lists the audit counts against ("how many words
// would fit this gap"). One entry per line; UTF-8, or Latin-1 when the file
// is not valid UTF-8 (hunspell .dic files often are); "#" starts a comment,
// hunspell flags ("Wort/SN") and a leading count line are dropped. Every
// entry is also tried capitalised (German nouns, names at a sentence start).

import fs from 'node:fs';
import path from 'node:path';

export function readWordlist(file) {
  const bytes = fs.readFileSync(file);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { text = new TextDecoder('latin1').decode(bytes); }
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let w = lines[i];
    const hash = w.indexOf('#');
    if (hash === 0) continue;
    w = w.split('/')[0].trim();
    if (!w || (i === 0 && /^\d+$/.test(w))) continue;
    out.push(w);
  }
  return out;
}

// Word lists a Recto install ships: web/plugins/*/words*.txt.
export function defaultWordlists(root) {
  const dir = path.join(root, 'web', 'plugins');
  const found = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return found; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    let files = [];
    try { files = fs.readdirSync(path.join(dir, e.name)); } catch { continue; }
    for (const f of files.sort()) if (/^words.*\.txt$/i.test(f) && !/licen[cs]e/i.test(f)) found.push(path.join(dir, e.name, f));
  }
  return found;
}

// → { words: string[] (unique, with capitalised forms), names: [file basenames], entries }
export function loadWordlists(files) {
  const set = new Set();
  let entries = 0;
  for (const file of files) {
    for (const w of readWordlist(file)) {
      entries++;
      set.add(w);
      const cap = w[0].toLocaleUpperCase('de-CH') + w.slice(1);
      if (cap !== w) set.add(cap);
    }
  }
  return { words: [...set], names: files.map(f => path.basename(f)), entries };
}
