import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile, interpret, buildReport, PRESETS } from '../src/ssa.js';

/* Semantic equivalence between unoptimized (O0), basic (O1) and full
   (O2) compilation, checked with real WebAssembly.instantiate calls:
   every level's wasm output must agree with the O0 interpreter on a
   grid of inputs. */

const PROGRAMS = {
  recursive: ['export function fib(n) { if n < 2 { return n } return fib(n - 1) + fib(n - 2) }', [[0], [1], [5], [9], [12]]],
  loop: ['export function sum(n) { let i = 0; let s = 0; while i < n { s = s + i; i = i + 1 } return s }', [[0], [1], [40], [100]]],
  branch: ['export function sign(x) { let s = 0; if x > 0 { s = 1 } else { if x < 0 { s = 0 - 1 } } return s }', [[5], [-5], [0], [-2147483648]]],
  gcd: ['export function gcd(a, b) { while b != 0 { let t = b; b = a % b; a = t } return a }', [[12, 18], [7, 3], [100, -50], [17, 17]]],
  mutual: ['export function even(n) { if n == 0 { return 1 } return odd(n - 1) } function odd(n) { if n == 0 { return 0 } return even(n - 1) }', [[0], [7], [20]]],
  bitwise: ['export function bits(a, b) { let x = (a & b) | (a ^ b); x = x + (a & 0) + (x | 0); return x }', [[12, 10], [-1, -1], [305419896, -2023406815]]],
  traps: ['export function div(a, b) { return a / b + (a % b) }', [[7, 2], [-7, 3], [5, 0], [-2147483648, -1]]],
  deadDivTrap: ['export function f(a, b) { let t = a / b; return a }', [[5, 0], [7, 2], [-2147483648, -1]]],
  deadRemTrap: ['export function f(a, b) { let t = a % b; return a }', [[5, 0], [9, 2]]],
  algebra: ['export function f(x) { let y = x * 1 + 0; let z = y - y; return y + z }', [[7], [-9], [0]]],
  phiSwap: ['export function f(n) { let a = 1; let b = 0; while n > 0 { let t = a; a = b; b = t + b; n = n - 1 } return b }', [[1], [3], [10]]],
  nestedLoops: ['export function f(n) { let i = 0; let c = 0; while i < n { let j = 0; while j < i { c = c + 1; j = j + 1 } i = i + 1 } return c }', [[0], [5], [9]]],
  earlyRet: ['export function f(n) { let i = 0; while i < 100 { if i == n { return i } i = i + 1 } return 0 - 1 }', [[5], [99], [150]]],
  logic: ['export function f(a, b) { return (a && b) + (a || b) + (a && 0) + (a || 1) }', [[0, 0], [1, 0], [-1, -1]]],
  logicPrecedence: ['export function f() { return 1 + 2 && 0 }', [[]]],
  eagerLogicTrap: ['export function f() { return 0 && (1 / 0) }', [[]]]
};

const LEVELS = ['O0', 'O1', 'O2'];

async function wasmRun(bytes, name, args) {
  const inst = (await WebAssembly.instantiate(bytes)).instance;
  return inst.exports[name](...args) | 0;
}

for (const [pname, [src, cases]] of Object.entries(PROGRAMS)) {
  test('O0/O1/O2 wasm all match O0 interpreter: ' + pname, async () => {
    const ground = compile(src, { level: 'O0' });
    const variants = Object.fromEntries(LEVELS.map(l => [l, compile(src, { level: l })]));
    for (const lvl of LEVELS) {
      assert.ok(WebAssembly.validate(variants[lvl].bytes), lvl + ' validates');
    }
    const f = ground.cfg.functions.find(f => f.fn.exported);
    for (const args of cases) {
      if (args.length !== f.fn.params.length) continue;
      let gv, gerr = false;
      try { gv = interpret(ground.cfg, f.fn.name, args) | 0; } catch (e) { gerr = true; }
      for (const lvl of LEVELS) {
        let wv, werr = false;
        try { wv = await wasmRun(variants[lvl].bytes, f.fn.name, args); } catch (e) { werr = true; }
        assert.equal(werr, gerr, lvl + ' trap parity ' + pname + '(' + args + ')');
        if (!werr) assert.equal(wv, gv, lvl + ' value ' + pname + '(' + args + ')');
      }
    }
  });
}

test('logical precedence matches the documented custom order', () => {
  const c = compile(PROGRAMS.logicPrecedence[0], { level: 'O0' });
  assert.equal(interpret(c.cfg, 'f', []), 1);
});

test('eager logical operands trap even when the other side is zero', () => {
  const c = compile(PROGRAMS.eagerLogicTrap[0], { level: 'O0' });
  assert.throws(() => interpret(c.cfg, 'f', []), /trap/);
});

