import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uleb, sleb, compile, interpret, PRESETS } from '../src/ssa.js';

/* LEB128 */
test('uleb encodes zero in one byte', () => assert.deepEqual(uleb(0), [0]));
test('uleb encodes 63 in one byte', () => assert.deepEqual(uleb(63), [63]));
test('uleb encodes 64 in one byte', () => assert.deepEqual(uleb(64), [64]));
test('uleb encodes 127 in one byte', () => assert.deepEqual(uleb(127), [127]));
test('uleb encodes 128 in two bytes', () => assert.deepEqual(uleb(128), [0x80, 0x01]));
test('uleb encodes 300', () => assert.deepEqual(uleb(300), [0xac, 0x02]));
test('uleb encodes 624485', () => assert.deepEqual(uleb(624485), [0xe5, 0x8e, 0x26]));
test('uleb encodes max u32', () => {
  const b = uleb(0xffffffff);
  assert.equal(b.length, 5);
  assert.equal(b[4] & 0x80, 0);
});
test('sleb encodes zero', () => assert.deepEqual(sleb(0), [0]));
test('sleb encodes 63 in one byte', () => assert.deepEqual(sleb(63), [63]));
test('sleb encodes 64 in two bytes', () => assert.deepEqual(sleb(64), [0xc0, 0x00]));
test('sleb encodes -1 in one byte', () => assert.deepEqual(sleb(-1), [0x7f]));
test('sleb encodes -64 in one byte', () => assert.deepEqual(sleb(-64), [0x40]));
test('sleb encodes -65 in two bytes', () => assert.deepEqual(sleb(-65), [0xbf, 0x7f]));
test('sleb encodes 123456', () => assert.deepEqual(sleb(123456), [0xc0, 0xc4, 0x07]));
test('sleb encodes INT_MIN', () => {
  const b = sleb(-2147483648);
  assert.equal(b.length, 5);
  assert.equal(b[4] & 0x80, 0);
});

/* module structure */
test('module starts with wasm magic', () => {
  const c = compile('export function f(x) { return x }');
  assert.deepEqual([...c.bytes.slice(0, 4)], [0x00, 0x61, 0x73, 0x6d]);
});
test('module version is one', () => {
  const c = compile('export function f(x) { return x }');
  assert.deepEqual([...c.bytes.slice(4, 8)], [1, 0, 0, 0]);
});
test('emitted module validates', () => {
  for (const p of PRESETS) {
    assert.ok(WebAssembly.validate(compile(p.source).bytes), p.id);
  }
});
test('exported functions appear in export section', async () => {
  const c = compile('export function yes(x) { return x } function no(x) { return x }');
  const inst = (await WebAssembly.instantiate(c.bytes)).instance;
  assert.equal(typeof inst.exports.yes, 'function');
  assert.equal(inst.exports.no, undefined);
});
test('non exported functions are still callable internally', async () => {
  const c = compile('export function f(x) { return g(x) + 1 } function g(x) { return x * 2 }');
  const inst = (await WebAssembly.instantiate(c.bytes)).instance;
  assert.equal(inst.exports.f(4), 9);
});

/* differential: IR interpreter vs real wasm */
async function diff(source, cases) {
  const c = compile(source);
  const inst = (await WebAssembly.instantiate(c.bytes)).instance;
  for (const f of c.cfg.functions.filter(f => f.fn.exported)) {
    for (const args of cases) {
      if (args.length !== f.fn.params.length) continue;
      let wv, iv, werr = false, ierr = false;
      try { wv = inst.exports[f.fn.name](...args) | 0; } catch { werr = true; }
      try { iv = interpret(c.cfg, f.fn.name, args) | 0; } catch { ierr = true; }
      assert.equal(werr, ierr, 'trap mismatch ' + f.fn.name + '(' + args + ')');
      if (!werr) assert.equal(wv, iv, 'value mismatch ' + f.fn.name + '(' + args + ')');
    }
  }
}

test('straight arithmetic matches', () =>
  diff('export function f(a, b) { return a * b + a - b }', [[0,0],[1,1],[3,7],[-4,9],[2147483647,-1],[-2147483648,1],[7,-3]]));
test('comparisons match', () =>
  diff('export function f(a, b) { return (a < b) + (a <= b) + (a > b) + (a >= b) + (a == b) + (a != b) }', [[0,0],[3,7],[7,3],[-4,-4],[2147483647,-2147483648],[-1,0]]));
test('bitwise ops match', () =>
  diff('export function f(a, b) { return (a & b) + (a | b) + (a ^ b) }', [[12,10],[0,0],[-1,-1],[2147483647,255],[-2147483648,2147483647],[305419896,-2023406815]]));
test('if else matches', () =>
  diff('export function f(a, b) { let m = a; if a < b { m = b } return m }', [[3,7],[7,3],[0,0],[-4,9],[2147483647,-1],[-2147483648,-1]]));
test('if without else matches', () =>
  diff('export function f(x) { let m = 7; if x { m = 1 } return m }', [[0],[1],[-1],[2147483647]]));
test('nested if matches', () =>
  diff('export function f(x) { let s = 0; if x > 0 { s = 1 } else { if x < 0 { s = 0 - 1 } } return s }', [[5],[-5],[0],[1],[-2147483648]]));
test('while loop matches', () =>
  diff('export function f(n) { let i = 0; let s = 0; while i < n { s = s + i; i = i + 1 } return s }', [[0],[1],[5],[40],[100]]));
test('gcd matches', () =>
  diff('export function f(a, b) { while b != 0 { let t = b; b = a % b; a = t } return a }', [[12,18],[7,3],[100,-50],[1,-1],[0,5],[17,17]]));
