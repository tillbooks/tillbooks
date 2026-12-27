/**
 * D352 (D02 §7f, US-D02.86): the last prices of an item, at this supplier and elsewhere, where the price is typed.
 * SYNTHETIC BY CONSTRUCTION.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { mintWorkspace } from '../api/support.mjs';
import { world } from './purchase-world.mjs';

function shop(key, settings = { 'purchasing.last_prices_shown': 5 }) {
  const s = world(key, { factor: 1, price: 200, settings });
  const expense = s.one("SELECT id FROM account WHERE workspace_id = ? AND number = '4200'", s.workspaceId).id;
  const last = (more = {}) => s.read('po_last_prices', { itemId: s.item, supplierContactId: s.vendor, ...more });
  const sent = (orderDate, price, more = {}, header = {}) => {
    const { poId } = s.must('po_upsert', { supplierContactId: s.vendor, orderDate, lines: [{ itemId: s.item, qty: 10, unitPriceRappen: price, taxCode: 'VST-M', ...more }], ...header });
    s.must('po_send', { poId });
    return poId;
  };
  const bill = (billDate, netMinor, line = {}, header = {}) => {
    const { vendorBillId } = s.must('create_vendor_bill', {
      vendorId: s.vendor, billDate, vendorReference: `R-${billDate}`,
      amountIsGross: false,
      lines: [{ accountId: expense, taxCode: 'VST-M', amountMinor: netMinor, itemId: s.item, quantity: 10, unitPriceMinor: netMinor / 10, ...line }], ...header,
    });
    s.must('post_vendor_bill', { vendorBillId });
    return vendorBillId;
  };
  /** Link every bill line of the item to the first line of an order, as the match does. */
  const link = (poId) => s.db.prepare('UPDATE vendor_bill_line SET po_line_id = ? WHERE workspace_id = ? AND item_id = ?').run(s.read('po_get', { poId }).lines[0].id, s.workspaceId, s.item);
  const brief = (rows) => rows.map((r) => [r.day, r.unitPriceMicro]);
  return { ...s, last, sent, bill, link, brief };
}

test('US-D02.86: this supplier here, the others elsewhere, newest first, each with day, number and quantity', () => {
  const s = shop('lp-two');
  s.sent('2026-05-04', 110);
  const newest = s.sent('2026-06-01', 120);
  s.sent('2026-05-20', 105, {}, { supplierContactId: s.vendor2 });
  const r = s.last();
  assert.deepEqual(s.brief(r.here), [['2026-06-01', 1_200_000], ['2026-05-04', 1_100_000]]);
  assert.deepEqual(s.brief(r.elsewhere), [['2026-05-20', 1_050_000]]);
  const [row] = r.here;
  assert.deepEqual([row.poId, row.currency, row.mainQtyMilli, row.supplierContactId], [newest, 'CHF', 10_000, s.vendor]);
  assert.equal(typeof row.number, 'string');
  assert.notEqual(r.elsewhere[0].supplierName, row.supplierName);
  assert.equal(s.last({ supplierContactId: undefined }).elsewhere.length, 3);
});

test('off by default: nothing is listed until the setting says how many; limit asks once', () => {
  const s = shop('lp-off', {});
  s.sent('2026-05-04', 110);
  s.sent('2026-05-05', 111);
  assert.deepEqual([s.last().here, s.last().elsewhere], [[], []]);
  assert.equal(s.last({ limit: 1 }).here.length, 1);
  s.set('purchasing.last_prices_shown', 2);
  assert.equal(s.last().here.length, 2);
});

test('only what happened: no draft, no cancelled order, no agreement, no line without a price', () => {
  const s = shop('lp-real');
  s.draft({ qty: 1, unitPriceRappen: 90 });
  const gone = s.sent('2026-05-04', 91);
  s.must('po_cancel', { poId: gone });
  s.agreement({ qty: 10, unitPriceRappen: 92 });
  assert.deepEqual(s.last().here, []);
});

test('a supplier bill says no price here, linked to an order line or not: it names no unit', () => {
  const s = shop('lp-bill');
  // 24 pieces ordered at 1.05; the bill counts two cartons at 12.60 and does not say so.
  const poId = s.sent('2026-05-04', 105, { qty: 24 });
  s.bill('2026-05-30', 2_520, { quantity: 2, unitPriceMinor: 1_260 });
  assert.deepEqual(s.brief(s.last().here), [['2026-05-04', 1_050_000]]);
  s.link(poId);
  assert.deepEqual(s.brief(s.last().here), [['2026-05-04', 1_050_000]]);
});

