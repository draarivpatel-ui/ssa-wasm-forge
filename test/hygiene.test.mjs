import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = ['index.html', 'style.css', 'src/ssa.js', 'app.js', 'README.md', 'package.json']
  .map(f => path.join(dir, f));
const read = f => readFileSync(f, 'utf8');

const EM_DASH = '\u2014';
const EN_DASH = '\u2013';

for (const f of files) {
  test(path.basename(f) + ' has no em dash', () => {
    assert.ok(!read(f).includes(EM_DASH), 'em dash found in ' + f);
  });
  test(path.basename(f) + ' has no en dash', () => {
    assert.ok(!read(f).includes(EN_DASH), 'en dash found in ' + f);
  });
  test(path.basename(f) + ' has no smooth scrolling', () => {
    assert.ok(!new RegExp('scroll' + '-behavior' + '\\s*:\\s*smooth', 'i').test(read(f)), 'smooth scroll found in ' + f);
  });
}

test('index.html carries a CSP meta policy', () => {
  const html = read(path.join(dir, 'index.html'));
  assert.ok(/http-equiv="Content-Security-Policy"/i.test(html));
});
test('CSP forbids remote scripts', () => {
  const html = read(path.join(dir, 'index.html'));
  const csp = /http-equiv="Content-Security-Policy"[^>]*content="([^"]+)"/i.exec(html)[1];
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(csp.includes("default-src 'none'"));
});
test('no external URLs in shipped files', () => {
  /* The SVG XML namespace is an identifier string, not a fetched
     resource; createElementNS requires it and nothing downloads it. */
  const XMLNS = 'http://www.w3.org/2000/svg';
  // The social preview image and the canonical page address (og:url) are named by their
  // first-party absolute URLs because link crawlers need them; the page itself never
  // requests them. Anything else stays banned.
  const PREVIEW = 'https://aariv.xyz/ssa-wasm-forge/docs/og-preview.png';
  const SITE = 'https://aariv.xyz/ssa-wasm-forge/';
  for (const f of [path.join(dir, 'index.html'), path.join(dir, 'style.css'), path.join(dir, 'app.js')]) {
    const body = read(f).split(XMLNS).join('').split(PREVIEW).join('').split(SITE).join('');
    assert.ok(!/https?:\/\//.test(body), 'external URL in ' + f);
  }
});
test('all scripts are local files', () => {
  const html = read(path.join(dir, 'index.html'));
  for (const m of html.matchAll(/<script[^>]*src="([^"]+)"/g)) {
    assert.ok(!/^[a-z]+:/.test(m[1]) && !m[1].startsWith('//'), 'remote script ' + m[1]);
  }
});
test('app never assigns innerHTML', () => {
  const app = read(path.join(dir, 'app.js'));
  assert.ok(!/innerHTML\s*=/.test(app));
});
test('app renders user text via textContent', () => {
  const app = read(path.join(dir, 'app.js'));
  assert.ok(app.includes('textContent'));
});
test('html has a viewport meta', () => {
  assert.ok(/name="viewport"/.test(read(path.join(dir, 'index.html'))));
});
test('html lang attribute set', () => {
  assert.ok(/<html lang="en"/.test(read(path.join(dir, 'index.html'))));
});
test('buttons declare type attribute', () => {
  const html = read(path.join(dir, 'index.html'));
  for (const m of html.matchAll(/<button\b[^>]*>/g)) {
    assert.ok(/type="button"/.test(m[0]), 'button missing type: ' + m[0]);
  }
});
test('form controls have labels', () => {
  const html = read(path.join(dir, 'index.html'));
  const labelFor = [...html.matchAll(/<label[^>]*for="([^"]+)"/g)].map(m => m[1]);
  for (const id of ['source', 'fn-select', 'args-input', 'shortcuts-enabled']) {
    assert.ok(labelFor.includes(id) || html.includes('id="' + id + '" aria-label'),
      'no label for ' + id);
  }
});
test('focus visible styling exists for WCAG 2.4.7', () => {
  const css = read(path.join(dir, 'style.css'));
  assert.ok(css.includes(':focus-visible'));
});
test('tab panels use tab and tabpanel roles', () => {
  const html = read(path.join(dir, 'index.html'));
  assert.ok(html.includes('role="tab"'));
  assert.ok(html.includes('role="tabpanel"'));
  assert.ok(html.includes('role="tablist"'));
});
test('badge announces status politely', () => {
  const html = read(path.join(dir, 'index.html'));
  assert.ok(/aria-live="polite"/.test(html));
});
test('error region is an alert', () => {
  const html = read(path.join(dir, 'index.html'));
  assert.ok(/role="alert"/.test(html));
});
test('no AI or generator mentions in shipped source', () => {
  const banned = new RegExp('\\b(' + ['chat' + 'gp' + 't', 'open' + 'ai', 'anthro' + 'pic',
    'cla' + 'ude', 'copi' + 'lot', 'generated ' + 'by', 'powered ' + 'by ai'].join('|') + ')\\b', 'i');
  for (const f of files) {
    assert.ok(!banned.test(read(f)), 'AI mention in ' + f);
  }
});

test('repository scripts never evaluate strings as code', () => {
  const scripts = readdirSync(path.join(dir, 'scripts'))
    .filter(name => /\.(?:mjs|cjs|js)$/.test(name));
  assert.ok(scripts.length > 0);
  for (const name of scripts) {
    const body = read(path.join(dir, 'scripts', name));
    assert.ok(!/(^|[^\w$])eval\s*\(|new\s+Function\s*\(/.test(body), 'dynamic code evaluation in ' + name);
  }
});

test('package test script uses explicit test files and declares a Node target', () => {
  const pkg = JSON.parse(read(path.join(dir, 'package.json')));
  assert.equal(pkg.scripts.test, 'node scripts/run-tests.mjs');
  assert.equal(pkg.engines.node, '>=22');
  const runner = read(path.join(dir, 'scripts', 'run-tests.mjs'));
  assert.ok(runner.includes("'--test'"));
  assert.ok(runner.includes('readdirSync'));
  assert.ok(!pkg.scripts.test.includes('test/'));
});
test('no node_modules required by source', () => {
  const src = read(path.join(dir, 'src/ssa.js')) + read(path.join(dir, 'app.js'));
  assert.ok(!/from\s+['"](?!\.\/)[^'"]+['"]/.test(src), 'bare module import found');
});

test('no generic div carries an author name without an explicit role', () => {
  const html = read(path.join(dir, 'index.html'));
  const offenders = [...html.matchAll(/<div\b[^>]*>/g)]
    .map(m => m[0])
    .filter(tag => /\baria-label=|\baria-labelledby=/.test(tag))
    .filter(tag => !/\brole=/.test(tag));
  assert.deepEqual(offenders, [], 'a generic div has a prohibited author name');
});

test('named readout and run containers expose role=group', () => {
  const html = read(path.join(dir, 'index.html'));
  assert.ok(/<div class="runbox" role="group" aria-label="Differential run">/.test(html));
  assert.ok(/<div class="stats" id="stats" role="group" aria-label="Optimization statistics"><\/div>/.test(html));
});
