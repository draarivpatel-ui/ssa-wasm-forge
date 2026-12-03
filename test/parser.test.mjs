import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/ssa.js';

const ast = s => parse(s);

test('parses an empty function', () => {
  const p = ast('function f() {}');
  assert.equal(p.funcs[0].name, 'f');
  assert.equal(p.funcs[0].body.length, 0);
});
test('parses parameters', () => {
  const p = ast('function f(a, b, c) {}');
  assert.deepEqual(p.funcs[0].params, ['a', 'b', 'c']);
});
test('marks exported functions', () => {
  const p = ast('export function f() {} function g() {}');
  assert.equal(p.funcs[0].exported, true);
  assert.equal(p.funcs[1].exported, false);
});
test('parses let with initializer', () => {
  const s = ast('function f() { let x = 5 }').funcs[0].body[0];
  assert.equal(s.kind, 'let');
  assert.equal(s.init.kind, 'const');
});
test('parses let without initializer', () => {
  const s = ast('function f() { let x }').funcs[0].body[0];
  assert.equal(s.init, null);
});
test('parses assignment', () => {
  const s = ast('function f() { x = y }').funcs[0].body[0];
  assert.equal(s.kind, 'assign');
  assert.equal(s.name, 'x');
});
test('parses if without else', () => {
  const s = ast('function f() { if x { y = 1 } }').funcs[0].body[0];
  assert.equal(s.kind, 'if');
  assert.equal(s.else, null);
});
test('parses if else', () => {
  const s = ast('function f() { if x { y = 1 } else { y = 2 } }').funcs[0].body[0];
  assert.equal(s.else.length, 1);
});
test('parses else if as nested if', () => {
  const s = ast('function f() { if x { a = 1 } else if y { a = 2 } }').funcs[0].body[0];
  assert.equal(s.else[0].kind, 'if');
});
test('parses while', () => {
  const s = ast('function f() { while x { x = x - 1 } }').funcs[0].body[0];
  assert.equal(s.kind, 'while');
  assert.equal(s.body.length, 1);
});
test('parses return', () => {
  const s = ast('function f() { return x + 1 }').funcs[0].body[0];
  assert.equal(s.kind, 'return');
  assert.equal(s.value.kind, 'bin');
});
test('expression statements parse', () => {
  const s = ast('function f() { g(1, 2) }').funcs[0].body[0];
  assert.equal(s.kind, 'exprstmt');
  assert.equal(s.expr.kind, 'call');
});
test('multiplication binds tighter than addition', () => {
  const e = ast('function f() { return a + b * c }').funcs[0].body[0].value;
  assert.equal(e.op, '+');
  assert.equal(e.b.op, '*');
});
test('unary minus binds tighter than binary', () => {
  const e = ast('function f() { return -a + b }').funcs[0].body[0].value;
  assert.equal(e.a.kind, 'un');
});
test('parentheses override precedence', () => {
  const e = ast('function f() { return (a + b) * c }').funcs[0].body[0].value;
  assert.equal(e.op, '*');
  assert.equal(e.a.op, '+');
});
test('comparisons are lower precedence than arithmetic', () => {
  const e = ast('function f() { return a + 1 < b }').funcs[0].body[0].value;
  assert.equal(e.op, '<');
  assert.equal(e.a.op, '+');
});
test('left associative subtraction', () => {
  const e = ast('function f() { return a - b - c }').funcs[0].body[0].value;
  assert.equal(e.a.op, '-');
});
test('call arguments parse', () => {
  const e = ast('function f() { return g(a, b + 1) }').funcs[0].body[0].value;
  assert.equal(e.kind, 'call');
  assert.equal(e.args.length, 2);
});
test('zero argument call parses', () => {
  const e = ast('function f() { return g() }').funcs[0].body[0].value;
  assert.equal(e.args.length, 0);
});
test('logical operators parse as binary', () => {
  const e = ast('function f() { return a && b || c }').funcs[0].body[0].value;
  assert.equal(e.op, '||');
});
test('documented custom precedence binds logical operators above addition', () => {
  const e = ast('function f() { return 1 + 2 && 0 }').funcs[0].body[0].value;
  assert.equal(e.op, '+');
  assert.equal(e.b.op, '&&');
  assert.equal(e.b.a.value, 2);
  assert.equal(e.b.b.value, 0);
});
test('double negation parses', () => {
  const e = ast('function f() { return !!x }').funcs[0].body[0].value;
  assert.equal(e.a.kind, 'un');
});
test('nested blocks parse', () => {
  const p = ast('function f() { if a { if b { c = 1 } } }');
  assert.equal(p.funcs[0].body[0].then[0].kind, 'if');
});
test('semicolons are optional', () => {
  const p = ast('function f() { let x = 1; return x; }');
  assert.equal(p.funcs[0].body.length, 2);
});
test('empty program is rejected', () => {
  assert.throws(() => ast(''), /empty program/);
});
test('duplicate functions are rejected', () => {
  assert.throws(() => ast('function f() {} function f() {}'), /duplicate function/);
});
test('duplicate parameters are rejected', () => {
  assert.throws(() => ast('function f(a, a) {}'), /duplicate parameter/);
});
test('missing close brace is rejected', () => {
  assert.throws(() => ast('function f() { let x = 1'), /unterminated block|expected/);
});
test('stray tokens after program are rejected', () => {
  assert.throws(() => ast('function f() {} xyz'), /expected/);
});
test('assignment needs an expression', () => {
  assert.throws(() => ast('function f() { x = }'), /expected an expression/);
});
test('keywords are not identifiers', () => {
  assert.throws(() => ast('function if() {}'), /expected/);
});
test('return without value is rejected', () => {
  assert.throws(() => ast('function f() { return }'), /expected an expression/);
});
