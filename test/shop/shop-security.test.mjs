// P00, the two fixes of the automated security review (23.11.2026): the product text is cleaned before a public
// storefront (`shop.push.body_html`), and `shop.push.on_archive = delete` is a person's choice that the preview
// names as `delete`. SYNTHETIC DATA ONLY.

import test from 'node:test';
import assert from 'node:assert/strict';

import { cleanBodyHtml } from '../../dist/core/shop/html.js';
import { SETTINGS } from '../../dist/core/settings/index.js';
import { world, connect } from './world.mjs';

test('sanitize removes script, an onerror attribute, a javascript: href and an iframe', () => {
  const dirty =
    '<p>Frisch <strong>geröstet</strong></p><script>alert(1)</script><img src=x onerror="alert(2)">' +
    '<a href="javascript:alert(3)">klick</a><iframe src="https://evil.example"><p>x</p></iframe>' +
    '<p onclick="alert(4)" class="c">Ende</p><SCRIPT type="x">bad()</SCRIPT><style>p{}</style><!-- c -->';
  const out = cleanBodyHtml(dirty, 'sanitize');
  assert.equal(out, '<p>Frisch <strong>geröstet</strong></p><a>klick</a><p>Ende</p>');
  for (const bad of ['script', 'onerror', 'javascript', 'iframe', 'onclick', 'style', 'class', 'alert']) assert.ok(!out.toLowerCase().includes(bad), bad);
});

test('sanitize keeps the allowlist and safe links; plain_text keeps only text', () => {
  const ok = '<h2>Titel</h2><h3>a</h3><h4>b</h4><p>x<br>y</p><ul><li><em>eins</em></li></ul><ol><li>zwei</li></ol><a href="https://demo-laden.example/k">Link</a><a href="mailto:info@demo-laden.example">Mail</a>';
  assert.equal(cleanBodyHtml(ok, 'sanitize'), ok);
  assert.equal(cleanBodyHtml('<a href="http://x.example" target="_blank" onclick="y()">z</a>', 'sanitize'), '<a href="http://x.example">z</a>');
  assert.equal(cleanBodyHtml('<a href="java&#115;cript:alert(1)">z</a>', 'sanitize'), '<a>z</a>');
  assert.equal(cleanBodyHtml('<script>x</script><p>Hallo <b>Welt</b></p> 1 < 2', 'plain_text'), 'Hallo Welt 1 &lt; 2');
  assert.equal(cleanBodyHtml('<script>never closed', 'sanitize'), '');
});

test('the pushed product text is the cleaned one, and the setting is plain_text-able', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: { texts: { de: { body: '<p>Tasse</p><script>steal()</script>' } } }, idempotencyKey: 's1' });
  const pv = w.call('shop_push_preview', { channelId });
  w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Text', idempotencyKey: 'p1' });
  assert.equal([...w.double.products.values()][0].descriptionHtml, '<p>Tasse</p>');
  assert.equal(SETTINGS.find((s) => s.key === 'shop.push.body_html')?.default, 'sanitize');
});

test('shop.push.on_archive is human-only: an agent seat cannot set delete', () => {
  assert.equal(SETTINGS.find((s) => s.key === 'shop.push.on_archive')?.humanOnly, true);
  const w = world();
  w.deps.actor = 'agent';
  const r = w.call('settings_set', { key: 'shop.push.on_archive', value: 'delete' });
  assert.equal(r.ok, false, JSON.stringify(r));
  w.deps.actor = 'studio';
  assert.equal(w.call('settings_get', { key: 'shop.push.on_archive' }).setting.value, 'archive');
});

test('with on_archive = delete the preview names the item delete before the digest is approved', () => {
  const w = world();
  const { channelId } = connect(w);
  w.call('shop_item_set', { itemId: w.mugId, patch: {}, idempotencyKey: 's1' });
  let pv = w.call('shop_push_preview', { channelId });
  w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Start', idempotencyKey: 'p1' });
  w.call('settings_set', { key: 'shop.push.on_archive', value: 'delete' });
  w.call('archive_item', { itemId: w.mugId });
  pv = w.call('shop_push_preview', { channelId });
  assert.equal(pv.items[0].state, 'delete');
  const r = w.call('shop_push', { channelId, expectPreviewSha256: pv.previewSha256, reason: 'Aus dem Sortiment', idempotencyKey: 'p2' });
  assert.equal(r.counts.deleted, 1);
  assert.equal(w.double.products.size, 0);
});
