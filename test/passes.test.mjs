import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, buildCFG, toSSA, optimize, compile, interpret, verifySSA,
  normalizePasses, passMask, maskPasses, instrCount, liveBlocks,
  PASS_DEFS, OPT_LEVELS } from '../src/ssa.js';

const opt = (src, passes) => {
  const m = buildCFG(parse(src));
  for (const f of m.functions) toSSA(f);
  optimize(m, { passes });
  return m;
};
const live = f => liveBlocks(f).flatMap(b => b.instrs).filter(i => !i.removed);

/* pass selection */
test('normalizePasses undefined means full O2', () => {
  assert.deepEqual(normalizePasses(), OPT_LEVELS.O2);
});
test('normalizePasses O0 is empty', () => {
  assert.deepEqual(normalizePasses('O0'), []);
});
test('normalizePasses O1 has three passes', () => {
  assert.deepEqual(normalizePasses('O1'), ['constprop', 'copyprop', 'dce']);
});
test('pass subsets run in canonical order not request order', () => {
  assert.deepEqual(normalizePasses(['dce', 'constprop']), ['constprop', 'dce']);
  assert.deepEqual(normalizePasses(['cse', 'copyprop', 'dce']), ['copyprop', 'cse', 'dce']);
});
test('unknown pass id is rejected', () => {
  assert.throws(() => normalizePasses(['constprop', 'nuke']), /unknown optimization pass/);
});
test('unknown level is rejected', () => {
  assert.throws(() => normalizePasses('O9'), /unknown optimization level/);
});
test('passMask roundtrips through maskPasses', () => {
  for (const lvl of Object.keys(OPT_LEVELS)) {
    const passes = OPT_LEVELS[lvl];
    assert.deepEqual(maskPasses(passMask(passes)), passes);
  }
});
test('maskPasses rejects out of range masks', () => {
  assert.equal(maskPasses(1 << PASS_DEFS.length), null);
  assert.equal(maskPasses(-1), null);
  assert.equal(maskPasses(1.5), null);
});
test('mask 0 is a valid empty selection', () => {
  assert.deepEqual(maskPasses(0), []);
});
test('all five passes are registered', () => {
  assert.deepEqual(PASS_DEFS.map(p => p.id), ['constprop', 'copyprop', 'algebra', 'cse', 'dce']);
});

