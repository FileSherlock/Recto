#!/usr/bin/env node
// recto-cli.mjs — Recto on the command line, for people, scripts and AI agents.
//
//   node tools/recto-cli.mjs profile <file.pdf> [options]      how the PDF was made, what it carries besides the page
//   node tools/recto-cli.mjs audit   <file.pdf> [options]      pre-release check of every redaction bar and the document
//   node tools/recto-cli.mjs triage  <file-or-dir> [options]   fast zero-text check of redactor tool & intact bar widths
//   node tools/recto-cli.mjs schema  [profile|audit|triage]    the output's fields and every finding code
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
import { SEVERITIES, rank, worst, catalogueFor } from './cli/findings.mjs';
import { defaultWordlists, loadWordlists } from './cli/wordlist.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
export const VERSION = '1.0.0';
const TOOL = 'recto-cli';

const USAGE = `recto-cli ${VERSION} — Recto on the command line (JSON out)

Usage
  node tools/recto-cli.mjs profile <file.pdf> [--pages 1-3,7] [--lang en|de]
  node tools/recto-cli.mjs audit   <file.pdf> [--pages …] [--lang en|de] [--wordlist <file>[,<file>…]] [--no-wordlist] [--no-context] [--fail-on high]
  node tools/recto-cli.mjs triage  <file-or-dir> [--recursive] [--pages …] [--lang en|de] [--compact] [--text] [--fail-on high]
  node tools/recto-cli.mjs schema  [profile|audit|triage] [--lang en|de]
  node tools/recto-cli.mjs help

Commands
  profile   How the PDF was made (Word export, Print to PDF, scan + OCR, …), which redactor touched
            it, its fonts and what their embedded subsets still contain, metadata, saved versions,
            comments, attachments, layers, thumbnails, tags, unused objects.
  audit     Everything profile checks, plus every redaction bar: text still under it, vertical baseline
            geometry, whether the width of what it hides can be measured, and how many words of a word
            list would fit. Reports risks and fixes, never candidate words.
  triage    Fast zero-text-reading check of one PDF or a directory of PDFs: identifies the redaction
            tool (even when metadata is wiped) and whether applied redactions kept character widths
            intact, without quoting or storing any visible or hidden document text.
  schema    Field descriptions and the finding catalogue, as JSON.

Options
  --pages <list>     Only these pages for the per-page work
  --lang en|de       Language of titles, details and fixes (codes and field names stay English)
  --wordlist <f,…>   Word list(s) for the fit count, one word per line (default: web/plugins/*/words*.txt)
  --no-wordlist      Skip the fit count
  --no-context       Omit visible neighbour text (line.before, line.after) and anchor chars from audit output
  --recursive, -r    Scan subdirectories recursively when triage is given a directory
  --fail-on <sev>    Exit with code 3 when anything is at least this severe (critical, high, medium, low)
  --text             A short text summary instead of JSON
  --compact          JSON on one line

Exit codes: 0 done, 1 error (JSON error object on stdout), 2 usage, 3 --fail-on reached.`;

