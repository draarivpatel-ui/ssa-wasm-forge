import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { lex, interpret, compile } from '../src/ssa.js';
import harness from './dom-harness.cjs';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const boot = opts => harness.boot(dir, opts);
const runWasm = (bytes, name, args) =>
  WebAssembly.instantiate(bytes).then(r => r.instance.exports[name](...args) | 0);

async function compileInApp(source) {
  const app = await boot();
  await app.tick();
  app.get('source').value = source;
  app.get('btn-compile').click();
  await app.tick(); await app.tick();
  return app;
}

async function waitForStatus(app, pattern) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (pattern.test(app.get('status').textContent)) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.match(app.get('status').textContent, pattern);
}

/* a01/a05: call arity is checked at compile time, both directions. */
test('call with too few args is a compile error', () => {
  assert.throws(
    () => compile('function g(a, b) { return a + b } export function f() { return g(5) }'),
    /g takes 2 arguments, got 1/);
});
test('call with too many args is a compile error', () => {
  assert.throws(
    () => compile('function g(a) { return a } export function f() { return g(1, 2, 3) }'),
    /g takes 1 argument, got 3/);
});
test('zero-arg call to two-param function is a compile error', () => {
  assert.throws(
    () => compile('function g(a, b) { return a } export function f() { return g() }'),
    /takes 2 arguments, got 0/);
});
test('exact arity calls still compile and run', async () => {
  const c = compile('function g(a, b) { return a + b } export function f() { return g(5, 7) }');
  assert.equal(await runWasm(c.bytes, 'f', []), 12);
});

/* a02/minimize-720: dead code after an all-returning if compiles cleanly. */
for (const [name, src] of [
  ['assign', 'export function f(x) { if x { return 1 } else { return 2 } let y = 3; return y }'],
  ['exprstmt', 'export function f(x) { if x { return 1 } else { return 2 } x + 1; return x }'],
  ['nested', 'export function f(x) { if x { if x { return 1 } else { return 2 } x = 4 } return 5 }'],
  ['while after', 'export function f(x) { if x { return 1 } else { return 2 } while x { x = x - 1 } return x }'],
  ['if after', 'export function f(x) { if x { return 1 } else { return 2 } if x { x = 1 } return x }'],
]) {
  test('code after all-returning if compiles and validates: ' + name, () => {
    const c = compile(src);
    assert.equal(WebAssembly.validate(c.bytes), true);
  });
}
test('all-returning if at function end emits valid wasm', () => {
  const c = compile('export function f(p0) { if (p0) { return 3 } else { return 4 } }');
  assert.equal(WebAssembly.validate(c.bytes), true);
});
test('all-returning if at function end returns correctly', async () => {
  const c = compile('export function f(p0) { if (p0) { return 3 } else { return 4 } }');
  assert.equal(await runWasm(c.bytes, 'f', [1]), 3);
  assert.equal(await runWasm(c.bytes, 'f', [0]), 4);
});
test('WAT marks dead join fallthrough unreachable', () => {
  const c = compile('export function f(p0) { if (p0) { return 3 } else { return 4 } }');
  assert.match(c.wat, /unreachable/);
});

/* a03: digit-identifier tails on number literals are lex errors. */
for (const src of ['return 123abc', 'return 0x1g', 'let x = 5n; return x', 'return 42let', 'return 1e5']) {
  test('digit-ident tail rejected: ' + JSON.stringify(src), () => {
    assert.throws(() => lex('export function f() { ' + src + ' }'), /malformed number literal/);
  });
}

/* a04: hex literals cap at u32; decimal keeps its i32 range rule. */
test('0xFFFFFFFF lexes as -1', () => {
  const t = lex('return 0xFFFFFFFF').find(x => x.type === 'num');
  assert.equal(t.value.value, -1);
});
test('0x100000000 is a range error', () => {
  assert.throws(() => lex('return 0x100000000'), /hex literal out of u32 range/);
});
test('0x80000000 keeps INT_MIN bit pattern', () => {
  const c = compile('export function f() { return 0x80000000 }');
  assert.equal(interpret(c.cfg, 'f', []), -2147483648);
});

/* a06: WAT param declarations use the SSA names the body references. */
test('WAT params are declared with versioned names', () => {
  const c = compile('export function f(a) { return a + 1 }');
  assert.match(c.wat, /\(param \$a_1\)/);
  assert.match(c.wat, /local\.get \$a_1/);
});

