import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, buildCFG, toSSA, verifySSA, interpret, optimize } from '../src/ssa.js';

const ssa = src => {
  const m = buildCFG(parse(src));
  for (const f of m.functions) toSSA(f);
  return m;
};
const fn0 = m => m.functions[0];

test('entry dominates every reachable block', () => {
  const f = fn0(ssa('function f(x) { if x { x = 1 } return x }'));
  for (const b of f.blocks) {
    if (b.unreachable) continue;
    assert.ok(f.dom[b.id].has(f.entry));
  }
});
test('dominators are reflexive', () => {
  const f = fn0(ssa('function f(x) { return x }'));
  for (const b of f.blocks) if (!b.unreachable) assert.ok(f.dom[b.id].has(b.id));
});
test('join block is dominated by entry not by arms', () => {
  const f = fn0(ssa('function f(x) { if x { x = 1 } else { x = 2 } return x }'));
  const s = f.fn.body[0];
  assert.ok(!f.dom[s.joinId].has(s.thenId));
  assert.ok(!f.dom[s.joinId].has(s.elseId));
  assert.ok(f.dom[s.joinId].has(s.condId));
});
test('arm blocks are dominated by the condition block', () => {
  const f = fn0(ssa('function f(x) { if x { x = 1 } return x }'));
  const s = f.fn.body[0];
  assert.ok(f.dom[s.thenId].has(s.condId));
});
test('immediate dominator of join is the cond block', () => {
  const f = fn0(ssa('function f(x) { if x { x = 1 } else { x = 2 } return x }'));
  const s = f.fn.body[0];
  assert.equal(f.idom[s.joinId], s.condId);
});
test('loop header dominates loop body', () => {
  const f = fn0(ssa('function f(n) { while n { n = n - 1 } return n }'));
  const s = f.fn.body[0];
  assert.ok(f.dom[s.bodyId].has(s.headId));
});
test('loop header is in the body dominance frontier', () => {
  const f = fn0(ssa('function f(n) { while n { n = n - 1 } return n }'));
  const s = f.fn.body[0];
  assert.ok(f.df[s.bodyEnd].has(s.headId));
});
test('join is in the dominance frontier of both arms', () => {
  const f = fn0(ssa('function f(x) { if x { x = 1 } else { x = 2 } return x }'));
  const s = f.fn.body[0];
  assert.ok(f.df[s.thenEnd].has(s.joinId));
  assert.ok(f.df[s.elseEnd].has(s.joinId));
});
test('phi placed at if join for reassigned variable', () => {
  const f = fn0(ssa('function f(x) { let m = 0; if x { m = 1 } else { m = 2 } return m }'));
  const join = f.blocks[f.fn.body[1].joinId];
  const phi = join.phis.find(p => p.base === 'm');
  assert.ok(phi);
  assert.equal(phi.args.size, 2);
});
test('phi placed at loop header for loop variable', () => {
  const f = fn0(ssa('function f(n) { let i = 0; while i < n { i = i + 1 } return i }'));
  const head = f.blocks[f.fn.body[1].headId];
  const phi = head.phis.find(p => p.base === 'i');
  assert.ok(phi);
  assert.equal(phi.args.size, 2);
});
test('no phi for straight line definitions', () => {
  const f = fn0(ssa('function f(a) { let x = a; return x }'));
  for (const b of f.blocks) assert.equal(b.phis.length, 0);
});
test('no phi when only one arm reassigns but still needed', () => {
  const f = fn0(ssa('function f(x) { let m = 0; if x { m = 1 } return m }'));
  const join = f.blocks[f.fn.body[1].joinId];
  assert.equal(join.phis.filter(p => p.base === 'm').length, 1);
});
test('renaming versions variables deterministically', () => {
  const f = fn0(ssa('function f(a) { let x = a; x = x + 1; return x }'));
  const names = [];
  for (const b of f.blocks) for (const i of b.instrs) if (i.ssa) names.push(i.ssa);
  assert.ok(names.includes('a_1'));
  assert.ok(names.includes('x_1'));
  assert.ok(names.includes('x_2'));
});
test('use before definition throws', () => {
  assert.throws(() => ssa('function f() { return z }'), /before any definition/);
});
test('verify passes on valid ssa', () => {
  const f = fn0(ssa('function f(x) { let m = 0; if x { m = 1 } return m }'));
  assert.deepEqual(verifySSA(f), []);
});
test('verify catches a missing phi argument', () => {
  const f = fn0(ssa('function f(x) { let m = 0; if x { m = 1 } return m }'));
  const join = f.blocks[f.fn.body[1].joinId];
  const phi = join.phis[0];
  const pred = [...phi.args.keys()][0];
  phi.args.delete(pred);
  const errs = verifySSA(f);
  assert.ok(errs.some(e => e.includes('missing argument')));
});
test('verify catches a non predecessor phi input', () => {
  const f = fn0(ssa('function f(x) { let m = 0; if x { m = 1 } else { m = 2 } return m }'));
  const join = f.blocks[f.fn.body[1].joinId];
  const phi = join.phis[0];
  phi.args.set(999, 'x_1');
  const errs = verifySSA(f);
  assert.ok(errs.some(e => e.includes('non predecessor')));
});
test('verify catches a use not dominated by def', () => {
  const f = fn0(ssa('function f(x) { let m = 0; if x { m = 1 } return m }'));
  const join = f.blocks[f.fn.body[1].joinId];
  const phi = join.phis.find(p => p.base === 'm');
  const badPred = [...phi.args.keys()].find(p => p !== f.fn.body[1].thenEnd);
  phi.args.set(badPred, 'm_99_fake');
  const errs = verifySSA(f);
  assert.ok(errs.some(e => e.includes('undefined')));
});
test('phi args carry versions from each arm', () => {
  const f = fn0(ssa('function f(x) { let m = 0; if x { m = 1 } else { m = 2 } return m }'));
  const join = f.blocks[f.fn.body[1].joinId];
  const phi = join.phis.find(p => p.base === 'm');
  const args = [...phi.args.values()];
  assert.ok(args.every(a => a.startsWith('m_')));
  assert.equal(new Set(args).size, 2);
});
test('loop body variable phi gets poison zero on entry edge', () => {
  const f = fn0(ssa('function f(n) { while n < 10 { let t = n; n = t + n } return n }'));
  const head = f.blocks[f.fn.body[0].headId];
  for (const phi of head.phis) {
    for (const [p, v] of phi.args) {
      if (!f.blocks[p].instrs.some(i => (i.ssa || i.dst) === v) && f.dom[p] && !f.dom[p].has(0)) {
        assert.equal(v, '.undef_1');
      }
    }
  }
});
test('mutual recursion renames calls', () => {
  const m = ssa('export function a(n) { if n { return b(n - 1) } return 0 } function b(n) { return a(n) }');
  const call = m.functions[0].blocks.flatMap(b => b.instrs).find(i => i.op === 'call');
  assert.equal(call.name, 'b');
  assert.ok(call.dst.startsWith('.t'));
});
test('nested if produces phis only at real joins', () => {
  const m = ssa('function f(x) { let m = 0; if x > 0 { if x > 5 { m = 1 } } return m }');
  const f = fn0(m);
  const inner = f.fn.body[1].then[0];
  const innerJoin = f.blocks[inner.joinId];
  assert.equal(innerJoin.phis.filter(p => p.base === 'm').length, 1);
});
test('if inside loop keeps phi at loop header', () => {
  const m = ssa('function f(n) { let i = 0; let s = 0; while i < n { if i > 2 { s = s + i } i = i + 1 } return s }');
  const f = fn0(m);
  const head = f.blocks[f.fn.body[2].headId];
  assert.ok(head.phis.find(p => p.base === 's'));
  assert.ok(head.phis.find(p => p.base === 'i'));
});
test('return inside one arm still verifies', () => {
  const m = ssa('function f(x) { let m = 5; if x { return m } m = 7; return m }');
  assert.deepEqual(verifySSA(fn0(m)), []);
});
test('interpret runs the ssa form end to end', () => {
  const m = ssa('export function f(n) { let i = 0; let s = 0; while i < n { s = s + i; i = i + 1 } return s }');
  optimize(m);
  assert.equal(interpret(m, 'f', [10]), 45);
});
test('parameter versions are name_1', () => {
  const m = ssa('function f(alpha) { return alpha }');
  const ret = fn0(m).blocks.find(b => b.term && b.term.type === 'ret');
  assert.equal(ret.term.value, 'alpha_1');
});
test('many version chain renames all', () => {
  const m = ssa('function f() { let x = 1; x = 2; x = 3; x = 4; return x }');
  const ret = fn0(m).blocks[0];
  assert.equal(ret.term.value, 'x_4');
});
test('verify catches double definition', () => {
  const m = ssa('function f(a) { let x = a; return x }');
  const f = fn0(m);
  f.blocks[0].instrs.push({ op: 'const', dst: '.tX', ssa: 'x_1', value: 9 });
  const errs = verifySSA(f);
  assert.ok(errs.some(e => e.includes('double definition')));
});
test('temporaries are not versioned', () => {
  const m = ssa('function f(a) { let x = a + 1; return x }');
  const f = fn0(m);
  const bin = f.blocks[0].instrs.find(i => i.op === 'bin');
  assert.ok(bin.dst.startsWith('.t'));
  assert.equal(bin.ssa, undefined);
});
