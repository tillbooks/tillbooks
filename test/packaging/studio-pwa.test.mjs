// D263 unit 5: the Studio installs as an app on a phone (iOS and Android).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root));

/** Width and height from a PNG's IHDR chunk. */
function pngSize(buf) {
  assert.equal(buf.subarray(1, 4).toString('latin1'), 'PNG');
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

test('the manifest names the app, opens standalone at / and lists real icons of the stated size', () => {
  const m = JSON.parse(read('app/public/manifest.webmanifest').toString('utf8'));
  assert.equal(m.short_name, 'TILL');
  assert.equal(m.start_url, '/');
  assert.equal(m.display, 'standalone');
  const sizes = m.icons.map((i) => i.sizes);
  assert.ok(sizes.includes('192x192') && sizes.includes('512x512'), 'Android needs 192 and 512');
  for (const icon of m.icons) {
    const [w, h] = pngSize(read(`app/public${icon.src}`));
    assert.equal(`${w}x${h}`, icon.sizes, icon.src);
  }
  assert.deepEqual(pngSize(read('app/public/apple-touch-icon.png')), [180, 180]);
  assert.ok(existsSync(new URL('app/public/favicon.ico', root)));
});

test('index.html links the manifest WITH the session cookie, and the iOS lines', () => {
  const html = read('app/index.html').toString('utf8');
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest" crossorigin="use-credentials"/,
    'behind the passkey door a manifest fetched without the cookie gets the login page');
  assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png"/);
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /<meta name="theme-color"/);
});

test('till up serves the manifest with its media type', () => {
  assert.match(read('src/api/up.ts').toString('utf8'), /'\.webmanifest': 'application\/manifest\+json/);
});
