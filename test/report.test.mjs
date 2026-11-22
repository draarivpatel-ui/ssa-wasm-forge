import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile, buildReport, fnv1a, instrCount, VERSION } from '../src/ssa.js';

const SRC = 'export function sum(n) { let i = 0; let s = 0; while i < n { s = s + i; i = i + 1 } return s }';

test('fnv1a is an eight hex char fingerprint', () => {
  const h = fnv1a([1, 2, 3]);
  assert.match(h, /^[0-9a-f]{8}$/);
});
test('fnv1a differs on different bytes', () => {
  assert.notEqual(fnv1a([1, 2, 3]), fnv1a([1, 2, 4]));
});
test('fnv1a is deterministic', () => {
  const c = compile(SRC);
  assert.equal(fnv1a(c.bytes), fnv1a(compile(SRC).bytes));
});

test('report carries the tool identity and version', () => {
  const r = buildReport({ compiled: compile(SRC), variants: {}, verify: '', matrix: [] });
  assert.equal(r.tool, 'ssa-wasm-forge');
  assert.equal(r.version, VERSION);
});
test('report records the active passes', () => {
  const r = buildReport({ compiled: compile(SRC, { passes: ['dce'] }), variants: {}, verify: '', matrix: [] });
  assert.deepEqual(r.activePasses, ['dce']);
});
test('report fingerprints the emitted module', () => {
  const c = compile(SRC);
  const r = buildReport({ compiled: c, variants: {}, verify: '', matrix: [] });
  assert.equal(r.sha, fnv1a(c.bytes));
  assert.equal(r.bytes, c.bytes.length);
});
test('report exposes byte savings versus unoptimized', () => {
  const c = compile('export function f(x) { let dead = x * 7; let y = x + 0; return y }');
  const r = buildReport({ compiled: c, variants: {}, verify: '', matrix: [] });
  assert.ok(r.unoptimizedBytes > r.bytes);
  assert.equal(r.byteSavings, r.unoptimizedBytes - r.bytes);
});
test('report lists every function with arity and export flag', () => {
  const c = compile('export function f(a, b) { return a } function g(x) { return x }');
  const r = buildReport({ compiled: c, variants: {}, verify: '', matrix: [] });
  assert.equal(r.functions.length, 2);
  const f = r.functions.find(x => x.name === 'f');
  assert.equal(f.params, 2);
  assert.equal(f.exported, true);
  const g = r.functions.find(x => x.name === 'g');
  assert.equal(g.exported, false);
});
test('report embeds variant fingerprints per level', () => {
  const variants = {
    O0: compile(SRC, { level: 'O0' }),
    O2: compile(SRC, { level: 'O2' })
  };
  const r = buildReport({ compiled: variants.O2, variants, verify: 'ok', matrix: [] });
  assert.equal(r.variants.O0.bytes, variants.O0.bytes.length);
  assert.equal(r.variants.O0.sha, fnv1a(variants.O0.bytes));
  assert.equal(r.variants.O0.instrs, instrCount(variants.O0.cfg).instrs);
  assert.deepEqual(r.variants.O2.passes, r.activePasses);
});
test('report carries verify detail and matrix rows', () => {
  const matrix = [{ level: 'O2', fn: 'sum', checks: 5, fails: 0, skipped: 0, bytes: 90, sha: 'abcdef00' }];
  const r = buildReport({ compiled: compile(SRC), variants: {}, verify: 'differential pass: 5 runs match', matrix });
  assert.equal(r.verify, 'differential pass: 5 runs match');
  assert.deepEqual(r.matrix, matrix);
});
test('report validated flag matches the emitted module', () => {
  const r = buildReport({ compiled: compile(SRC), variants: {}, verify: '', matrix: [] });
  assert.equal(r.validated, WebAssembly.validate(compile(SRC).bytes));
});
test('report serializes to clean JSON', () => {
  const r = buildReport({ compiled: compile(SRC), variants: {}, verify: '', matrix: [] });
  const back = JSON.parse(JSON.stringify(r));
  assert.equal(back.tool, 'ssa-wasm-forge');
});