test('every preset compiles at all three levels and validates', () => {
  for (const p of PRESETS) {
    for (const lvl of LEVELS) {
      assert.ok(WebAssembly.validate(compile(p.source, { level: lvl }).bytes), p.id + ' ' + lvl);
    }
  }
});

test('all presets agree across levels on real wasm runs', async () => {
  for (const p of PRESETS) {
    const ground = compile(p.source, { level: 'O0' });
    const v2 = compile(p.source, { level: 'O2' });
    const pool = [0, 1, 5, -3, 9];
    for (const f of ground.cfg.functions.filter(f => f.fn.exported)) {
      const args = Array.from({ length: f.fn.params.length }, (_, i) => pool[i % pool.length]);
      let gv, gerr = false;
      try { gv = interpret(ground.cfg, f.fn.name, args) | 0; } catch (e) { gerr = true; }
      let wv, werr = false;
      try { wv = await wasmRun(v2.bytes, f.fn.name, args); } catch (e) { werr = true; }
      assert.equal(werr, gerr, p.id + '/' + f.fn.name);
      if (!werr) assert.equal(wv, gv, p.id + '/' + f.fn.name);
    }
  }
});

test('binary size never grows across optimization levels', () => {
  for (const [src] of Object.values(PROGRAMS)) {
    const o0 = compile(src, { level: 'O0' }).bytes.length;
    const o1 = compile(src, { level: 'O1' }).bytes.length;
    const o2 = compile(src, { level: 'O2' }).bytes.length;
    assert.ok(o1 <= o0, 'O1 <= O0');
    assert.ok(o2 <= o0, 'O2 <= O0');
  }
});

test('unoptimized emit equals the O0 emit byte for byte', () => {
  const c = compile(PROGRAMS.loop[0], { level: 'O0' });
  assert.deepEqual(c.bytes, c.unoptBytes);
});

test('unoptimized wasm runs correctly straight from the pipeline', async () => {
  const c = compile(PROGRAMS.loop[0], { level: 'O0' });
  assert.ok(WebAssembly.validate(c.unoptBytes));
  assert.equal(await wasmRun(c.unoptBytes, 'sum', [100]), 4950);
});

test('instruction count never grows across levels', () => {
  for (const [src] of Object.values(PROGRAMS)) {
    const o0 = compile(src, { level: 'O0' });
    const o2 = compile(src, { level: 'O2' });
    const c0 = o0.postCount.instrs + o0.postCount.phis;
    const c2 = o2.postCount.instrs + o2.postCount.phis;
    assert.ok(c2 <= c0);
  }
});

test('O2 shrinks a program with obvious waste', () => {
  const c0 = compile(PROGRAMS.algebra[0], { level: 'O0' });
  const c2 = compile(PROGRAMS.algebra[0], { level: 'O2' });
  assert.ok(c2.bytes.length < c0.bytes.length);
});

/* determinism */
test('compiling twice yields identical bytes at every level', () => {
  const src = PROGRAMS.recursive[0];
  for (const lvl of LEVELS) {
    assert.deepEqual(compile(src, { level: lvl }).bytes, compile(src, { level: lvl }).bytes);
  }
});
test('report is byte deterministic across compiles', () => {
  const src = PROGRAMS.loop[0];
  const r1 = JSON.stringify(buildReport({ compiled: compile(src), variants: {}, verify: '', matrix: [] }));
  const r2 = JSON.stringify(buildReport({ compiled: compile(src), variants: {}, verify: '', matrix: [] }));
  assert.equal(r1, r2);
});
test('wat differs between O0 and O2 when a pass fires', () => {
  const src = 'export function f(x) { let dead = x * 7; let y = x + 0; return y }';
  const o0 = compile(src, { level: 'O0' });
  const o2 = compile(src, { level: 'O2' });
  assert.notEqual(o0.wat, o2.wat);
});
test('O0 keeps dead code O2 removes', () => {
  const src = 'export function f(x) { let dead = x * 7; return x }';
  const o0 = compile(src, { level: 'O0' });
  const o2 = compile(src, { level: 'O2' });
  assert.ok(o0.wat.includes('i32.mul'));
  assert.ok(!o2.wat.includes('i32.mul'));
});

/* individual pass subsets still emit runnable wasm */
for (const pass of ['constprop', 'copyprop', 'algebra', 'cse', 'dce']) {
  test('solo pass "' + pass + '" emits valid equivalent wasm', async () => {
    const src = 'export function f(n) { let i = 0; let s = 0; while i < n { s = s + i + 0; i = i + 1 } return s }';
    const c = compile(src, { passes: [pass] });
    assert.ok(WebAssembly.validate(c.bytes));
    assert.equal(await wasmRun(c.bytes, 'f', [40]), 780);
  });
}
