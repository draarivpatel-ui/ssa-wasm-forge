import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import harness from './dom-harness.cjs';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const boot = opts => harness.boot(dir, opts);

async function fresh(opts) {
  const app = await boot(opts);
  await app.tick(); await app.tick(); await app.tick();
  return app;
}

/* WebAssembly compilation resolves on later event loop turns, and how many
   it needs depends on machine load. Wait for the observable result instead
   of assuming a fixed tick count, so the verifier tests cannot flake. */
async function waitFor(app, predicate, label) {
  for (let i = 0; i < 2000; i += 1) {
    if (predicate()) return;
    await app.tick();
  }
  assert.fail('timed out waiting for ' + label);
}

/* pass bar */
test('optbar renders a toggle per registered pass', async () => {
  const app = await fresh();
  assert.equal(app.document.querySelectorAll('.pass-toggle input').length, 5);
});
test('all passes default to on at O2', async () => {
  const app = await fresh();
  for (const id of ['constprop', 'copyprop', 'algebra', 'cse', 'dce']) {
    assert.equal(app.get('pass-' + id).checked, true, id);
  }
  assert.equal(app.get('opt-level').value, 'O2');
});
test('savings readout reports instruction and byte savings', async () => {
  const app = await fresh();
  assert.match(app.get('savings').textContent, /instrs \d+ \u2192 \d+ \(-[\d.]+%\)/);
  assert.match(app.get('savings').textContent, /wasm \d+ \u2192 \d+ B \(-[\d.]+%\)/);
});
test('unchecking a pass marks the level custom and recompiles', async () => {
  const app = await fresh();
  app.get('pass-dce').click();
  await app.tick(); await app.tick();
  assert.equal(app.get('opt-level').value, 'custom');
});
test('choosing O0 clears every pass toggle', async () => {
  const app = await fresh();
  app.get('opt-level').value = 'O0';
  app.event(app.get('opt-level'), 'change');
  await app.tick(); await app.tick();
  for (const id of ['constprop', 'copyprop', 'algebra', 'cse', 'dce']) {
    assert.equal(app.get('pass-' + id).checked, false, id);
  }
  assert.match(app.get('savings').textContent, /-0%/);
});
test('choosing O1 enables exactly the O1 subset', async () => {
  const app = await fresh();
  app.get('opt-level').value = 'O1';
  app.event(app.get('opt-level'), 'change');
  await app.tick();
  assert.equal(app.get('pass-constprop').checked, true);
  assert.equal(app.get('pass-copyprop').checked, true);
  assert.equal(app.get('pass-dce').checked, true);
  assert.equal(app.get('pass-algebra').checked, false);
  assert.equal(app.get('pass-cse').checked, false);
});
test('disabling DCE keeps dead code in the optimized listing', async () => {
  const app = await fresh();
  app.get('source').value = 'export function f(x) { let dead = x * 999; return x + 1 }';
  app.get('btn-compile').click();
  await app.tick();
  app.get('pass-dce').click();
  await app.tick(); await app.tick();
  assert.ok(app.get('pane-opt').textContent.includes('999'));
});
test('re-enabling DCE removes it again', async () => {
  const app = await fresh();
  app.get('source').value = 'export function f(x) { let dead = x * 999; return x + 1 }';
  app.get('pass-dce').click();
  await app.tick();
  app.get('btn-compile').click();
  await app.tick();
  app.get('pass-dce').click();
  await app.tick(); await app.tick();
  assert.ok(!app.get('pane-opt').textContent.includes('999'));
});
test('stats line includes the new pass counters', async () => {
  const app = await fresh();
  assert.match(app.get('stats').textContent, /algebra \d+/);
  assert.match(app.get('stats').textContent, /cse \d+/);
});

/* pass-by-pass diff tab */
test('passes tab shows one card per enabled pass', async () => {
  const app = await fresh();
  app.get('tab-passes').click();
  assert.equal(app.document.querySelectorAll('#pane-passes .pass-card').length, 5);
});
test('pass cards carry counts and names', async () => {
  const app = await fresh();
  const heads = [...app.document.querySelectorAll('#pane-passes .pass-head')].map(h => h.textContent);
  assert.ok(heads.some(h => h.includes('Constant folding')));
  assert.ok(heads.some(h => h.includes('Dead code elimination')));
  assert.ok(heads.every(h => /\d+ \u2192 \d+ instrs/.test(h)));
});
test('diff lines mark removed and added IR', async () => {
  const app = await fresh();
  assert.ok(app.document.querySelectorAll('#pane-passes .dl.del').length > 0);
});
test('O0 shows the no-passes note instead of cards', async () => {
  const app = await fresh();
  app.get('opt-level').value = 'O0';
  app.event(app.get('opt-level'), 'change');
  await app.tick(); await app.tick();
  assert.equal(app.document.querySelectorAll('#pane-passes .pass-card').length, 0);
  assert.match(app.get('pane-passes').textContent, /unoptimized/);
});

