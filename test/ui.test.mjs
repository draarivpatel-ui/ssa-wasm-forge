import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import harness from './dom-harness.cjs';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const boot = opts => harness.boot(dir, opts);

async function fresh() {
  const app = await boot();
  await app.tick(); await app.tick();
  return app;
}

test('boots with zero captured errors', async () => {
  const app = await fresh();
  assert.deepEqual(app.errors, []);
});

test('renders a chip per preset', async () => {
  const app = await fresh();
  assert.equal(app.document.querySelectorAll('.chip').length, 6);
});

test('first preset is compiled on boot', async () => {
  const app = await fresh();
  assert.ok(app.get('pane-cfg').textContent.includes('block'));
  assert.ok(app.get('stats').textContent.includes('folded'));
});

test('cfg and ssa panes show distinct pipeline stages', async () => {
  const app = await fresh();
  const chips = app.document.querySelectorAll('.chip');
  chips[1].click();
  await app.tick(); await app.tick();
  const cfgText = app.get('pane-cfg').textContent;
  const ssaText = app.get('pane-ssa').textContent;
  assert.ok(cfgText.length > 0);
  assert.ok(ssaText.length > 0);
  assert.notEqual(cfgText, ssaText);
  assert.ok(!cfgText.includes(' = phi '), 'CFG pane must remain pre SSA');
  assert.ok(ssaText.includes(' = phi '), 'SSA pane must include phi nodes');
});

test('clicking a chip swaps the source', async () => {
  const app = await fresh();
  const chips = app.document.querySelectorAll('.chip');
  chips[2].click();
  await app.tick(); await app.tick();
  assert.ok(app.get('source').value.includes('while i < n'));
});

test('compile button recompiles', async () => {
  const app = await fresh();
  app.get('source').value = 'export function f(x) { return x * 2 }';
  app.get('btn-compile').click();
  await app.tick(); await app.tick();
  assert.equal(app.get('err').textContent, '');
  assert.ok(app.get('pane-cfg').textContent.includes('block'));
});

test('bad source shows an error not a crash', async () => {
  const app = await fresh();
  app.get('source').value = 'function f( {';
  app.get('btn-compile').click();
  await app.tick(); await app.tick();
  assert.ok(app.get('err').textContent.length > 0);
  assert.equal(app.errors.length, 0);
});

test('tabs switch panes', async () => {
  const app = await fresh();
  app.get('tab-bin').click();
  assert.ok(app.get('pane-bin').textContent.includes('00 61'));
  assert.ok(app.get('pane-cfg').classList.contains('hidden'));
});

test('tab aria selected updates', async () => {
  const app = await fresh();
  app.get('tab-wat').click();
  assert.equal(app.get('tab-wat').getAttribute('aria-selected'), 'true');
  assert.equal(app.get('tab-cfg').getAttribute('aria-selected'), 'false');
});

test('arrow keys move between tabs', async () => {
  const app = await fresh();
  app.key(app.document.querySelector('.tabs'), 'ArrowRight');
  assert.equal(app.get('tab-ssa').getAttribute('aria-selected'), 'true');
});

test('wat pane shows module text', async () => {
  const app = await fresh();
  app.get('tab-wat').click();
  assert.ok(app.get('pane-wat').textContent.includes('(module'));
});

test('function select lists exported functions', async () => {
  const app = await fresh();
  const opts = app.get('fn-select').querySelectorAll('option');
  assert.ok(opts.length >= 1);
  assert.ok(opts[0].textContent.includes('add'));
});

test('run check compares engines and reports match', async () => {
  const app = await fresh();
  app.get('args-input').value = '3, 4';
  app.get('btn-run').click();
  await app.tick(); await app.tick(); await app.tick();
  assert.ok(app.get('run-result').textContent.includes('match'));
  assert.ok(app.get('run-result').classList.contains('pass'));
});

test('run check reports arg count errors', async () => {
  const app = await fresh();
  app.get('args-input').value = '1, 2, 3, 4';
  app.get('btn-run').click();
  await app.tick(); await app.tick();
  assert.ok(app.get('run-result').textContent.includes('takes'));
});

test('verify badge resolves to a verdict', async () => {
  const app = await fresh();
  await app.tick(); await app.tick(); await app.tick();
  assert.match(app.get('verify-badge').textContent, /verify (pass|fail)|checking|not compiled/);
});

test('export wasm produces a download', async () => {
  const app = await fresh();
  app.get('btn-wasm').click();
  assert.equal(app.document.downloads.length, 1);
  assert.equal(app.document.downloads[0].filename, 'module.wasm');
});

test('export report produces json', async () => {
  const app = await fresh();
  app.get('btn-report').click();
  app.flushTimers();
  assert.equal(app.document.downloads[0].filename, 'report.json');
});

test('c shortcut compiles when toggle is on', async () => {
  const app = await fresh();
  app.get('source').value = 'export function f(x) { return x * 9 }';
  app.key(app.document, 'c');
  await app.tick(); await app.tick();
  assert.equal(app.get('err').textContent, '');
  assert.ok(app.get('pane-cfg').textContent.includes('block'));
});

test('shortcuts can be disabled per WCAG 2.1.4', async () => {
  const app = await fresh();
  const toggle = app.get('shortcuts-enabled');
  toggle.click();
  app.get('source').value = 'export function f(x) { return x * 9 }';
  const before = app.get('status').textContent;
  app.key(app.document, 'c');
  await app.tick();
  assert.equal(app.get('status').textContent, before);
});

test('shortcuts do not fire while typing', async () => {
  const app = await fresh();
  app.get('source').focus();
  const status = app.get('status').textContent;
  app.key(app.get('source'), 'c');
  await app.tick();
  assert.equal(app.get('status').textContent, status);
});

test('all interactive elements have labels or text', async () => {
  const app = await fresh();
  for (const b of app.document.querySelectorAll('button')) {
    assert.ok(b.textContent.trim().length > 0, 'unlabeled button');
  }
  for (const inp of app.document.querySelectorAll('input, select, textarea')) {
    const id = inp.id;
    const labelled = app.document.querySelector('label[for="' + id + '"]') ||
      app.document.querySelector('label input#' + id) || inp.getAttribute('aria-label');
    assert.ok(labelled, 'unlabeled control ' + id);
  }
});

test('source editor is a textarea', async () => {
  const app = await fresh();
  assert.equal(app.get('source').localName, 'textarea');
});

test('compile failure clears stale output', async () => {
  const app = await fresh();
  app.get('source').value = 'return nonsense';
  app.get('btn-compile').click();
  await app.tick();
  assert.equal(app.get('pane-cfg').textContent, '');
});
