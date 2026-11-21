import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lex } from '../src/ssa.js';

test('lexes identifiers and keywords', () => {
  const t = lex('export function f(a) { let x = a }');
  assert.deepEqual(t.map(x => x.type + ':' + x.value).slice(0, 7), [
    'kw:export', 'kw:function', 'ident:f', 'sym:(', 'ident:a', 'sym:)', 'sym:{'
  ]);
});
test('lexes decimal numbers', () => {
  const t = lex('let x = 42');
  assert.equal(t[3].type, 'num');
  assert.equal(t[3].value.value, 42);
});
test('lexes hex numbers', () => {
  const t = lex('let x = 0xFF');
  assert.equal(t[3].value.value, 255);
});
test('lexes multi character operators', () => {
  const t = lex('a <= b >= c == d != e && f || g');
  const syms = t.filter(x => x.type === 'sym').map(x => x.value);
  assert.deepEqual(syms, ['<=', '>=', '==', '!=', '&&', '||']);
});
test('lexes single character operators', () => {
  const t = lex('a + b - c * d / e % f < g > h & i | j ^ k');
  const syms = t.filter(x => x.type === 'sym').map(x => x.value);
  assert.deepEqual(syms, ['+', '-', '*', '/', '%', '<', '>', '&', '|', '^']);
});
test('skips line comments', () => {
  const t = lex('let x = 1 // comment\nlet y = 2');
  assert.deepEqual(t.filter(x => x.type === 'num').map(x => x.value.value), [1, 2]);
});
test('skips hash comments', () => {
  const t = lex('let x = 1 # comment\nlet y = 2');
  assert.deepEqual(t.filter(x => x.type === 'num').map(x => x.value.value), [1, 2]);
});
test('skips block comments', () => {
  const t = lex('let x = /* hidden 999 */ 5');
  assert.equal(t[3].value.value, 5);
});
test('skips multiline block comments', () => {
  const t = lex('let x = 1\n/* a\nb\nc */\nlet y = 2');
  assert.deepEqual(t.filter(x => x.type === 'num').map(x => x.value.value), [1, 2]);
});
test('tracks line numbers', () => {
  const t = lex('let x = 1\nlet y = 2\nlet z = 3');
  assert.equal(t[t.length - 2].line, 3);
});
test('emits eof token last', () => {
  const t = lex('x');
  assert.equal(t.at(-1).type, 'eof');
});
test('rejects unexpected characters', () => {
  assert.throws(() => lex('let x = `hi`'), /unexpected character/);
});
test('rejects unterminated block comment', () => {
  assert.throws(() => lex('/* never ends'), /unterminated block comment/);
});
test('rejects bare hex prefix', () => {
  assert.throws(() => lex('0x'), /bad hex literal/);
});
test('rejects out of range decimal literal', () => {
  assert.throws(() => lex('99999999999'), /out of i32 range/);
});
test('accepts int32 max', () => {
  const t = lex('2147483647');
  assert.equal(t[0].value.value, 2147483647);
});
test('accepts 0x80000000 as INT_MIN bits', () => {
  const t = lex('0x80000000');
  assert.equal(t[0].value.value, -2147483648);
});
test('accepts dollar and underscore in identifiers', () => {
  const t = lex('let _x$9 = 1');
  assert.equal(t[1].value, '_x$9');
});
test('does not split <= into < and =', () => {
  const t = lex('a <= b');
  assert.equal(t.filter(x => x.type === 'sym').length, 1);
});
test('empty source yields only eof', () => {
  const t = lex('');
  assert.equal(t.length, 1);
  assert.equal(t[0].type, 'eof');
});
test('semicolons tokenize', () => {
  const t = lex('x = 1;');
  assert.equal(t[3].value, ';');
});
test('commas tokenize in call args', () => {
  const t = lex('f(a, b)');
  assert.equal(t[3].value, ',');
});
test('exclamation tokenizes', () => {
  const t = lex('!x');
  assert.equal(t[0].value, '!');
});
test('braces and parens tokenize', () => {
  const t = lex('{ ( ) }');
  assert.deepEqual(t.map(x => x.value).slice(0, 4), ['{', '(', ')', '}']);
});
test('column tracking is maintained', () => {
  const t = lex('x  y');
  assert.equal(t[1].col, 4);
});
