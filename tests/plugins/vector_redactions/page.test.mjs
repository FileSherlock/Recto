// page.test.mjs — build & drag-out contract test for vector_redactions.
// Skipped when the plugin is not installed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from '../../../tools/build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PLUGIN_DIR = path.join(ROOT, 'web/plugins/vector_redactions');
const skip = !fs.existsSync(path.join(PLUGIN_DIR, 'plugin.json')) && 'plugin not installed';

test('vector_redactions wires its scripts and leaves zero trace when absent', { skip }, () => {
  const withIt = build({ write: false });
  assert.match(withIt.html, /<script src="plugins\/vector_redactions\/vector-core\.js\?v=[0-9a-f]{8}"><\/script>/);
  assert.match(withIt.html, /<script src="plugins\/vector_redactions\/vector-redactions\.js\?v=[0-9a-f]{8}"><\/script>/);

  const without = build({ write: false, absent: ['vector_redactions'] });
  assert.equal(without.html.includes('plugins/vector_redactions/'), false);
  assert.equal(Object.keys(without.assets).some(k => k.startsWith('plugins/vector_redactions/')), false);
});