/* a07: recursion depth parity up to the raised budget. */
test('recursion to depth 1000 matches wasm', async () => {
  const c = compile('export function down(n) { if n <= 0 { return 0 } else { return 1 + down(n - 1) } }');
  const iv = interpret(c.cfg, 'down', [1000]);
  const wv = await runWasm(c.bytes, 'down', [1000]);
  assert.equal(iv, wv);
});
test('call depth cap still bounds runaway recursion', () => {
  const c = compile('export function r(n) { return 1 + r(n) }');
  assert.throws(() => interpret(c.cfg, 'r', [0]), /call depth exceeded/);
});

/* a08/a12: step budget covers long loops but still bounds while 1. */
test('150k-iteration loop matches wasm', async () => {
  const c = compile('export function s(n) { let i = 0; let a = 0; while i < n { a = a + i; i = i + 1 } return a }');
  const iv = interpret(c.cfg, 's', [150000]);
  const wv = await runWasm(c.bytes, 's', [150000]);
  assert.equal(iv, wv);
});
test('while 1 still hits the interpreter budget', () => {
  const c = compile('export function f() { while 1 { } }');
  assert.throws(() => interpret(c.cfg, 'f', []), /step limit exceeded/);
});
test('over-budget run skips the wasm call in the app', async () => {
  const app = await compileInApp('export function f() { while 1 { } }');
  app.get('args-input').value = '';
  app.get('btn-run').click();
  await app.tick(); await app.tick(); await app.tick();
  assert.match(app.get('run-result').textContent, /budget|skipped/i);
});

/* a09: long mov chains resolve to the root version. */
test('mov chain of 2000 aliases compiles and runs', async () => {
  const lines = ['export function f(x) {', '  let a0 = x'];
  for (let i = 1; i <= 2000; i++) lines.push(`  let a${i} = a${i - 1}`);
  lines.push('  return a2000', '}');
  const c = compile(lines.join('\n'));
  assert.equal(WebAssembly.validate(c.bytes), true);
  assert.equal(await runWasm(c.bytes, 'f', [7]), 7);
});

/* a11: dominator pass is near-linear and deep nesting errors cleanly. */
test('nested while depth 400 compiles promptly', () => {
  let src = 'export function f(x) { ';
  for (let i = 0; i < 400; i++) src += 'while x > ' + i + ' { ';
  src += 'x = x - 1';
  for (let i = 0; i < 400; i++) src += ' }';
  src += ' return x }';
  const t0 = Date.now();
  const c = compile(src);
  assert.equal(WebAssembly.validate(c.bytes), true);
  assert.ok(Date.now() - t0 < 5000, 'compile took ' + (Date.now() - t0) + 'ms');
});
test('pathological nesting produces a clean error not RangeError', () => {
  const src = 'export function f() { return ' + '('.repeat(5000) + '1' + ')'.repeat(5000) + ' }';
  assert.throws(() => compile(src), /nesting too deep/);
  assert.throws(() => compile(src), e => !(e instanceof RangeError));
});

/* a13: 0- and 3-param functions get real verify runs; no-export runs disabled. */
test('verify covers a 3-param export with real runs', async () => {
  const app = await compileInApp('export function f(a, b, c) { return a + b + c }');
  await waitForStatus(app, /differential pass: 5 runs match/);
});
test('verify covers a 0-param export', async () => {
  const app = await compileInApp('export function f() { return 42 }');
  await waitForStatus(app, /differential pass: 1 runs match/);
});
test('module with no exports offers nothing runnable', async () => {
  const app = await compileInApp('function hidden(a) { return a * 10 }');
  await app.tick(); await app.tick();
  const opts = app.get('fn-select').querySelectorAll('option');
  assert.equal(opts.length, 1);
  assert.equal(opts[0].textContent, 'no exported functions');
  app.get('btn-run').click();
  await app.tick(); await app.tick();
  assert.match(app.get('run-result').textContent, /no exported functions/);
});
test('empty argument element is an error not zero', async () => {
  const app = await compileInApp('export function add(a, b) { return a + b }');
  app.get('args-input').value = '5,,3';
  app.get('btn-run').click();
  await app.tick(); await app.tick();
  assert.match(app.get('run-result').textContent, /empty argument at position 2/);
});
