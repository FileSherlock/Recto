// redaction_audit on the generated page: its toolbar button, its docked side
// panel, and its worker & engine entries in the asset map. Skipped when the
// plugin is not installed.
//
//   node --test "tests/**/*.test.mjs"

import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from '../../../tools/build.mjs';

const { html, plugins, assets } = build({ write: false });
const skip = !plugins.some(p => p.name === 'redaction_audit') && 'plugin not installed';

test('every control is on the generated page', { skip }, () => {
  const ids = [
    'toggle-ra-tool', 'ra-badge', 'ra-panel', 'ra-lang',
    'ra-overlay-toggle', 'ra-export', 'ra-run', 'ra-close',
    'ra-status', 'ra-filter-bar', 'ra-body',
  ];
  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`), `#${id} is missing from the generated page`);
  }
});

test('the panel is a docked side panel, hidden initially, placed after viewer-container', { skip }, () => {
  const tag = html.match(/<aside id="ra-panel"[^>]*>/)?.[0];
  assert.ok(tag && /\bdata-side-panel\b/.test(tag) && /\bclass="[^"]*\bhidden\b/.test(tag), tag);
  assert.ok(html.indexOf('id="ra-panel"') > html.indexOf('id="viewer-container"'));
});

test('worker and engine modules are hashed in RECTO_ASSETS', { skip }, () => {
  for (const rel of [
    'plugins/redaction_audit/audit-worker.js',
    'plugins/redaction_audit/engine/audit.mjs',
    'plugins/redaction_audit/engine/analyze.mjs',
    'plugins/redaction_audit/engine/findings.mjs',
    'plugins/redaction_audit/engine/page-walk.mjs',
    'plugins/redaction_audit/engine/pdf-objects.mjs',
    'plugins/redaction_audit/engine/wordlist-parse.mjs',
  ]) {
    assert.match(assets[rel] || '', /^[0-9a-f]{8}$/, `${rel} missing from asset map`);
  }
});
