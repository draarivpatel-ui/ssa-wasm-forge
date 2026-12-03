#!/usr/bin/env node
'use strict';

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const testDir = join(root, 'test');
const files = readdirSync(testDir)
  .filter((name) => /\.test\.(?:mjs|cjs|js)$/.test(name))
  .sort()
  .map((name) => join(testDir, name));

if (files.length === 0) {
  console.error('no test files found');
  process.exit(1);
}

const result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...files], {
  cwd: root,
  stdio: 'inherit'
});

if (result.error) {
  console.error(result.error.message || String(result.error));
  process.exit(1);
}
if (result.signal) {
  console.error('test runner terminated by ' + result.signal);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