/* algebraic simplification */
const alg = (src, extra = []) => opt(src, ['algebra', ...extra]);
test('algebra: x + 0 aliases to x', () => {
  const m = alg('export function f(x) { let y = x + 0; return y }');
  assert.ok(m.stats.algebra >= 1);
  assert.equal(interpret(m, 'f', [41]), 41);
});
test('algebra: 0 + x aliases to x', () => {
  const m = alg('export function f(x) { return 0 + x }');
  assert.ok(m.stats.algebra >= 1);
  assert.equal(interpret(m, 'f', [9]), 9);
});
test('algebra: x - 0 aliases to x', () => {
  const m = alg('export function f(x) { return x - 0 }');
  assert.equal(interpret(m, 'f', [7]), 7);
});
test('algebra: x - x folds to zero', () => {
  const m = alg('export function f(x) { return x - x }');
  assert.equal(interpret(m, 'f', [7]), 0);
});
test('algebra: x * 1 aliases both sides', () => {
  const m = alg('export function f(x) { return (x * 1) + (1 * x) }');
  assert.equal(interpret(m, 'f', [6]), 12);
});
test('algebra: x * 0 folds to zero', () => {
  const m = alg('export function f(x) { return x * 0 + 5 }');
  assert.equal(interpret(m, 'f', [6]), 5);
});
test('algebra: x / 1 aliases to x', () => {
  const m = alg('export function f(x) { return x / 1 }');
  assert.equal(interpret(m, 'f', [8]), 8);
});
test('algebra: x / -1 is NOT simplified (INT_MIN trap)', () => {
  const m = alg('export function f(x) { return x / -1 }');
  const f = m.functions[0];
  assert.ok(live(f).some(i => i.op === 'bin' && i.sym === '/'));
  assert.throws(() => interpret(m, 'f', [-2147483648]), /trap/);
});
test('algebra: 0 / x keeps trap when x may be zero', () => {
  const m = alg('export function f(x) { return 0 / x }');
  const f = m.functions[0];
  assert.ok(live(f).some(i => i.op === 'bin' && i.sym === '/'));
  assert.throws(() => interpret(m, 'f', [0]), /trap/);
});
test('algebra: 0 / x folds only when x is a nonzero constant', () => {
  const m = opt('export function f() { return 0 / 3 }', ['algebra']);
  assert.equal(interpret(m, 'f', []), 0);
  const f = m.functions[0];
  assert.ok(!live(f).some(i => i.op === 'bin' && i.sym === '/'));
});
test('algebra: x % 1 folds to zero', () => {
  const m = alg('export function f(x) { return x % 1 }');
  assert.equal(interpret(m, 'f', [-2147483648]), 0);
});
test('algebra: x % -1 folds to zero', () => {
  const m = alg('export function f(x) { return x % -1 }');
  assert.equal(interpret(m, 'f', [7]), 0);
});
test('algebra: x % x keeps trap when x may be zero', () => {
  const m = alg('export function f(x) { return x % x }');
  const f = m.functions[0];
  assert.ok(live(f).some(i => i.op === 'bin' && i.sym === '%'));
  assert.throws(() => interpret(m, 'f', [0]), /trap/);
});
test('algebra: bitwise identities', () => {
  const m = alg('export function f(x) { return (x & x) + (x | 0) + (x ^ 0) }');
  assert.equal(interpret(m, 'f', [9]), 27);
});
test('algebra: annihilators', () => {
  const m = alg('export function f(x) { return (x & 0) + (x | -1) + (x ^ x) }');
  assert.equal(interpret(m, 'f', [9]), -1);
});
test('algebra: self comparisons fold', () => {
  const m = alg('export function f(x) { return (x == x) + (x != x) + (x < x) + (x <= x) + (x > x) + (x >= x) }');
  assert.equal(interpret(m, 'f', [9]), 3);
});
test('algebra: x && 0 folds to zero', () => {
  const m = alg('export function f(x) { return x && 0 }');
  assert.equal(interpret(m, 'f', [9]), 0);
});
test('algebra: x || nonzero folds to one', () => {
  const m = alg('export function f(x) { return x || 4 }');
  assert.equal(interpret(m, 'f', [0]), 1);
});
test('algebra: double negation cancels', () => {
  const m = opt('export function f(x) { let a = -x; let b = -a; return b }', ['algebra']);
  assert.equal(interpret(m, 'f', [5]), 5);
  assert.equal(interpret(m, 'f', [-2147483648]), -2147483648);
});

/* common subexpression elimination */
test('cse: identical bin in dominated block is shared', () => {
  const m = opt('export function f(x) { let a = x * 3; let r = 0; if x { r = x * 3 } return a + r }', ['cse']);
  assert.ok(m.stats.cse >= 1);
  assert.equal(interpret(m, 'f', [4]), 24);
});
test('cse: sibling blocks never share', () => {
  const m = opt('export function f(x) { let r = 0; if x { r = x * 3 + 1 } else { r = x * 3 + 2 } return r }', ['cse']);
  const muls = live(m.functions[0]).filter(i => i.op === 'bin' && i.sym === '*');
  assert.equal(muls.length, 2);
});
test('cse: same value via separate const temporaries merges', () => {
  const m = opt('export function f(x) { let a = x * 3; if x { } let b = x * 3; return a + b }', ['cse']);
  const muls = live(m.functions[0]).filter(i => i.op === 'bin' && i.sym === '*');
  assert.equal(muls.length, 1);
});
test('cse: commutative operands normalize', () => {
  const m = opt('export function f(a, b) { let x = a * b; let y = b * a; return x - y }', ['cse']);
  assert.equal(interpret(m, 'f', [6, 7]), 0);
});
test('cse: calls are never merged', () => {
  const m = opt('function g(x) { return x } export function f(a) { let p = g(a); let q = g(a); return p + q }', ['cse']);
  const f = m.functions.find(f => f.fn.name === 'f');
  const calls = live(f).filter(i => i.op === 'call');
  assert.equal(calls.length, 2);
});
test('cse: trapping ops may share a dominating copy safely', () => {
  const m = opt('export function f(a, b) { let x = a / b; let y = 0; if b { y = a / b } return x + y }', ['cse']);
  assert.ok(m.stats.cse >= 1);
  assert.equal(interpret(m, 'f', [10, 2]), 10);
  assert.throws(() => interpret(m, 'f', [5, 0]), /trap/);
});