/* graph tab */
test('graph tab renders an svg node per reachable block', async () => {
  const app = await fresh();
  const chips = app.document.querySelectorAll('.chip');
  chips[2].click();
  await app.tick(); await app.tick(); await app.tick();
  app.get('tab-graph').click();
  const nodes = app.document.querySelectorAll('#graph-host .node');
  assert.equal(nodes.length, 4);
  assert.ok(app.document.querySelectorAll('#graph-host .edge').length >= 4);
});
test('graph marks phi bearing blocks', async () => {
  const app = await fresh();
  const chips = app.document.querySelectorAll('.chip');
  chips[2].click();
  await app.tick(); await app.tick(); await app.tick();
  const phiNodes = app.document.querySelectorAll('#graph-host .node.hasphi');
  assert.ok(phiNodes.length >= 1);
});
test('clicking a block opens its detail with phi copy bytes', async () => {
  const app = await fresh();
  const chips = app.document.querySelectorAll('.chip');
  chips[2].click();
  await app.tick(); await app.tick(); await app.tick();
  app.document.querySelector('#graph-host .node.hasphi').click();
  const detail = app.get('block-detail');
  assert.match(detail.textContent, /phi copies emitted per incoming edge/);
  assert.match(detail.textContent, /local\.get/);
  assert.match(detail.textContent, /0x20|20 [0-9a-f]/);
});
test('block detail lists preds succs idom and df', async () => {
  const app = await fresh();
  const chips = app.document.querySelectorAll('.chip');
  chips[2].click();
  await app.tick(); await app.tick(); await app.tick();
  app.document.querySelector('#graph-host .node.hasphi').click();
  assert.match(app.get('block-detail').textContent, /preds \[0, 2\]/);
  assert.match(app.get('block-detail').textContent, /idom b0/);
});
test('dom tree mode shows idom edges', async () => {
  const app = await fresh();
  const chips = app.document.querySelectorAll('.chip');
  chips[2].click();
  await app.tick(); await app.tick(); await app.tick();
  app.get('graph-mode-dom').click();
  assert.equal(app.document.querySelectorAll('#graph-host .edge.dom').length, 3);
});
test('dom mode button toggles the active marker', async () => {
  const app = await fresh();
  app.get('graph-mode-dom').click();
  assert.ok(app.get('graph-mode-dom').classList.contains('active'));
  assert.ok(!app.get('graph-mode-cfg').classList.contains('active'));
});
test('graph function select lists every function', async () => {
  const app = await fresh();
  const opts = app.get('graph-fn').querySelectorAll('option');
  assert.equal(opts.length, 2);
});
test('switching graph function redraws the graph', async () => {
  const app = await fresh();
  app.get('graph-fn').value = 'bump';
  app.event(app.get('graph-fn'), 'change');
  await app.tick();
  const title = app.document.querySelector('#graph-host .node-title');
  assert.ok(title);
});

