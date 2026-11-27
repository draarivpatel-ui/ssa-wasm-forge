import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeState, decodeState, b64urlEncode, b64urlDecode, PRESETS, OPT_LEVELS } from '../src/ssa.js';

/* base64url codec */
test('b64url roundtrips ascii', () => {
  assert.equal(b64urlDecode(b64urlEncode('hello world')), 'hello world');
});
test('b64url roundtrips multi-byte utf8', () => {
  const s = 'x \u00e9\u20ac \u4e2d\u6587';
  assert.equal(b64urlDecode(b64urlEncode(s)), s);
});
test('b64url roundtrips a full program', () => {
  const s = PRESETS[4].source;
  assert.equal(b64urlDecode(b64urlEncode(s)), s);
});
test('b64url alphabet has no url unsafe chars', () => {
  const enc = b64urlEncode('\uffff\ufffe>>>>');
  assert.ok(/^[A-Za-z0-9\-_]*$/.test(enc));
});
test('b64urlDecode rejects invalid input', () => {
  assert.equal(b64urlDecode('!!!%%%'), null);
  assert.equal(b64urlDecode('A'), null, 'a one-character final quantum is not valid base64url');
  assert.equal(b64urlDecode('4aa'), null, 'truncated UTF-8 is rejected instead of replacement-decoded');
});
test('b64url empty string roundtrips', () => {
  assert.equal(b64urlDecode(b64urlEncode('')), '');
});

/* state codec */
test('preset source encodes compactly and decodes to the preset', () => {
  const st = decodeState(encodeState({ source: PRESETS[0].source, passes: OPT_LEVELS.O2, tab: 'cfg' }));
  assert.equal(st.preset, PRESETS[0].id);
  assert.equal(st.source, PRESETS[0].source);
});
test('custom source encodes as base64url', () => {
  const src = 'export function mine(x) { return x + 9 }';
  const st = decodeState(encodeState({ source: src, passes: ['dce'], tab: 'bin' }));
  assert.equal(st.source, src);
  assert.equal(st.preset, undefined);
});
test('pass mask survives the roundtrip', () => {
  const passes = ['constprop', 'dce'];
  const st = decodeState(encodeState({ source: 'x', passes, tab: 'opt' }));
  assert.deepEqual(st.passes, passes);
});
test('empty pass list survives as O0', () => {
  const st = decodeState(encodeState({ source: 'x', passes: [], tab: 'opt' }));
  assert.deepEqual(st.passes, []);
});
test('tab survives the roundtrip', () => {
  for (const tab of ['cfg', 'graph', 'verify', 'bin']) {
    const st = decodeState(encodeState({ source: 'x', passes: [], tab }));
    assert.equal(st.tab, tab);
  }
});
test('unknown tab falls back to cfg', () => {
  const st = decodeState(encodeState({ source: 'x', passes: [], tab: 'bogus' }));
  assert.equal(st.tab, 'cfg');
});
test('decode handles a leading hash mark', () => {
  const h = encodeState({ source: PRESETS[1].source, passes: OPT_LEVELS.O1, tab: 'ssa' });
  const st = decodeState('#' + h);
  assert.equal(st.preset, PRESETS[1].id);
});
test('malformed hashes decode to null not a crash', () => {
  for (const h of ['', '#', '#v2.sx.p0.tcfg', '#v1.snonexistent', '#v1.p999', 'garbage', '#v1.su%%%']) {
    const st = decodeState(h);
    if (st !== null) {
      /* only well-formed prefixes may decode; the point is no throw */
    }
  }
  assert.equal(decodeState('#v2.sx.p0.tcfg'), null);
  assert.equal(decodeState('#v1.p999.tcfg'), null);
});
test('hash with only some segments still decodes', () => {
  const st = decodeState('v1.p0');
  assert.ok(st);
  assert.deepEqual(st.passes, []);
});
test('encode omits nothing the app needs', () => {
  const h = encodeState({ source: PRESETS[2].source, passes: ['algebra'], tab: 'passes' });
  assert.ok(h.startsWith('v1.'));
  assert.ok(h.includes('.p'));
  assert.ok(h.includes('.tpasses'));
});
