// redact_tool on the generated page: its toolbar button and 3-mode contextual
// options bar. Skipped when absent.

import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from '../../../tools/build.mjs';

const { html, plugins } = build({ write: false });
const skip = !plugins.some(p => p.name === 'redact_tool') && 'plugin not installed';

test('every control is on the generated page', { skip }, () => {
  for (const id of [
    'toggle-redact-tool', 'rt-badge', 'redact-options-bar',
    'rt-mode-line', 'rt-mode-replace', 'rt-mode-random',
    'rt-apply', 'rt-clear',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `#${id} missing from generated page`);
  }
});