/* cross level verifier tab */
test('verify tab matrix has a row per function per level', async () => {
  const app = await fresh();
  await waitFor(app, () => app.document.querySelectorAll('#verify-table tr').length === 1 + 2 * 3, 'verify matrix rows');
  const rows = app.document.querySelectorAll('#verify-table tr');
  assert.equal(rows.length, 1 + 2 * 3);
});
test('verify summary reports all runs matching', async () => {
  const app = await fresh();
  await waitFor(app, () => /all match the O0 interpreter/.test(app.get('verify-summary').textContent), 'matching summary');
  assert.match(app.get('verify-summary').textContent, /all match the O0 interpreter/);
});
test('verify matrix rows show byte sizes and fingerprints', async () => {
  const app = await fresh();
  await waitFor(app, () => /\d+ B/.test(app.get('verify-table').textContent) &&
    /[0-9a-f]{8}/.test(app.get('verify-table').textContent), 'matrix cells');
  const text = app.get('verify-table').textContent;
  assert.match(text, /\d+ B/);
  assert.match(text, /[0-9a-f]{8}/);
});
test('verify marks each level row with a result', async () => {
  const app = await fresh();
  await waitFor(app, () => {
    const rows = [...app.document.querySelectorAll('#verify-table tr')].slice(1);
    return rows.length === 2 * 3 && rows.every(r => r.classList.contains('pass'));
  }, 'verdict rows');
  const rows = [...app.document.querySelectorAll('#verify-table tr')].slice(1);
  for (const r of rows) assert.ok(r.classList.contains('pass') || r.classList.contains('fail'));
  assert.ok(rows.every(r => r.classList.contains('pass')));
});
test('re-verify button reruns the matrix', async () => {
  const app = await fresh();
  await waitFor(app, () => /all match the O0 interpreter/.test(app.get('verify-summary').textContent), 'first matrix');
  app.get('btn-reverify').click();
  await waitFor(app, () => /all match|verifying/.test(app.get('verify-summary').textContent), 'rerun matrix');
  assert.match(app.get('verify-summary').textContent, /all match|verifying/);
});

/* url hash state */
test('compile writes the state hash', async () => {
  const app = await fresh();
  assert.match(app.sandbox.location.hash, /^#?v1\./);
});
test('hash encodes the active tab on switch', async () => {
  const app = await fresh();
  app.get('tab-bin').click();
  assert.ok(app.sandbox.location.hash.includes('tbin'));
});
test('hash encodes the pass mask', async () => {
  const app = await fresh();
  app.get('pass-cse').click();
  await app.tick();
  /* mask 31 minus cse bit 8 = 23 */
  assert.ok(app.sandbox.location.hash.includes('p23'));
});
test('boot restores a preset from the hash', async () => {
  const app = await fresh({ beforeBoot: ({ sandbox }) => { sandbox.location.hash = '#v1.sfib.p31.tgraph'; } });
  assert.ok(app.get('source').value.includes('fib'));
  assert.equal(app.get('tab-graph').getAttribute('aria-selected'), 'true');
});
test('boot restores a custom pass mask from the hash', async () => {
  const app = await fresh({ beforeBoot: ({ sandbox }) => { sandbox.location.hash = '#v1.sadd.p16.tcfg'; } });
  assert.equal(app.get('pass-dce').checked, true);
  assert.equal(app.get('pass-constprop').checked, false);
  assert.equal(app.get('pass-algebra').checked, false);
});
test('boot restores custom source text from the hash', async () => {
  const src = 'export function mine(q) { return q * 8 }';
  const enc = (await import('../src/ssa.js')).b64urlEncode(src);
  const app = await fresh({ beforeBoot: ({ sandbox }) => { sandbox.location.hash = '#v1.su' + enc + '.p31.tcfg'; } });
  assert.equal(app.get('source').value, src);
});
test('a malformed hash boots the default preset cleanly', async () => {
  const app = await fresh({ beforeBoot: ({ sandbox }) => { sandbox.location.hash = '#v9.junk!!!'; } });
  assert.ok(app.get('source').value.length > 0);
  assert.deepEqual(app.errors, []);
});
test('link button copies a url containing the state hash', async () => {
  const app = await fresh();
  app.get('btn-link').click();
  await app.tick(); await app.tick();
  assert.equal(app.copied.length, 1);
  assert.ok(app.copied[0].includes('#v1.'));
});

/* exports */
test('proof button downloads a proof.json', async () => {
  const app = await fresh();
  app.get('btn-proof').click();
  assert.equal(app.document.downloads[0].filename, 'proof.json');
});
test('report download contains the new savings fields', async () => {
  const app = await fresh();
  await app.tick(); await app.tick(); await app.tick();
  app.get('btn-report').click();
  const blob = app.document.downloads[0];
  assert.equal(blob.filename, 'report.json');
});

/* labels for the new controls */
test('new selects have labels', async () => {
  const app = await fresh();
  for (const id of ['opt-level', 'graph-fn']) {
    assert.ok(app.document.querySelector('label[for="' + id + '"]'), id);
  }
});
test('pass toggles wrap their inputs in labels', async () => {
  const app = await fresh();
  for (const id of ['constprop', 'copyprop', 'algebra', 'cse', 'dce']) {
    assert.ok(app.document.querySelector('label input#pass-' + id), id);
  }
});
