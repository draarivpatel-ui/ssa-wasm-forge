import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'ssa-wasm-forge';
const PREVIEW = 'docs/og-preview.png';
const IMAGE = 'https://aariv.xyz/' + REPO + '/' + PREVIEW;
const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');

function metaContent(key) {
  for (const tag of html.matchAll(/<meta\s[^>]*>/gi)) {
    const attrs = {};
    for (const match of tag[0].matchAll(/([a-z:-]+)="([^"]*)"/gi)) attrs[match[1].toLowerCase()] = match[2];
    if (attrs.property === key || attrs.name === key) return attrs.content;
  }
  return undefined;
}

test('social preview card points at the committed 1200x630 PNG', () => {
  assert.equal(metaContent('og:image'), IMAGE);
  assert.equal(metaContent('twitter:image'), IMAGE);
  assert.equal(metaContent('twitter:card'), 'summary_large_image');
  assert.equal(metaContent('og:image:width'), '1200');
  assert.equal(metaContent('og:image:height'), '630');
  // Pages publishes the repository root, so the URL path is the committed file path.
  assert.equal(new URL(IMAGE).pathname, '/' + REPO + '/' + PREVIEW);

  const png = readFileSync(path.join(ROOT, PREVIEW));
  assert.ok(png.length > 1000, 'preview image is present and not a stub');
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'png signature');
  assert.equal(png.toString('ascii', 12, 16), 'IHDR', 'first chunk is IHDR');
  assert.equal(png.readUInt32BE(16), 1200, 'width');
  assert.equal(png.readUInt32BE(20), 630, 'height');
  assert.equal(png.toString('ascii', png.length - 8, png.length - 4), 'IEND', 'png is complete');
});
