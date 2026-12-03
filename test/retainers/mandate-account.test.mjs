// @ts-nocheck
/**
 * D234 W0, B04 US-B04.7 (row use-mandate-account): a Mandat fee books the revenue account of a service. With a
 * fee item the fee line carries the item, so A11 books the item's account; without one it books A11's
 * `invoices.default_revenue_account` (US-A11.15). An unknown item refuses `not_found`, an item in another currency
 * `currency_mismatch`. No literal '3200' is left on the Mandat path. Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { settingsSet } from '../../dist/core/settings/settings.js';
import { w0World, mandat, serviceItem, issueAndLines, linesOf } from './w0-support.mjs';

const revenue = (rows) => rows.filter((r) => r.number.startsWith('3') && r.credit > 0).map((r) => r.number);

test('a fee with a service item posts to the item account 3400', () => {
  const w = w0World({ tag: 'ma1' });
  const item = serviceItem(w, { account: '3400', code: 'UST81' });
  const id = mandat(w, { feeItemId: item });
  const gen = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'ma1-g' });
  assert.equal(gen.ok, true, JSON.stringify(gen));
  assert.equal(linesOf(w, gen.invoiceId)[0].item_id, item);
  assert.deepEqual(revenue(issueAndLines(w, gen.invoiceId, 'ma1-i')), ['3400']);
});

test('a fee without an item posts to the key account', () => {
  const w = w0World({ tag: 'ma2' });
  const set = settingsSet(w.ctx, { key: 'invoices.default_revenue_account', value: '3400', idempotencyKey: 'ma2-k' });
  assert.equal(set.ok, true, JSON.stringify(set));
  const id = mandat(w);
  const gen = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'ma2-g' });
  assert.equal(gen.ok, true, JSON.stringify(gen));
  assert.deepEqual(revenue(issueAndLines(w, gen.invoiceId, 'ma2-i')), ['3400']);
});

test('an unknown fee item refuses not_found; an item in EUR on a CHF Mandat refuses currency_mismatch', () => {
  const w = w0World({ tag: 'ma3' });
  const base = { contactId: w.contactId, period: 'monthly', feeRappen: 1000, startsOn: '2026-06-01', taxCode: 'UST81' };
  assert.equal(w.call('retainer_create', { ...base, feeItemId: 'item_nope', idempotencyKey: 'ma3-a' }).error, 'not_found');
  const euro = serviceItem(w, { name: 'Messestand', currency: 'EUR' });
  assert.equal(w.call('retainer_create', { ...base, feeItemId: euro, idempotencyKey: 'ma3-b' }).error, 'currency_mismatch');
  const id = mandat(w, { startsOn: '2026-07-01' });
  assert.equal(w.call('retainer_update', { retainerId: id, patch: { feeItemId: euro }, idempotencyKey: 'ma3-c' }).error, 'currency_mismatch');
});

test('no literal 3200 is left on the Mandat path', () => {
  for (const f of ['src/core/retainers/draws.ts', 'src/core/retainers/retainers.ts']) {
    const src = readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
    assert.equal(/'3200'/.test(src), false, `${f} names the constant`);
  }
});