test('recursion matches', () =>
  diff('export function f(n) { if n < 2 { return n } return f(n - 1) + f(n - 2) }', [[0],[1],[2],[5],[10],[12]]));
test('mutual recursion matches', () =>
  diff('export function even(n) { if n == 0 { return 1 } return odd(n - 1) } function odd(n) { if n == 0 { return 0 } return even(n - 1) }', [[0],[1],[2],[7],[20]]));
test('division edge cases match', () =>
  diff('export function f(a, b) { return a / b }', [[7,2],[-7,2],[7,-2],[-7,-2],[0,5],[-2147483648,1],[2147483647,-1]]));
test('remainder edge cases match', () =>
  diff('export function f(a, b) { return a % b }', [[7,3],[-7,3],[7,-3],[-7,-3],[0,5],[-2147483648,-1],[2147483647,-1]]));
test('nested loops match', () =>
  diff('export function f(n) { let i = 0; let c = 0; while i < n { let j = 0; while j < i { c = c + 1; j = j + 1 } i = i + 1 } return c }', [[0],[1],[2],[5],[9]]));
test('if inside loop matches', () =>
  diff('export function f(n) { let i = 0; let s = 0; while i < n { if i % 2 { s = s + i } i = i + 1 } return s }', [[1],[2],[6],[11],[20]]));
test('early return inside loop matches', () =>
  diff('export function f(n) { let i = 0; while i < 100 { if i == n { return i } i = i + 1 } return 0 - 1 }', [[0],[5],[99],[100],[150]]));
test('variable defined only in loop reads as zero first', () =>
  diff('export function f(n) { while n < 3 { let t = n + 10; n = n + 1 } return n }', [[0],[2],[5]]));
test('unary operators match', () =>
  diff('export function f(x) { return (0 - x) + (!x) }', [[0],[1],[-5],[2147483647],[-2147483648]]));
test('logical operators match', () =>
  diff('export function f(a, b) { return (a && b) + (a || b) }', [[0,0],[0,1],[1,0],[1,1],[-1,-1],[5,0]]));
test('implicit return zero on empty function', () =>
  diff('export function f() { }', [[]]));
test('implicit return zero after if', () =>
  diff('export function f(x) { if x { return 1 } }', [[0],[1]]));
test('multi function module matches', () =>
  diff('export function f(x) { return x + 1 } export function g(a, b) { return a * b }', [[5],[3,7],[0],[0,0]]));
test('phi swap in loop matches', () =>
  diff('export function f(n) { let a = 1; let b = 0; while n > 0 { let t = a; a = b; b = t + b; n = n - 1 } return b }', [[1],[2],[3],[5],[10]]));
test('call result feeds branch matches', () =>
  diff('export function f(x) { if g(x) { return 1 } return 0 } function g(x) { return x > 3 }', [[2],[5],[0]]));
test('large constant matches', () =>
  diff('export function f(x) { return x + 2147483647 }', [[0],[1],[-2147483648]]));
test('negative constant matches', () =>
  diff('export function f(x) { return x + (0 - 2147483647) }', [[0],[2147483647],[5]]));
test('hex literal matches', () =>
  diff('export function f(x) { return x + 0x10 }', [[0],[16],[-16]]));
test('chained comparisons match', () =>
  diff('export function f(a, b, c) { return a < b < c }', [[1,2,3],[3,2,1],[1,1,1],[0,5,1]]));
test('traps: div by zero both engines trap', () =>
  diff('export function f(a, b) { return a / b }', [[5,0],[-2147483648,-1]]));
test('traps: rem by zero both engines trap', () =>
  diff('export function f(a, b) { return a % b }', [[5,0]]));
test('deeply nested ifs match', () =>
  diff('export function f(x) { let m = 0; if x > 0 { if x > 1 { if x > 2 { m = 3 } else { m = 2 } } else { m = 1 } } return m }', [[0],[1],[2],[3],[10]]));
test('assign after if uses phi', () =>
  diff('export function f(x) { let m = 0; if x { m = 1 } else { m = 2 } m = m + 10; return m }', [[0],[1],[-1]]));
test('while with complex body matches', () =>
  diff('export function f(n) { let i = 0; let a = 0; let b = 0; while i < n { a = a + i; b = b + a; i = i + 1 } return b }', [[1],[2],[5],[10]]));
test('expression statement call still executes', () =>
  diff('export function f(n) { g(n); return 7 } function g(x) { return x }', [[3]]));
test('wasm validates on degenerate programs', () => {
  for (const src of [
    'function f() { return 0 }',
    'export function f() {}',
    'export function f(x) { return x }',
    'export function f(x) { while x { x = x - 1 } }',
    'export function f(x) { if x { return 1 } return 0 }'
  ]) {
    assert.ok(WebAssembly.validate(compile(src).bytes), src);
  }
});
test('wat text mirrors the binary shape', () => {
  const c = compile('export function f(x) { return x + 1 }');
  assert.ok(c.wat.includes('i32.add'));
  assert.ok(c.wat.includes('(export "f")'));
  assert.ok(c.wat.includes('(result i32)'));
});
test('wat shows loop structure for while', () => {
  const c = compile('export function f(n) { while n { n = n - 1 } return n }');
  assert.ok(c.wat.includes('loop'));
  assert.ok(c.wat.includes('br_if'));
});
test('byte size is deterministic for identical source', () => {
  const src = 'export function f(x) { return x + 1 }';
  assert.equal(compile(src).bytes.length, compile(src).bytes.length);
});
