import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile, cfgGraph, phiCopies, uleb, diffLines } from '../src/ssa.js';

const LOOP = 'export function f(n) { let i = 0; let s = 0; while i < n { s = s + i; i = i + 1 } return s }';
const BRANCH = 'export function f(x) { let m = 0; if x { m = 1 } else { m = 2 } return m }';

/* cfgGraph */
test('graph has one node per block including unreachable', () => {
  const c = compile(LOOP);
  const g = cfgGraph(c.cfg.functions[0]);
  assert.equal(g.blocks.length, c.cfg.functions[0].blocks.length);
});
test('graph entry is the function entry', () => {
  const g = cfgGraph(compile(LOOP).cfg.functions[0]);
  assert.equal(g.entry, 0);
  assert.equal(g.blocks[0].idom, -1);
});
test('loop graph edges carry branch kinds', () => {
  const g = cfgGraph(compile(LOOP).cfg.functions[0]);
  const kinds = g.edges.map(e => e.kind).sort();
  assert.ok(kinds.includes('true'));
  assert.ok(kinds.includes('false'));
  assert.ok(kinds.includes('jmp'));
});
test('every dom edge mirrors the computed idom', () => {
  const c = compile(LOOP);
  const f = c.cfg.functions[0];
  const g = cfgGraph(f);
  for (const e of g.domEdges) assert.equal(f.idom[e.to], e.from);
});
test('dom edges form a tree over reachable blocks', () => {
  const g = cfgGraph(compile(LOOP).cfg.functions[0]);
  const reachable = g.blocks.filter(b => !b.unreachable);
  assert.equal(g.domEdges.length, reachable.length - 1);
});
test('graph records phi counts per block', () => {
  const g = cfgGraph(compile(LOOP).cfg.functions[0]);
  const head = g.blocks.find(b => b.label === 'loop-head');
  assert.ok(head.phis >= 2);
});
test('graph exposes the dominance frontier sets', () => {
  const g = cfgGraph(compile(BRANCH).cfg.functions[0]);
  assert.ok(Object.keys(g.df).length > 0);
});
test('unreachable blocks get no outgoing edges', () => {
  const g = cfgGraph(compile('export function f(x) { if x { return 1 } else { return 2 } let y = 3; return y }').cfg.functions[0]);
  const dead = g.blocks.find(b => b.unreachable);
  assert.ok(dead);
  assert.ok(!g.edges.some(e => e.from === dead.id));
});

/* phiCopies */
test('phiCopies lists one edge per predecessor of each phi block', () => {
  const c = compile(LOOP);
  const copies = phiCopies(c.cfg.functions[0]);
  assert.equal(copies.length, 2);
  const preds = copies.map(e => e.pred).sort();
  const head = c.cfg.functions[0].blocks.find(b => b.label === 'loop-head');
  assert.deepEqual(preds, head.preds.slice().sort());
});
test('phiCopies byte encodings match the emitter opcodes', () => {
  const c = compile(BRANCH);
  const copies = phiCopies(c.cfg.functions[0]);
  for (const edge of copies) {
    for (const cp of edge.copies) {
      assert.equal(cp.getBytes[0], 0x20);
      assert.deepEqual(cp.getBytes.slice(1), uleb(cp.fromLocal));
      assert.equal(cp.setBytes[0], 0x21);
      assert.deepEqual(cp.setBytes.slice(1), uleb(cp.toLocal));
    }
  }
});
test('phi copy locals are valid wasm local indices', () => {
  const c = compile(LOOP);
  const copies = phiCopies(c.cfg.functions[0]);
  for (const edge of copies) {
    for (const cp of edge.copies) {
      assert.ok(Number.isInteger(cp.toLocal) && cp.toLocal >= 0);
      if (cp.from !== null) assert.ok(Number.isInteger(cp.fromLocal) && cp.fromLocal >= 0);
    }
  }
});
test('phiCopies empty for a straight line function', () => {
  const c = compile('export function f(x) { return x + 1 }');
  assert.equal(phiCopies(c.cfg.functions[0]).length, 0);
});

/* diffLines */
test('diffLines identical texts are all context', () => {
  const ops = diffLines('a\nb\nc', 'a\nb\nc');
  assert.ok(ops.every(o => o.t === ' '));
});
test('diffLines insertion produces plus lines', () => {
  const ops = diffLines('a\nc', 'a\nb\nc');
  assert.equal(ops.filter(o => o.t === '+').length, 1);
  assert.equal(ops.filter(o => o.t === '-').length, 0);
});
test('diffLines deletion produces minus lines', () => {
  const ops = diffLines('a\nb\nc', 'a\nc');
  assert.equal(ops.filter(o => o.t === '-').length, 1);
});
test('diffLines substitution is del plus add', () => {
  const ops = diffLines('a\nb', 'a\nx');
  assert.ok(ops.some(o => o.t === '-'));
  assert.ok(ops.some(o => o.t === '+'));
});
test('diffLines preserves every line of both texts', () => {
  const ops = diffLines('a\nb\nc\nd', 'a\nx\nc\ny');
  const minus = ops.filter(o => o.t === '-').map(o => o.x);
  const plus = ops.filter(o => o.t === '+').map(o => o.x);
  const ctx = ops.filter(o => o.t === ' ').map(o => o.x);
  assert.deepEqual([...minus, ...ctx].sort(), ['a','b','c','d'].sort());
  assert.deepEqual([...plus, ...ctx].sort(), ['a','c','x','y'].sort());
});
test('diffLines is deterministic', () => {
  assert.deepEqual(diffLines('x\ny\nz', 'x\nw\nz'), diffLines('x\ny\nz', 'x\nw\nz'));
});
