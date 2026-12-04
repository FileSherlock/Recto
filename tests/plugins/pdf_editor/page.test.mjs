// pdf_editor on the generated page: its toolbar buttons, contextual options
// bar, and worker/engine entries in RECTO_ASSETS. Skipped when absent.

import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from '../../../tools/build.mjs';

const { html, plugins, assets } = build({ write: false });
const skip = !plugins.some(p => p.name === 'pdf_editor') && 'plugin not installed';

test('every control is on the generated page', { skip }, () => {
  for (const id of [
    'toggle-pe-edit', 'pe-save-btn', 'pe-dirty-badge',
    'pe-options-bar', 'pe-rotate-btn', 'pe-del-page-btn', 'pe-apply-btn', 'pe-bar-save-btn',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `#${id} missing from generated page`);
  }
});

test('worker and writer engine are hashed in RECTO_ASSETS', { skip }, () => {
  for (const rel of [
    'plugins/pdf_editor/pdf-write-worker.js',
    'plugins/pdf_editor/engine/pdf-writer.mjs',
  ]) {
    assert.match(assets[rel] || '', /^[0-9a-f]{8}$/, `${rel} missing from asset map`);
  }
});
