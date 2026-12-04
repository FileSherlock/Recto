#!/usr/bin/env node
// recto-cli.mjs — Recto on the command line, for people, scripts and AI agents.
//
//   node tools/recto-cli.mjs profile <file.pdf> [options]   how the PDF was made, what it carries besides the page
//   node tools/recto-cli.mjs audit   <file.pdf> [options]   pre-release check of every redaction bar and the document
//   node tools/recto-cli.mjs schema  [profile|audit]        the output's fields and every finding code
//   node tools/recto-cli.mjs help
//
// Output is one JSON object on stdout (or a short text summary with --text).
// Exit codes: 0 done (whatever was found), 1 error (a JSON error object on
// stdout), 2 usage, 3 --fail-on threshold reached.
//
// The audit reports what a reader could still learn and how to fix it; it
// never proposes what a bar hides. See guide/cli/README.md.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CliError } from './cli/analyze.mjs';
import { SEVERITIES, rank, catalogueFor } from './cli/findings.mjs';
import { defaultWordlists, loadWordlists } from './cli/wordlist.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
export const VERSION = '1.0.0';
const TOOL = 'recto-cli';

const USAGE = `recto-cli ${VERSION} — Recto on the command line (JSON out)

Usage
  node tools/recto-cli.mjs profile <file.pdf> [--pages 1-3,7] [--lang en|de]
  node tools/recto-cli.mjs audit   <file.pdf> [--pages …] [--lang en|de] [--wordlist <file>[,<file>…]] [--no-wordlist] [--fail-on high]
  node tools/recto-cli.mjs schema  [profile|audit] [--lang en|de]
  node tools/recto-cli.mjs help

Commands
  profile   How the PDF was made (Word export, Print to PDF, scan + OCR, …), its fonts and what their
            embedded subsets still contain, metadata, saved versions, comments, attachments, layers,
            thumbnails, tags, unused objects.
  audit     Everything profile checks, plus every redaction bar: text still under it, whether the
            width of what it hides can be measured, and how many words of a word list would fit.
            Reports risks and fixes, never candidate words.
  schema    Field descriptions and the finding catalogue, as JSON.

Options
  --pages <list>     Only these pages for the per-page work (fonts and document checks always see the whole file)
  --lang en|de       Language of titles, details and fixes (codes and field names stay English)
  --wordlist <f,…>   Word list(s) for the fit count, one word per line (default: web/plugins/*/words*.txt)
  --no-wordlist      Skip the fit count
  --fail-on <sev>    Exit with code 3 when anything is at least this severe (critical, high, medium, low)
  --text             A short text summary instead of JSON
  --compact          JSON on one line

Exit codes: 0 done, 1 error (JSON error object on stdout), 2 usage, 3 --fail-on reached.`;