/* pass trace and counts */
test('optimize returns a trace entry per enabled pass', () => {
  const tr = optimize(buildCFG(parse('function f(x) { return x }')), { passes: ['dce'] });
  assert.equal(tr.trace.length, 1);
  assert.equal(tr.trace[0].pass, 'dce');
  const m = buildCFG(parse('export function f(x) { let y = x * 1 + 0; let d = y * 3; return y }'));
  for (const f of m.functions) toSSA(f);
  const r2 = optimize(m, { passes: ['constprop', 'algebra', 'dce'] });
  assert.equal(r2.trace.length, 3);
  assert.deepEqual(r2.trace.map(t => t.pass), ['constprop', 'algebra', 'dce']);
});
test('trace snapshots bracket each pass with counts', () => {
  const c = compile('export function f(x) { let a = x + 0; let d = a * 7; return a }');
  assert.equal(c.passTrace.length, PASS_DEFS.length);
  for (const step of c.passTrace) {
    const bi = step.before.counts.instrs + step.before.counts.phis;
    const ai = step.after.counts.instrs + step.after.counts.phis;
    assert.ok(ai <= bi, step.pass + ' grew the IR');
    assert.ok(step.before.text.length >= 1);
  }
});
test('instrCount excludes removed instrs and unreachable blocks', () => {
  const m = opt('export function f(x) { let d = x * 9; return x }');
  const c = instrCount(m);
  assert.ok(c.instrs < 6);
});
test('optimize with no passes changes nothing', () => {
  const m = opt('export function f(x) { let y = x + 0; return y }', []);
  assert.equal(m.stats.algebra, 0);
  const c = compile('export function f(x) { let y = x + 0; return y }', { passes: [] });
  assert.equal(c.passTrace.length, 0);
  assert.deepEqual(c.bytes, c.unoptBytes);
});
test('every pass marks removals with byPass', () => {
  const c = compile('export function f(x) { let y = x + 0; let d = y * 9; return y }');
  const marks = new Set();
  for (const f of c.cfg.functions) {
    for (const b of f.blocks) for (const i of b.instrs) if (i.byPass) marks.add(i.byPass);
  }
  assert.ok(marks.has('algebra'));
});
test('optimized output still verifies as SSA', () => {
  for (const passes of [[], ['constprop'], ['copyprop', 'cse'], OPT_LEVELS.O2]) {
    const m = buildCFG(parse('export function f(n) { let i = 0; let s = 0; while i < n { s = s + i; i = i + 1 } return s }'));
    for (const f of m.functions) toSSA(f);
    optimize(m, { passes });
    for (const f of m.functions) assert.deepEqual(verifySSA(f), [], 'passes ' + passes);
  }
});
test('compile records the chosen passes and counts', () => {
  const c = compile('export function f(x) { return x + 0 }', { passes: ['algebra'] });
  assert.deepEqual(c.passes, ['algebra']);
  assert.ok(c.preCount.instrs >= c.postCount.instrs);
});
test('unopt listing and emit available on every compile', () => {
  const c = compile('export function f(x) { return x * 2 }');
  assert.ok(c.unoptBytes.length >= c.bytes.length);
  assert.ok(c.unoptWat.includes('(module'));
});
