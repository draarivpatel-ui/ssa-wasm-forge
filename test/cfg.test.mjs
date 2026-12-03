import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, buildCFG, compile } from '../src/ssa.js';

const cfg = s => buildCFG(parse(s)).functions[0];

test('straight line program is one reachable block', () => {
  const f = cfg('function f(a) { let x = a; return x }');
  const live = f.blocks.filter(b => !b.unreachable);
  assert.equal(live.length, 1);
  assert.equal(live[0].term.type, 'ret');
});
test('params get marker instructions in entry', () => {
  const f = cfg('function f(a, b) { return a }');
  const params = f.blocks[0].instrs.filter(i => i.op === 'param');
  assert.deepEqual(params.map(i => i.dst), ['a', 'b']);
});
test('poison zero exists in entry', () => {
  const f = cfg('function f() { return 0 }');
  assert.ok(f.blocks[0].instrs.some(i => i.dst === '.undef'));
});
test('let without init emits const zero', () => {
  const f = cfg('function f() { let x; return x }');
  assert.ok(f.blocks[0].instrs.some(i => i.op === 'const' && i.dst === 'x' && i.value === 0));
});
test('let with init emits a mov', () => {
  const f = cfg('function f() { let x = 5; return x }');
  assert.ok(f.blocks[0].instrs.some(i => i.op === 'mov' && i.dst === 'x'));
});
test('if creates then else join blocks', () => {
  const f = cfg('function f(x) { if x { x = 1 } else { x = 2 } return x }');
  const s = f.fn.body[0];
  assert.ok(f.blocks[s.thenId]);
  assert.ok(f.blocks[s.elseId]);
  assert.ok(f.blocks[s.joinId]);
  assert.deepEqual(f.blocks[s.joinId].preds.sort(), [s.thenEnd, s.elseEnd].sort());
});
test('if without else still gets an empty else block', () => {
  const f = cfg('function f(x) { if x { x = 1 } return x }');
  const s = f.fn.body[0];
  assert.equal(f.blocks[s.elseId].instrs.length, 0);
  assert.equal(f.blocks[s.joinId].preds.length, 2);
});
test('while creates head body exit', () => {
  const f = cfg('function f(n) { while n { n = n - 1 } return n }');
  const s = f.fn.body[0];
  assert.equal(f.blocks[s.headId].term.type, 'br');
  assert.ok(f.blocks[s.headId].preds.includes(s.bodyEnd));
});
test('loop back edge links body end to header', () => {
  const f = cfg('function f(n) { while n { n = n - 1 } return n }');
  const s = f.fn.body[0];
  assert.equal(f.blocks[s.bodyEnd].term.type, 'jmp');
  assert.equal(f.blocks[s.bodyEnd].term.target, s.headId);
});
test('implicit return zero appended to fallthrough tail', () => {
  const f = cfg('function f() { let x = 1 }');
  const tail = f.blocks.find(b => b.term && b.term.type === 'ret');
  assert.ok(tail);
  const last = tail.instrs[tail.instrs.length - 1];
  assert.equal(last.op, 'const');
  assert.equal(last.value, 0);
});
test('code after return is unreachable', () => {
  const f = cfg('function f() { return 1; let x = 2 }');
  const stmt = f.fn.body[1];
  assert.equal(stmt.own, undefined);
});
test('block after all-returning if is unreachable with edges cut', () => {
  const f = cfg('function f(x) { if x { return 1 } else { return 2 } }');
  const join = f.blocks[f.fn.body[0].joinId];
  assert.equal(join.preds.length, 0);
  assert.equal(join.unreachable, true);
});
test('statement own instructions are recorded', () => {
  const f = cfg('function f(a) { let x = a + 1; return x }');
  const s = f.fn.body[0];
  assert.ok(s.own.length >= 2);
  assert.ok(s.own.some(i => i.dst === 'x'));
});
test('call instruction records name and args', () => {
  const f = cfg('function f(a) { return g(a) } function g(x) { return x }');
  const call = f.blocks[0].instrs.find(i => i.op === 'call');
  assert.equal(call.name, 'g');
  assert.equal(call.args.length, 1);
});
test('call to unknown function is rejected', () => {
  assert.throws(() => cfg('function f() { return nope(1) }'), /unknown function/);
});
test('bin instructions record both operands', () => {
  const f = cfg('function f(a, b) { let x = a + b; return x }');
  const bin = f.blocks[0].instrs.find(i => i.op === 'bin' && i.sym === '+');
  assert.equal(bin.a, 'a');
  assert.equal(bin.b, 'b');
});
test('temporary names use dot prefix', () => {
  const f = cfg('function f(a) { let x = a + 1; return x }');
  const temps = f.blocks[0].instrs.filter(i => i.dst && i.dst.startsWith('.t'));
  assert.ok(temps.length > 0);
});
test('nested while body end points at inner structures', () => {
  const f = cfg('function f(n) { while n { while n { n = n - 1 } } return n }');
  const outer = f.fn.body[0];
  const inner = outer.body[0];
  assert.equal(inner.kind, 'while');
  assert.ok(f.blocks[inner.headId].preds.includes(inner.bodyEnd));
});
test('if chain shares the outer join correctly', () => {
  const f = cfg('function f(x) { let m = 0; if x { m = 1 } else { m = 2 } return m }');
  const join = f.blocks[f.fn.body[1].joinId];
  assert.equal(join.preds.length, 2);
});
test('expression statement call survives cfg build', () => {
  const f = cfg('function f() { g(3) } function g(x) { return x }');
  assert.ok(f.blocks[0].instrs.some(i => i.op === 'call'));
});
test('compile preserves the pre SSA CFG apart from the SSA listing', () => {
  const src = 'export function f(x) { let r = 0; if x { r = 1 } else { r = 2 } return r }';
  const c = compile(src, { level: 'O0' });
  assert.equal(c.preSSA.length, 1);
  assert.equal(c.preOpt.length, 1);
  assert.notEqual(c.preSSA[0], c.preOpt[0]);
  assert.ok(!c.preSSA[0].includes(' = phi '), 'pre SSA CFG must not contain phi nodes');
  assert.ok(c.preOpt[0].includes(' = phi '), 'SSA listing must contain phi nodes');
});
