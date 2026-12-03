// @ts-nocheck
/**
 * D234 W2, A12 US-A12.9 (row use-price-follow, off by default) and US-A12.26 (row life-unpaid, off by default):
 * with `recurring.item_price` = `template` an item price change does not reach the next run, with `item_current` it
 * does (through Artikel's one line filler), and a price a pending change set wins. With `recurring.unpaid_policy` =
 * `pause` a Serie whose own invoice is overdue past `recurring.unpaid_days` drafts nothing and pauses; `continue`
 * drafts. Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, on, setSetting, serie, tick, settled, linesOf, scheduleRow, invoiceCount } from './w2-support.mjs';
import { wiredContext } from '../../dist/api/registry.js';
import { recurringAttentionProvider } from '../../dist/core/recurring/attentionProvider.js';

function withItem(seed) {
  const w = world(seed);
  const item = call(w.deps, 'create_item', { workspaceId: w.workspaceId, name: 'Hosting', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: `${seed}-i` });
  assert.equal(item.ok, true, JSON.stringify(item));
  const s = serie(w, { anchorDate: '2026-07-01', lines: [{ itemId: item.item.id, description: 'Hosting', unitPriceMinor: 5000, taxCode: 'UST81' }] });
  const reprice = () =>
    assert.equal(call(w.deps, 'update_item', { workspaceId: w.workspaceId, itemId: item.item.id, patch: { defaultUnitPriceMinor: 6000 }, idempotencyKey: `${seed}-u` }).ok, true);
  return { w, s, reprice };
}

const lastPrice = (w, id) => linesOf(w, settled(w, id).at(-1).document_id)[0].unit_price_minor;

test('template (default): an item price change does not reach the next run', () => {
  const { w, s, reprice } = withItem('ip1');
  reprice();
  tick(w, '2026-07-16');
  assert.equal(lastPrice(w, s.id), 5000);
});

test('item_current: the run bills the item price of the run day, and the run row names it', () => {
  const { w, s, reprice } = withItem('ip2');
  setSetting(w, 'recurring.item_price', 'item_current');
  reprice();
  tick(w, '2026-07-16');
  assert.equal(lastPrice(w, s.id), 6000);
  assert.deepEqual(JSON.parse(settled(w, s.id)[0].note).itemPrices, [{ position: 1, unitPriceMinor: 6000 }]);
});

test('item_current: a price a pending change set wins over the item', () => {
  const { w, s, reprice } = withItem('ip3');
  setSetting(w, 'recurring.item_price', 'item_current');
  const itemId = s.lines[0].itemId;
  assert.equal(
    call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: { lines: [{ itemId, description: 'Hosting', unitPriceMinor: 4500, taxCode: 'UST81' }] }, effectiveFrom: '2026-07-01' }).ok,
    true,
  );
  reprice();
  tick(w, '2026-07-16');
  assert.equal(lastPrice(w, s.id), 4500, 'the agreed price, not the list price');
});

function unpaidWorld(seed, policy) {
  const w = world(seed);
  assert.equal(
    call(w.deps, 'set_creditor_profile', {
      workspaceId: w.workspaceId,
      creditorName: 'Atelier Feldmann GmbH',
      address: { street: 'Seestrasse', buildingNo: '12', zip: '8002', town: 'Zürich', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }).ok,
    true,
  );
  const s = serie(w, { anchorDate: '2026-07-01' });
  // An invoice of the Serie issued in April, due 30.04.2026 and unpaid: 77 days overdue on 16.07.2026.
  const april = on(w, '2026-04-01');
  const doc = call(april, 'create_document', { workspaceId: w.workspaceId, type: 'invoice', contactId: w.contactId, dueDate: '2026-04-30', lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000, taxCode: 'UST81' }], idempotencyKey: `${seed}-d` });
  assert.equal(doc.ok, true, JSON.stringify(doc));
  const issued = call(april, 'issue_invoice', { workspaceId: w.workspaceId, invoiceId: doc.document.id, idempotencyKey: `${seed}-iss` });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  w.deps.store.db
    .prepare("INSERT INTO recurring_run_log (id, workspace_id, schedule_id, period_key, document_id, outcome, error, due_stamped, ran_at) VALUES (?, ?, ?, '2026-04-01', ?, 'issued', NULL, NULL, '2026-04-01T09:00:00.000Z')")
    .run(`rrun_${seed}`, w.workspaceId, s.id, doc.document.id);
  if (policy !== undefined) setSetting(w, 'recurring.unpaid_policy', policy);
  return { w, s };
}

test('unpaid pause: a 77-day overdue own invoice drafts nothing and pauses; continue drafts; flag drafts and notes it', () => {
  const paused = unpaidWorld('up1', 'pause');
  const res = tick(paused.w, '2026-07-16');
  assert.equal(res.results[0].outcome, 'paused_unpaid', JSON.stringify(res));
  assert.equal(scheduleRow(paused.w, paused.s.id).status, 'paused');
  assert.equal(invoiceCount(paused.w), 1, 'only the April invoice');
  assert.equal(settled(paused.w, paused.s.id).length, 1, 'no run row for July');

  const cont = unpaidWorld('up2');
  tick(cont.w, '2026-07-16');
  assert.equal(scheduleRow(cont.w, cont.s.id).status, 'active');
  assert.equal(invoiceCount(cont.w), 2);

  const flag = unpaidWorld('up3', 'flag');
  tick(flag.w, '2026-07-16');
  assert.equal(invoiceCount(flag.w), 2);
  assert.equal(JSON.parse(settled(flag.w, flag.s.id).at(-1).note).unpaidInvoices.length, 1);
  const flagged = recurringAttentionProvider.list(wiredContext(flag.w.deps, flag.w.workspaceId), { limit: 20 });
  assert.deepEqual(flagged.map((i) => [i.titleKey, i.titleParams.count]), [['attention.item.recurringUnpaid.title', 1]]);

  // Under the days: not unpaid yet.
  const young = unpaidWorld('up4', 'pause');
  setSetting(young.w, 'recurring.unpaid_days', 90);
  tick(young.w, '2026-07-16');
  assert.equal(scheduleRow(young.w, young.s.id).status, 'active');
});