function parseArgs(argv) {
  const pos = [], flags = {};
  const BOOL = new Set(['text', 'compact', 'no-wordlist', 'no-context', 'recursive', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { flags.help = true; continue; }
    if (a === '-r') { flags.recursive = true; continue; }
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
  warnings.length = 0;
  const input = readInput(file);
  const r = analyzeDocument({ mupdf, hb, bytes: input.bytes, pages: flags.pages, lang: lang(flags) });
  delete r._marks;
  delete r._signals;
  return { file: input.file, ...r, warnings: [...new Set(warnings)].slice(0, 20) };
}

export async function runAudit(file, flags = {}) {
  const { mupdf, hb, MaskCore, warnings } = await loadEngine();
  const { auditDocument } = await import('./cli/audit.mjs');
  warnings.length = 0;
  const input = readInput(file);
  let words = null, wordlistNames = [], wordlistEntries = 0;
  if (!flags['no-wordlist']) {
    const files = flags.wordlist ? String(flags.wordlist).split(',').map(s => s.trim()).filter(Boolean) : defaultWordlists(ROOT);
    for (const f of files) if (!fs.existsSync(f)) throw new CliError('NOT_FOUND', `word list not found: ${f}`);
    if (files.length) { const wl = loadWordlists(files); words = wl.words; wordlistNames = wl.names; wordlistEntries = wl.entries; }
  }
  const { result, bars, summary, fixes } = auditDocument({
    mupdf, hb, MaskCore, bytes: input.bytes, pages: flags.pages, lang: lang(flags),
    words, wordlistNames, noContext: !!flags['no-context'],
  });
  delete result._marks;
  return {
    file: input.file,
    summary,
    producer: result.producer,
    redactor: result.redactor,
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

function listPdfFiles(dir, recursive = false, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive && !entry.name.startsWith('.')) listPdfFiles(full, true, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdf')) {
      out.push(full);
    }
  }
  return out;
}

function triageOne(filePath, { mupdf, hb, MaskCore, warnings, triageDocument, pages, langCode }) {
  warnings.length = 0;
  const input = readInput(filePath);
  return {
    file: input.file,
    ...triageDocument({ mupdf, hb, MaskCore, bytes: input.bytes, pages, lang: langCode, warnings }),
  };
}

export async function runTriage(target, flags = {}) {
  if (!target) throw new CliError('USAGE', 'no PDF file or directory given');
  let st;
  try { st = fs.statSync(target); }
  catch (e) { throw new CliError(e.code === 'ENOENT' ? 'NOT_FOUND' : 'READ_ERROR', `cannot read ${target}: ${e.message}`); }
  const { mupdf, hb, MaskCore, warnings } = await loadEngine();
  const { triageDocument } = await import('./cli/triage.mjs');
  const langCode = lang(flags);
  if (!st.isDirectory()) {
    return triageOne(target, { mupdf, hb, MaskCore, warnings, triageDocument, pages: flags.pages, langCode });
  }

  const pdfFiles = listPdfFiles(target, !!flags.recursive);
  const results = [];
  for (const full of pdfFiles) {
    try {
      results.push({ ok: true, ...triageOne(full, { mupdf, hb, MaskCore, warnings, triageDocument, pages: flags.pages, langCode }) });
    } catch (e) {
      results.push({
        ok: false,
        file: { path: path.resolve(full), name: path.basename(full) },
        error: { code: e instanceof CliError ? e.code : 'INTERNAL', message: String(e?.message || e) },
      });
    }
  }
  const okResults = results.filter(r => r.ok);
  const failedFiles = results.length - okResults.length;
  return {
    directory: path.resolve(target),
    ...(failedFiles ? {
      ok: false,
      error: { code: 'BATCH_ERROR', message: `could not check ${failedFiles} of ${results.length} PDF(s)` },
    } : {}),
    summary: {
      overall: failedFiles && !okResults.length ? null : worst(okResults.map(r => r.summary.overall)),
      totalFiles: pdfFiles.length,
      failedFiles,
      vulnerableFiles: okResults.filter(r => r.summary.vulnerable).length,
      widthIntactFiles: okResults.filter(r => r.summary.widthIntact).length,
      textUnderBarFiles: okResults.filter(r => r.summary.textUnderBar).length,
    },
    results,
  };
}

export function runSchema(which, flags = {}) {
  const l = lang(flags);
  const common = {
    tool: 'always "recto-cli"', version: 'tool version', command: 'the command run', ok: 'true, or false with an `error` {code, message}',
    file: '{ path, name, bytes, sha256 }', warnings: 'messages MuPDF printed while reading the file (repairs, broken objects)',
  };
  const redactorDesc = '{ tool: adobe_acrobat | pdf_xchange | macos_quartz_redact | quartz_or_pdftron | pdftools_3heights | apryse_pdftron | foxit_pdf_editor | tungsten_power_pdf | nitro_pdf | opentext_brava | foiaxpress_imaging | relativity_redact | gdpicture | nutrient_pspdfkit | itext_pdfsweep | mupdf_redactor | sejda_sambox | libreoffice_redact | inline_vector_redactor | vector_redactor | naive_overlay | unapplied_redact_marks | raster_burn_in | unknown, label: localized display name, confidence: high | medium | low | none, evidence[] }';
  const profile = {
    pdf: '{ version, pages, objects, versions (saved versions: >1 means incremental updates), eofMarkers, linearized, encrypted, repaired }',
    producer: '{ path: ms_word_export | ms_print_to_pdf | gdi_printer_600dpi | libreoffice_export | chromium_print | macos_quartz | tex | adobe_distiller | ghostscript | pdf_library | scan | scan_with_ocr | unknown, producer, creator, evidence[] }',
    redactor: redactorDesc,
    metadata: '{ info: document properties, xmp: { creatorTool, producer, creator, title, documentId, historyEvents, softwareAgents } | null }',
    pages: '{ count, kinds: { text, scan, scan_ocr, scan_text, graphics, empty }, checked, list: [{ number, kind, glyphs, width, height }] }',
    text: '{ fontSizes: [{ sizePt, glyphs }], grid600Share: share of glyph origins on the 0.12 pt grid, gridSamples }',
    fonts: '[{ name, type, embedded, subset, subsetEvidence, alphabet (characters the embedded subset can draw), alphabetVerified (read from the glyph outlines), shownChars, residue (characters the subset holds that the document never shows) }]',
    findings: '[finding] — document-level, worst first',
  };
  const audit = {
    summary: '{ overall: worst severity, bars, barsByRisk: { critical, high, medium, low, info }, documentFindings }',
    producer: profile.producer,
    redactor: redactorDesc,
    documentFindings: '[finding] — as profile.findings, plus PRIOR_REVISION_TEXT and NO_BARS',
    bars: '[{ id (p<page>_b<n>), page, source: vector | raster | redact_annotation, rect [x0,y0,x1,y1] pt (top-left origin), widthPt, heightPt, risk, line: { font (the font the hidden text is measured in), sizePt, fontFrom: neighbour | line | page, before?, after? (visible text either side, omitted with --no-context) } | null, hiddenText: { characters, invisible (in an OCR layer), onBar (printed on the bar in a dark colour) } | null, linkUnderBar: { count, uriLength, mailto } (clickable /Link annotation over the bar), overlayText (light text on the bar: a label), design (true: a dark box with text on it, not a redaction), anchors: { left, right: { kind: glyph|space|margin|ink (a printed character of a scan, read or not), char, gapPt } | null }, vertical: { topAboveBaselineEm, bottomBelowBaselineEm, heightEm, lowBar (true for ~1-pt downward shifted bars such as Adobe Acrobat) } | null, measurement: { method: neighbours | box_edges, widthPt, estChars, edgeOffsetPt: 0 | 1 | null (the bar is cut to the removed glyphs, shifted this far left), edge: left | right | null, context: email_localpart | email_address | salutation_name | org_member | mail_header, sameWidthBars: [id] } | null, fits: { tested, excludedByAlphabet, fitting (a count, never the words), phraseFitting (two-word pair count), bits, tolerancePt, scale, calibrationSamples, wordlists } | null, findings: [finding] }]',
    fixes: '[{ code, severity, fix }] — one per finding code, worst first',
    fonts: '[{ name, embedded, subset, alphabet, residue }]',
    wordlists: '{ files, entries, tested } | null',
  };
  const triage = {
    directory: 'For a directory: results[] for each PDF, summary { overall (successful files only, null if all failed), totalFiles, failedFiles, vulnerableFiles, widthIntactFiles, textUnderBarFiles }. Any failed file sets ok=false and error.code=BATCH_ERROR.',
    summary: '{ overall, vulnerable, widthIntact (applied redaction with 0 hidden chars whose width is still measurable), textUnderBar, imageUnderBar (a bar only drawn over a scan that still shows print there), linkUnderBar, unappliedRedactions, fontSubsetResidue }',
    redactor: redactorDesc,
    producer: '{ path, producer, creator }',
    counts: '{ totalPages, pagesChecked, totalBars, vectorBars, rasterBars, cleanWidthMeasurableBars, neighbourAnchoredBars, boxEdgeBars, lowBars, textUnderBars, embeddedFonts, residueFonts }',
    sampleBars: '[{ id, page, source, rect, widthPt, heightPt, font, sizePt, vertical, measurement }] — zero document text',
  };
  const findingShape = '{ code, severity: critical|high|medium|low|info, title, detail, fix, data }';
  const out = { common, finding: findingShape, severities: SEVERITIES, findings: catalogueFor(l) };
  if (!which || which === 'profile') out.profile = profile;
  if (!which || which === 'audit') out.audit = audit;
  if (!which || which === 'triage') out.triage = triage;
  return out;
}

function textSummary(command, out) {
  const lines = [];
  if (command === 'triage') {
    if (out.results) {
      if (out.error) lines.push(`[error] ${out.error.message}`);
      lines.push(`recto triage — ${out.directory}: ${out.summary.widthIntactFiles} width-intact / ${out.summary.vulnerableFiles} vulnerable of ${out.summary.totalFiles} PDF(s)`);
      for (const r of out.results) {
        if (!r.ok) { lines.push(`  [error] ${r.file.name}: ${r.error.code}`); continue; }
        const tag = r.summary.widthIntact ? 'WIDTH_INTACT' : (r.summary.vulnerable ? 'VULNERABLE' : 'ok');
        lines.push(`  [${tag}] ${r.file.name} — redactor=${r.redactor.tool} (${r.redactor.confidence}), cleanWidth=${r.counts.cleanWidthMeasurableBars}/${r.counts.totalBars}, lowBars=${r.counts.lowBars}, textUnder=${r.counts.textUnderBars}`);
      }
    } else {
      const tag = out.summary.widthIntact ? 'WIDTH_INTACT' : (out.summary.vulnerable ? 'VULNERABLE' : 'OK');
      lines.push(`recto triage — ${out.file.name}: ${tag} (overall ${out.summary.overall.toUpperCase()})`);
      lines.push(`redactor: ${out.redactor.tool} (${out.redactor.confidence}) | made by: ${out.producer.path}`);
      for (const e of out.redactor.evidence) lines.push(`  · ${e}`);
      lines.push(`bars: ${out.counts.cleanWidthMeasurableBars} clean width-measurable (${out.counts.neighbourAnchoredBars} neighbours, ${out.counts.boxEdgeBars} box_edges, ${out.counts.lowBars} low), ${out.counts.textUnderBars} text-under-bar, ${out.counts.totalBars} total`);
    }
    return lines.join('\n');
  }
  const f = out.file;
  if (command === 'profile') {
    lines.push(`recto profile — ${f.name} (${out.pdf.pages} pages, ${out.pdf.versions} version(s))`);
    lines.push(`made by: ${out.producer.path}${out.producer.producer ? ` (${out.producer.producer})` : ''}`);
    for (const e of out.producer.evidence) lines.push(`  · ${e}`);
    if (out.redactor?.tool && out.redactor.tool !== 'unknown') lines.push(`redacted with: ${out.redactor.tool} (${out.redactor.confidence})`);
    lines.push(`pages: ${Object.entries(out.pages.kinds).map(([k, n]) => `${n} ${k}`).join(', ')}`);
    for (const ft of out.fonts) lines.push(`font ${ft.name}${ft.subset ? ' (subset)' : ''}${ft.residue ? ` — residue: ${ft.residue}` : ''}`);
  } else {
    lines.push(`recto audit — ${f.name}: overall risk ${out.summary.overall.toUpperCase()}, ${out.summary.bars} bar(s)`);
    lines.push(`made by: ${out.producer.path}${out.redactor?.tool && out.redactor.tool !== 'unknown' ? ` | redacted with: ${out.redactor.tool} (${out.redactor.confidence})` : ''}`);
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
      const image = b.imageUnderBar ? ', print in the picture under it' : '';
      const link = b.linkUnderBar ? `, clickable ${b.linkUnderBar.mailto ? 'mailto:' : 'link'} (${b.linkUnderBar.uriLength} chars)` : '';
      const ctx = b.line?.before !== undefined ? ` «${b.line.before.slice(-18)}███${b.line.after.slice(0, 18)}»` : '';
      lines.push(`  ${b.id} [${b.risk}]${m}${fit}${same}${b.hiddenText ? `, ${b.hiddenText.characters} chars under the bar` : ''}${image}${link}${ctx}`);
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
    else if (command === 'triage') out = await runTriage(parsed.pos[0], flags);
    else if (command === 'schema') out = runSchema(parsed.pos[0], flags);
    else throw new CliError('USAGE', `unknown command "${command}" (profile, audit, triage, schema, help)`);
    const envelope = { tool: TOOL, version: VERSION, command, ok: true, ...out };
    if (flags.text && command !== 'schema') process.stdout.write(`${textSummary(command, envelope)}\n`);
    else print(envelope, flags);
    if (!envelope.ok) return 1;
    if (limit && command !== 'schema') {
      const worstSeen = (command === 'audit' || command === 'triage') ? envelope.summary.overall
        : worst(envelope.findings.map(f => f.severity));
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