test('the price is per the unit being typed, exact from the unit of each order', () => {
  const s = shop('lp-unit', { 'purchasing.last_prices_shown': 5, 'purchasing.purchase_units': true });
  s.sent('2026-05-04', 1_200, { purchaseUnit: 'Karton', purchaseFactor: 12, qty: 2 });
  s.sent('2026-05-05', 105, { qty: 24 });
  const r = s.last();
  assert.deepEqual(s.brief(r.here), [['2026-05-05', 1_050_000], ['2026-05-04', 1_000_000]]);
  assert.deepEqual(r.here.map((x) => x.mainQtyMilli), [24_000, 24_000]);
  assert.deepEqual(s.last({ purchaseFactor: 12 }).here.map((x) => x.unitPriceMicro), [12_600_000, 12_000_000]);
});

test('each price keeps its own currency', () => {
  const s = shop('lp-fx');
  s.must('record_exchange_rate', { baseCurrency: 'EUR', asOf: String(s.deps.clock.now()).slice(0, 10), rate: '0.95', source: 'manual' });
  s.sent('2026-05-04', 110, {}, { currency: 'EUR' });
  assert.deepEqual(s.last().here.map((r) => [r.currency, r.unitPriceMicro]), [['EUR', 1_100_000]]);
});

test('merged suppliers are one supplier, under the name that remains', () => {
  const s = shop('lp-merge');
  s.sent('2026-05-04', 110);
  s.sent('2026-05-05', 111, {}, { supplierContactId: s.vendor2 });
  s.must('contacts_merge', { sourceId: s.vendor2, targetId: s.vendor, confirm: true });
  for (const supplierContactId of [s.vendor, s.vendor2]) {
    const r = s.last({ supplierContactId });
    assert.equal(r.here.length, 2);
    assert.deepEqual(r.elsewhere, []);
    assert.deepEqual([...new Set(r.here.map((x) => x.supplierContactId))], [s.vendor]);
  }
});

test('who reads orders reads them; who may not gets nothing', () => {
  const s = shop('lp-who');
  s.sent('2026-05-04', 110);
  const run = (who, verb, input = {}) => getAction(verb).run(who, { workspaceId: s.workspaceId, ...input });
  const as = (email) => {
    const id = resolveServedActor(s.deps.store, email);
    return { ...s.deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  const seat = (email, role) => {
    const { token } = s.must('invite_member', { email, role });
    assert.equal(run(as(email), 'accept_invite', { token, idempotencyKey: email }).ok, true);
    return as(email);
  };
  seat('chef@muster.example', 'owner');
  const holds = (key, capabilities) => seat(`${key}@muster.example`, s.must('define_role', { name: `Rolle ${key}`, capabilities }).roleId);
  const read = (who) => run(who, 'po_last_prices', { itemId: s.item, supplierContactId: s.vendor });
  assert.equal(read(holds('kauf', ['read_master_data'])).here.length, 1);
  assert.equal(read(holds('spesen', ['spesen.submit'])).ok, false);
});

test('refused by name, nothing of another company is read, and nothing is written', () => {
  const s = shop('lp-no');
  s.sent('2026-05-04', 110);
  const other = mintWorkspace(s.deps, 'Andere Muster AG', 'lp-other').workspaceId;
  const foreign = getAction('po_last_prices').run(s.deps, { workspaceId: other, itemId: s.item });
  assert.equal(foreign.error, 'invalid_reference');
  const audits = s.count('audit_log');
  assert.equal(s.run('po_last_prices', { itemId: 'nope' }).error, 'invalid_reference');
  assert.equal(s.run('po_last_prices', { itemId: s.item, supplierContactId: 'nope' }).error, 'invalid_reference');
  for (const bad of [{ limit: 21 }, { limit: -1 }, { purchaseFactor: 0 }]) assert.equal(s.run('po_last_prices', { itemId: s.item, ...bad }).error, 'invalid_input');
  s.last();
  assert.equal(s.count('audit_log'), audits);
});