function parseArgs(argv) {
  const pos = [], flags = {};
  const BOOL = new Set(['text', 'compact', 'no-wordlist', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { flags.help = true; continue; }
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (eq > 0) { flags[key] = a.slice(eq + 1); continue; }
    if (BOOL.has(key)) { flags[key] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new CliError('USAGE', `--${key} needs a value`);
    if (key === 'wordlist' && flags.wordlist) flags.wordlist += `,${next}`; else flags[key] = next;
    i++;
  }
  return { pos, flags };
}

let engine = null;
async function loadEngine() {
  if (engine) return engine;
  let Module = globalThis.$libmupdf_wasm_Module;
  if (!Module) { Module = { printErr() {} }; globalThis.$libmupdf_wasm_Module = Module; }
  const mupdf = await import(pathToFileURL(path.join(ROOT, 'web/vendor/mupdf/mupdf.js')).href);
  const warnings = [];
  mupdf.setLog?.({ error: m => warnings.push(String(m).trim()), warning: m => warnings.push(String(m).trim()) });
  const hb = await import(pathToFileURL(path.join(ROOT, 'web/vendor/harfbuzz/index.mjs')).href);
  await import(pathToFileURL(path.join(ROOT, 'web/plugins/webgl_mask/mask-core.js')).href);
  engine = { mupdf, hb, MaskCore: globalThis.MaskCore, warnings };
  return engine;
}

function readInput(file) {
  if (!file) throw new CliError('USAGE', 'no PDF file given');
  let bytes;
  try { bytes = new Uint8Array(fs.readFileSync(file)); }
  catch (e) { throw new CliError(e.code === 'ENOENT' ? 'NOT_FOUND' : 'READ_ERROR', `cannot read ${file}: ${e.message}`); }
  return {
    bytes,
    file: { path: path.resolve(file), name: path.basename(file), bytes: bytes.length,
            sha256: crypto.createHash('sha256').update(bytes).digest('hex') },
  };
}

const lang = flags => {
  const l = String(flags.lang || 'en').toLowerCase();
  if (!['en', 'de'].includes(l)) throw new CliError('USAGE', '--lang must be en or de');
  return l;
};

export async function runProfile(file, flags = {}) {
  const { mupdf, hb, warnings } = await loadEngine();
  const { analyzeDocument } = await import('./cli/analyze.mjs');
  const input = readInput(file);
  const r = analyzeDocument({ mupdf, hb, bytes: input.bytes, pages: flags.pages, lang: lang(flags) });
  delete r._marks;
  return { file: input.file, ...r, warnings: [...new Set(warnings)].slice(0, 20) };
}

export async function runAudit(file, flags = {}) {
  const { mupdf, hb, MaskCore, warnings } = await loadEngine();
  const { auditDocument } = await import('./cli/audit.mjs');
  const input = readInput(file);
  let words = null, wordlistNames = [], wordlistEntries = 0;
  if (!flags['no-wordlist']) {
    const files = flags.wordlist ? String(flags.wordlist).split(',').map(s => s.trim()).filter(Boolean) : defaultWordlists(ROOT);
    for (const f of files) if (!fs.existsSync(f)) throw new CliError('NOT_FOUND', `word list not found: ${f}`);
    if (files.length) { const wl = loadWordlists(files); words = wl.words; wordlistNames = wl.names; wordlistEntries = wl.entries; }
  }
  const { result, bars, summary, fixes } = auditDocument({ mupdf, hb, MaskCore, bytes: input.bytes, pages: flags.pages, lang: lang(flags), words, wordlistNames });
  delete result._marks;
  return {
    file: input.file,
    summary,
    producer: result.producer,
    pdf: result.pdf,
    pages: { count: result.pages.count, kinds: result.pages.kinds, checked: result.pages.checked },
    documentFindings: result.findings,
    bars,
    fixes,
    fonts: result.fonts.map(f => ({ name: f.name, embedded: f.embedded, subset: f.subset, alphabet: f.alphabet, residue: f.residue })),
    wordlists: words ? { files: wordlistNames, entries: wordlistEntries, tested: words.length } : null,
    warnings: [...new Set(warnings)].slice(0, 20),
  };
}

export function runSchema(which, flags = {}) {
  const l = lang(flags);
  const common = {
    tool: 'always "recto-cli"', version: 'tool version', command: 'the command run', ok: 'true, or false with an `error` {code, message}',
    file: '{ path, name, bytes, sha256 }', warnings: 'messages MuPDF printed while reading the file (repairs, broken objects)',
  };
  const profile = {
    pdf: '{ version, pages, objects, versions (saved versions: >1 means incremental updates), eofMarkers, linearized, encrypted, repaired }',
    producer: '{ path: ms_word_export | ms_print_to_pdf | gdi_printer_600dpi | libreoffice_export | chromium_print | macos_quartz | tex | adobe_distiller | ghostscript | pdf_library | scan | scan_with_ocr | unknown, producer, creator, evidence[] }',
    metadata: '{ info: document properties, xmp: { creatorTool, producer, creator, title, documentId, historyEvents, softwareAgents } | null }',
    pages: '{ count, kinds: { text, scan, scan_ocr, scan_text, graphics, empty }, checked, list: [{ number, kind, glyphs, width, height }] }',
    text: '{ fontSizes: [{ sizePt, glyphs }], grid600Share: share of glyph origins on the 0.12 pt grid, gridSamples }',
    fonts: '[{ name, type, embedded, subset, subsetEvidence, alphabet (characters the embedded subset can draw), alphabetVerified (read from the glyph outlines), shownChars, residue (characters the subset holds that the document never shows) }]',
    findings: '[finding] — document-level, worst first',
  };
  const audit = {
    summary: '{ overall: worst severity, bars, barsByRisk: { critical, high, medium, low, info }, documentFindings }',
    documentFindings: '[finding] — as profile.findings, plus PRIOR_REVISION_TEXT and NO_BARS',
    bars: '[{ id (p<page>_b<n>), page, source: vector | raster | redact_annotation, rect [x0,y0,x1,y1] pt (top-left origin), widthPt, heightPt, risk, line: { font (the font the hidden text is measured in), sizePt, fontFrom: neighbour | line | page, before, after (visible text either side) } | null, hiddenText: { characters, invisible (in an OCR layer), onBar (printed on the bar in a dark colour) } | null, linkUnderBar: { count, uriLength, mailto } (clickable /Link annotation over the bar), overlayText (light text on the bar: a label), design (true: a dark box with text on it, not a redaction), anchors: { left, right: { kind: glyph|space|margin, char, gapPt } | null }, measurement: { method: neighbours | box_edges, widthPt, estChars, edgeOffsetPt: 0 | 1 | null (the bar is cut to the removed glyphs, shifted this far left), edge: left | right | null, context: email_localpart | salutation_name | org_member, sameWidthBars: [id] } | null, fits: { tested, excludedByAlphabet, fitting (a count, never the words), phraseFitting (two-word pair count), bits, tolerancePt, scale, calibrationSamples, wordlists } | null, findings: [finding] }]',
    fixes: '[{ code, severity, fix }] — one per finding code, worst first',
    fonts: '[{ name, embedded, subset, alphabet, residue }]',
    wordlists: '{ files, entries, tested } | null',
  };
  const findingShape = '{ code, severity: critical|high|medium|low|info, title, detail, fix, data }';
  const out = { common, finding: findingShape, severities: SEVERITIES, findings: catalogueFor(l) };
  if (!which || which === 'profile') out.profile = profile;
  if (!which || which === 'audit') out.audit = audit;
  return out;
}

function textSummary(command, out) {
  const lines = [];
  const f = out.file;
  if (command === 'profile') {
    lines.push(`recto profile — ${f.name} (${out.pdf.pages} pages, ${out.pdf.versions} version(s))`);
    lines.push(`made by: ${out.producer.path}${out.producer.producer ? ` (${out.producer.producer})` : ''}`);
    for (const e of out.producer.evidence) lines.push(`  · ${e}`);
    lines.push(`pages: ${Object.entries(out.pages.kinds).map(([k, n]) => `${n} ${k}`).join(', ')}`);
    for (const ft of out.fonts) lines.push(`font ${ft.name}${ft.subset ? ' (subset)' : ''}${ft.residue ? ` — residue: ${ft.residue}` : ''}`);
  } else {
    lines.push(`recto audit — ${f.name}: overall risk ${out.summary.overall.toUpperCase()}, ${out.summary.bars} bar(s)`);
    lines.push(`made by: ${out.producer.path}`);
  }
  const findings = command === 'profile' ? out.findings : out.documentFindings;
  if (findings.length) lines.push('document:');
  for (const x of findings) lines.push(`  [${x.severity}] ${x.code}: ${x.detail}`);
  if (command === 'audit') {
    if (out.bars.length) lines.push('bars:');
    for (const b of out.bars) {
      const m = b.measurement ? ` width ${b.measurement.widthPt} pt (${b.measurement.method}${b.measurement.context ? `, ${b.measurement.context}` : ''})` : '';
      const fit = b.fits ? `, ${b.fits.fitting} of ${b.fits.tested} words fit${b.fits.phraseFitting && b.fits.fitting <= 25 && !b.measurement?.context ? ` (${b.fits.phraseFitting} 2-word pairs)` : ''}` : '';
      const same = b.measurement?.sameWidthBars?.length ? `, =${b.measurement.sameWidthBars.join(',')}` : '';
      const link = b.linkUnderBar ? `, clickable ${b.linkUnderBar.mailto ? 'mailto:' : 'link'} (${b.linkUnderBar.uriLength} chars)` : '';
      const ctx = b.line ? ` «${b.line.before.slice(-18)}███${b.line.after.slice(0, 18)}»` : '';
      lines.push(`  ${b.id} [${b.risk}]${m}${fit}${same}${b.hiddenText ? `, ${b.hiddenText.characters} chars under the bar` : ''}${link}${ctx}`);
    }
    if (out.fixes.length) lines.push('fixes:');
    for (const x of out.fixes) lines.push(`  - (${x.code}) ${x.fix}`);
  }
  return lines.join('\n');
}

async function main(argv) {
  let command = argv[0];
  const print = (obj, flags) => process.stdout.write(`${JSON.stringify(obj, null, flags.compact ? 0 : 2)}\n`);
  let flags = {};
  try {
    const parsed = parseArgs(argv.slice(1));
    flags = parsed.flags;
    if (!command || command === 'help' || command === '--help' || command === '-h' || flags.help) {
      process.stdout.write(`${USAGE}\n`);
      return command && command !== 'help' && command !== '--help' && command !== '-h' && !flags.help ? 2 : 0;
    }
    const limit = flags['fail-on'] ? String(flags['fail-on']).toLowerCase() : null;
    if (limit && !SEVERITIES.includes(limit)) throw new CliError('USAGE', `--fail-on must be one of ${SEVERITIES.join(', ')}`);
    lang(flags);
    let out;
    if (command === 'profile') out = await runProfile(parsed.pos[0], flags);
    else if (command === 'audit') out = await runAudit(parsed.pos[0], flags);
    else if (command === 'schema') out = runSchema(parsed.pos[0], flags);
    else throw new CliError('USAGE', `unknown command "${command}" (profile, audit, schema, help)`);
    const envelope = { tool: TOOL, version: VERSION, command, ok: true, ...out };
    if (flags.text && command !== 'schema') process.stdout.write(`${textSummary(command, envelope)}\n`);
    else print(envelope, flags);
    if (limit && command !== 'schema') {
      const worstSeen = command === 'audit' ? envelope.summary.overall
        : (envelope.findings[0]?.severity ?? 'info');
      if (rank(worstSeen) <= rank(limit)) return 3;
    }
    return 0;
  } catch (e) {
    const code = e instanceof CliError ? e.code : 'INTERNAL';
    print({ tool: TOOL, version: VERSION, command: command ?? null, ok: false, error: { code, message: String(e?.message || e) } }, flags);
    if (code === 'INTERNAL' && process.env.RECTO_DEBUG) console.error(e);
    return code === 'USAGE' ? 2 : 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exitCode = await main(process.argv.slice(2));
