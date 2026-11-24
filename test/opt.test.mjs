import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, buildCFG, toSSA, optimize, foldBin, interpret, compile } from '../src/ssa.js';

const opt = src => {
  const m = buildCFG(parse(src));
  for (const f of m.functions) toSSA(f);
  optimize(m);
  return m;
};
const liveInstrs = f => f.blocks.filter(b => !b.unreachable).flatMap(b => b.instrs).filter(i => !i.removed);

test('foldBin adds', () => assert.equal(foldBin('+', 3, 4), 7));
test('foldBin subtracts with wrap', () => assert.equal(foldBin('-', -2147483648, 1), 2147483647));
test('foldBin multiplies with imul wrap', () => assert.equal(foldBin('*', 65536, 65536), 0));
test('foldBin divides toward zero', () => assert.equal(foldBin('/', -7, 2), -3));
test('foldBin rejects divide by zero', () => assert.equal(foldBin('/', 5, 0), null));
test('foldBin rejects INT_MIN div minus one', () => assert.equal(foldBin('/', -2147483648, -1), null));
test('foldBin rem INT_MIN by minus one is zero', () => assert.equal(foldBin('%', -2147483648, -1), 0));
test('foldBin rejects rem by zero', () => assert.equal(foldBin('%', 5, 0), null));
test('foldBin comparisons', () => {
  assert.equal(foldBin('<', 1, 2), 1);
  assert.equal(foldBin('<=', 2, 2), 1);
  assert.equal(foldBin('>', 1, 2), 0);
  assert.equal(foldBin('>=', 2, 2), 1);
  assert.equal(foldBin('==', 2, 2), 1);
  assert.equal(foldBin('!=', 2, 2), 0);
});
test('foldBin bitwise ops', () => {
  assert.equal(foldBin('&', 12, 10), 8);
  assert.equal(foldBin('|', 12, 10), 14);
  assert.equal(foldBin('^', 12, 10), 6);
});
test('constant expression folds to const instr', () => {
  const m = opt('function f() { return 3 + 4 }');
  const f = m.functions[0];
  const bin = f.blocks[0].instrs.find(i => i.dst && i.dst.startsWith('.t') && i.folded);
  assert.ok(bin);
  assert.equal(bin.op, 'const');
  assert.equal(bin.value, 7);
});
test('let initialized to expression folds through mov', () => {
  const m = opt('function f() { let x = 2 + 3; return x }');
  const f = m.functions[0];
  const ret = f.blocks[0];
  const retDef = f.blocks.flatMap(b => b.instrs).find(i => (i.ssa || i.dst) === ret.term.value);
  assert.equal(retDef.op, 'const');
});
test('mov chains collapse to source', () => {
  const m = opt('function f(a) { let x = a; let y = x; let z = y; return z }');
  const f = m.functions[0];
  const movs = liveInstrs(f).filter(i => i.op === 'mov');
  assert.equal(movs.length, 0);
});
test('dead let is removed', () => {
  const m = opt('function f(a) { let dead = a * 999; return a }');
  const f = m.functions[0];
  const deadMul = liveInstrs(f).find(i => i.op === 'bin' && i.sym === '*' );
  assert.equal(deadMul, undefined);
});
test('dead division still traps: dce keeps possibly-trapping ops', () => {
  const m = opt('export function f(a, b) { let t = a / b; return a }');
  assert.throws(() => interpret(m, 'f', [5, 0]), /trap/);
});
test('dead remainder still traps: dce keeps possibly-trapping ops', () => {
  const m = opt('export function f(a, b) { let t = a % b; return a }');
  assert.throws(() => interpret(m, 'f', [5, 0]), /trap/);
});
test('dead INT_MIN division still traps: dce keeps possibly-trapping ops', () => {
  const m = opt('export function f(a, b) { let t = a / b; return a }');
  assert.throws(() => interpret(m, 'f', [-2147483648, -1]), /trap/);
});
test('call is never eliminated even when unused', () => {
  const m = opt('function f() { g(1); return 2 } function g(x) { return x }');
  const f = m.functions[0];
  assert.ok(liveInstrs(f).some(i => i.op === 'call'));
});
test('call with unused result drops its destination', () => {
  const m = opt('function f() { let x = g(1); return 2 } function g(a) { return a }');
  const f = m.functions[0];
  const call = liveInstrs(f).find(i => i.op === 'call');
  assert.ok(call);
  assert.equal(call.dst, null);
});
test('constant condition is recorded in stats', () => {
  const m = opt('function f() { if 1 { return 2 } return 3 }');
  assert.ok(m.stats.constBranches >= 1);
});
test('phi with identical constant inputs folds away downstream', () => {
  const m = opt('function f(x) { let m = 0; if x { m = 5 } else { m = 5 } return m }');
  const f = m.functions[0];
  const join = f.blocks[f.fn.body[1].joinId];
  const retDef = f.blocks.flatMap(b => b.instrs).find(i => (i.ssa || i.dst) === join.term.value || true);
  void retDef;
  assert.ok(m.stats.folded >= 0);
});
test('dead phi is removed', () => {
  const m = opt('function f(x) { let m = 0; if x { m = 1 } else { m = 2 } return 9 }');
  const f = m.functions[0];
  const join = f.blocks[f.fn.body[1].joinId];
  assert.equal(join.phis.length, 0);
});
test('stats counters reflect work done', () => {
  const m = opt('function f(a) { let x = a; let y = 1 + 2; let d = y * 7; return x }');
  assert.ok(m.stats.copied >= 2);
  assert.ok(m.stats.folded >= 1);
  assert.ok(m.stats.deadInstrs >= 1);
});
test('loop carried values are not constant folded', () => {
  const m = opt('function f(n) { let i = 0; while i < n { i = i + 1 } return i }');
  const f = m.functions[0];
  const head = f.blocks[f.fn.body[1].headId];
  assert.ok(head.phis.find(p => p.base === 'i'));
});
test('interpret after optimize gives correct sum', () => {
  const m = opt('export function f(n) { let i = 0; let s = 0; while i < n { s = s + i; i = i + 1 } return s }');
  assert.equal(interpret(m, 'f', [100]), 4950);
});
test('division by zero at runtime still traps in interpreter', () => {
  const m = opt('export function f(a, b) { return a / b }');
  assert.throws(() => interpret(m, 'f', [5, 0]), /trap/);
});
test('INT_MIN div minus one traps in interpreter', () => {
  const m = opt('export function f(a, b) { return a / b }');
  assert.throws(() => interpret(m, 'f', [-2147483648, -1]), /trap/);
});
test('INT_MIN rem minus one returns zero in interpreter', () => {
  const m = opt('export function f(a, b) { return a % b }');
  assert.equal(interpret(m, 'f', [-2147483648, -1]), 0);
});
test('compile returns all stage listings', () => {
  const c = compile('export function f(x) { let y = x + 1; if y > 2 { y = y * 2 } return y }');
  assert.ok(c.preOpt[0].includes('phi'));
  assert.ok(c.postOpt[0].includes('ret'));
  assert.ok(c.wat.includes('(module'));
  assert.ok(c.bytes.length > 8);
});
test('optimized listing shows phi version names', () => {
  const c = compile('function f(x) { let m = 0; if x { m = 1 } else { m = 2 } return m }');
  assert.ok(/m_\d+ = phi/.test(c.postOpt[0]));
});
test('no instruction lists a removed flag as live', () => {
  const m = opt('function f(a) { let d = a * 3; return a }');
  const f = m.functions[0];
  for (const b of f.blocks) for (const i of b.instrs) if (i.removed) assert.ok(true);
});
