/** The Store package's version (packaging/desktop/store-version.cjs): every release is higher than the one before. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { storeVersion, withStoreVersion } = createRequire(import.meta.url)('../../packaging/desktop/store-version.cjs');

test('each release in order gets a higher Store version that ends in 0', () => {
  const order = ['1.0.0-beta.11', '1.0.0-beta.11.2', '1.0.0-beta.12', '1.0.0-beta.12.1', '1.0.0-beta.13', '1.0.0', '1.0.1', '1.0.14', '1.1.0-beta.1', '1.1.0', '2.0.0-beta.1'];
  const parts = order.map((v) => storeVersion(v).split('.').map(Number));
  for (const p of parts) {
    assert.equal(p.length, 4);
    assert.equal(p[3], 0);
    assert.ok(p.every((n) => n <= 65535));
  }
  for (let i = 1; i < parts.length; i++) {
    const at = parts[i].findIndex((n, k) => n !== parts[i - 1][k]);
    assert.ok(at >= 0 && parts[i][at] > parts[i - 1][at], `${order[i]} must be higher than ${order[i - 1]}`);
  }
  assert.equal(storeVersion('1.0.0-beta.12'), '1.0.1200.0');
});

test('a version without a place in the order is refused', () => {
  for (const v of ['1.0.0-rc.1', '1.0.1-beta.1', '1.0.0-beta.50', '1.0.0-beta.1.100', '0.9.0', '1.0', '']) {
    assert.throws(() => storeVersion(v), /No Store version/, v);
  }
});

test('only the Identity of the manifest changes', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>\n<Package>\n  <Identity Name="A.B"\n    ProcessorArchitecture="x64"\n    Publisher='CN=X'\n    Version="1.0.0.0" />\n  <TargetDeviceFamily MinVersion="10.0.14316.0" />\n</Package>`;
  assert.equal(withStoreVersion(xml, '1.0.1200.0'), xml.replace('Version="1.0.0.0"', 'Version="1.0.1200.0"'));
  assert.throws(() => withStoreVersion('<Package/>', '1.0.1200.0'), /no Identity/);
});
