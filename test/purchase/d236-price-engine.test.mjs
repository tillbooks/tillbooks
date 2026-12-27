// D236 Einkauf, supplier slice: the supplier price engine.
//
//   ek-price-form / ek-price-shown: SKU and currency are stored and returned; `supplier_price_list.current`
//     carries the price valid today per supplier and item.
//   ek-price-preferred: a ranking orders the suppliers of an item; rank 1 is the reorder supplier.
//   ek-price-breaks (off by default): a minimum quantity is refused while off and applies from that quantity on.
//   ek-price-valid-to (off by default): an end date is refused while off; on, an ended price no longer applies.
//   ek-use-price-learn (off by default): a sent order writes its differing line prices, once.
//   ek-use-item-cost (off by default): the named trigger writes the line's CHF price into the item cost.
//   Invariants: the price history is APPEND-ONLY (no row ever changes), every read is tenant-fenced, and a
//   refusal writes zero rows.
//
// SYNTHETIC BY CONSTRUCTION: every supplier, item and amount is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { supplierPriceUpsert } from '../../dist/core/purchase/supplierPriceIo.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem, createContact } from '../../dist/core/sales/index.js';
import { poUpsert, poSend } from '../../dist/core/purchase/purchaseOrders.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import {
  resolveSupplierPrice,
  supplierPriceList,
  supplierPriceRankSet,
  preferredSupplierFor,
  learnSupplierPricesFromPo,
} from '../../dist/core/purchase/supplierPrices.js';
import { followItemCost } from '../../dist/core/purchase/itemCostFollow.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { mergeContacts } from '../../dist/core/sales/contactMerge.js';

const AT = '2026-06-15T08:00:00.000Z';

function must(result, label) {
  assert.equal(result.ok, true, `${label} should succeed: ${JSON.stringify(result)}`);
  return result;
}

function world() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const mk = (name) => {
    const workspaceId = createWorkspace(deps, { name }).workspaceId;
    return makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId }) });
  };
  const ctx = mk('Muster Handel AG');
  const other = mk('Andere GmbH');
  const v1 = must(createContact(ctx, { partyRole: 'vendor', name: 'Alpha Werkzeug AG', idempotencyKey: 'v1' }), 'v1').contact.id;
  const v2 = must(createContact(ctx, { partyRole: 'vendor', name: 'Beta Teile GmbH', idempotencyKey: 'v2' }), 'v2').contact.id;
  const item = must(createItem(ctx, { name: 'Schraube M6', defaultUnitPriceMinor: 90, idempotencyKey: 'i1' }), 'item').item.id;
  return { ctx, other, store, v1, v2, item };
}

let k = 0;
const key = () => `k-${(k += 1)}`;
const set = (ctx, name, value) => must(settingsSet(ctx, { key: name, value, idempotencyKey: key() }), `set ${name}`);
const rowCount = (w) => w.store.db.prepare('SELECT COUNT(*) AS n FROM supplier_item_price').get().n;
const snapshot = (w) => JSON.stringify(w.store.db.prepare('SELECT * FROM supplier_item_price ORDER BY id').all());

test('ek-price-form / ek-price-shown: SKU and EUR are kept, and the price valid today is answered beside the history', () => {
  const w = world();
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 1250, currency: 'EUR', supplierSku: 'AL-6', validFrom: '2026-01-01', idempotencyKey: key() }), 'old');
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 1300, currency: 'EUR', supplierSku: 'AL-6', validFrom: '2026-06-01', idempotencyKey: key() }), 'today');
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 1400, currency: 'EUR', validFrom: '2026-09-01', idempotencyKey: key() }), 'future');
  const list = must(supplierPriceList(w.ctx, { itemId: w.item }), 'list');
  assert.equal(list.prices.length, 3, 'the whole history');
  assert.equal(list.current.length, 1);
  assert.equal(list.current[0].priceRappen, 1300, 'today: the June row, not the future one');
  assert.equal(list.current[0].currency, 'EUR');
  assert.equal(list.current[0].supplierSku, 'AL-6');
  const r = resolveSupplierPrice(w.ctx, { supplierContactId: w.v1, itemId: w.item });
  assert.equal(r.priceRappen, 1300);
  assert.equal(r.currency, 'EUR', 'the existing field keeps its meaning');
  assert.equal(r.source, 'supplier');
  assert.equal(r.supplierSku, 'AL-6', 'an added field');
});

test('ek-price-preferred: the ranking orders today\'s prices and names the reorder supplier', () => {
  const w = world();
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 100, validFrom: '2026-01-01', idempotencyKey: key() }), 'v1');
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v2, itemId: w.item, priceRappen: 120, validFrom: '2026-01-01', idempotencyKey: key() }), 'v2');
  assert.deepEqual(must(supplierPriceList(w.ctx, { itemId: w.item }), 'l').current.map((c) => c.supplierContactId), [w.v1, w.v2], 'unranked: cheapest first');
  must(supplierPriceRankSet(w.ctx, { itemId: w.item, supplierContactIds: [w.v2, w.v1], idempotencyKey: key() }), 'rank');
  const list = must(supplierPriceList(w.ctx, { itemId: w.item }), 'l2');
  assert.deepEqual(list.current.map((c) => [c.supplierContactId, c.rank]), [[w.v2, 1], [w.v1, 2]]);
  assert.equal(preferredSupplierFor(w.ctx, w.item), w.v2);
  // A repeated id and a foreign contact are refused and change nothing.
  assert.equal(supplierPriceRankSet(w.ctx, { itemId: w.item, supplierContactIds: [w.v1, w.v1] }).error, 'invalid_input');
  const foreign = must(createContact(w.other, { partyRole: 'vendor', name: 'Fremd AG', idempotencyKey: 'fv' }), 'fv').contact.id;
  assert.equal(supplierPriceRankSet(w.ctx, { itemId: w.item, supplierContactIds: [foreign] }).error, 'invalid_reference');
  assert.equal(preferredSupplierFor(w.ctx, w.item), w.v2, 'the refusals left the ranking as it was');
});

test('ek-price-breaks: refused while off (zero rows), and from the minimum quantity on once switched on', () => {
  const w = world();
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 100, validFrom: '2026-01-01', idempotencyKey: key() }), 'base');
  const before = rowCount(w);
  const off = supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 80, minQty: 100, validFrom: '2026-01-01', idempotencyKey: key() });
  assert.equal(off.error, 'price_breaks_off');
  assert.equal(rowCount(w), before, 'the refusal wrote nothing');
  set(w.ctx, 'purchasing.price_breaks', 'on');
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 80, minQty: 100, validFrom: '2026-01-01', idempotencyKey: key() }), 'break');
  assert.equal(resolveSupplierPrice(w.ctx, { supplierContactId: w.v1, itemId: w.item, qty: 99 }).priceRappen, 100);
  const at100 = resolveSupplierPrice(w.ctx, { supplierContactId: w.v1, itemId: w.item, qty: 100 });
  assert.equal(at100.priceRappen, 80);
  assert.equal(at100.minQty, 100);
  assert.equal(resolveSupplierPrice(w.ctx, { supplierContactId: w.v1, itemId: w.item }).priceRappen, 100, 'no quantity: the base price');
  // Switched off again, the break row is ignored (today's behaviour).
  set(w.ctx, 'purchasing.price_breaks', 'off');
  assert.equal(resolveSupplierPrice(w.ctx, { supplierContactId: w.v1, itemId: w.item, qty: 500 }).priceRappen, 100);
});

test('supplier_price_list names the prices that start at a quantity beside the price of one unit, as the resolver orders at them', () => {
  const w = world();
  set(w.ctx, 'purchasing.price_breaks', 'on');
  set(w.ctx, 'purchasing.price_valid_to', 'on');
  set(w.ctx, 'purchasing.purchase_units', true);
  const price = (supplierContactId, priceRappen, more = {}) => must(supplierPriceUpsert(w.ctx, { supplierContactId, itemId: w.item, priceRappen, validFrom: '2026-01-01', idempotencyKey: key(), ...more }), 'price');
  price(w.v1, 100);
  price(w.v1, 90, { minQty: 10 });
  price(w.v1, 85, { minQty: 10, validFrom: '2026-02-01' });
  price(w.v1, 60, { minQty: 50, validTo: '2026-02-28' });
  price(w.v1, 40, { minQty: 100, validFrom: '2030-01-01' });
  price(w.v2, 900, { minQty: 2, purchaseUnit: 'Karton', purchaseFactor: 12 });
  const list = (at) => supplierPriceList(w.ctx, { itemId: w.item, at });
  const from = (at) => list(at).fromQuantity.map((p) => [p.supplierContactId, p.fromQty, p.priceRappen]).sort((a, b) => a[1] - b[1]);
  assert.deepEqual(from('2026-02-10'), [[w.v1, 10, 85], [w.v2, 24, 900], [w.v1, 50, 60]]);
  assert.deepEqual(from('2026-07-01'), [[w.v1, 10, 85], [w.v2, 24, 900]], 'an ended price and one to come are left out');
  for (const p of list('2026-07-01').fromQuantity) assert.equal(resolveSupplierPrice(w.ctx, { supplierContactId: p.supplierContactId, itemId: w.item, at: '2026-07-01', qty: p.fromQty }).priceId, p.id);
  assert.deepEqual(list('2026-07-01').current.map((p) => [p.supplierContactId, p.priceRappen]), [[w.v1, 100]]);
  set(w.ctx, 'purchasing.price_breaks', 'off');
  assert.deepEqual(from('2026-02-10'), []);
});

test('ek-price-valid-to: refused while off, and an ended price no longer applies once on', () => {
  const w = world();
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 100, validFrom: '2026-01-01', idempotencyKey: key() }), 'open');
  assert.equal(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 70, validFrom: '2026-03-01', validTo: '2026-05-31' }).error, 'price_valid_to_off');
  set(w.ctx, 'purchasing.price_valid_to', 'on');
  assert.equal(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 70, validFrom: '2026-03-01', validTo: '2026-02-01' }).error, 'invalid_input');
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 70, validFrom: '2026-03-01', validTo: '2026-05-31', idempotencyKey: key() }), 'promo');
  assert.equal(resolveSupplierPrice(w.ctx, { supplierContactId: w.v1, itemId: w.item, at: '2026-04-10' }).priceRappen, 70, 'inside the promotion');
  assert.equal(resolveSupplierPrice(w.ctx, { supplierContactId: w.v1, itemId: w.item, at: '2026-06-15' }).priceRappen, 100, 'after its end the open price is back');
});

test('the price history is append-only: nothing in this slice updates or deletes a price row', () => {
  const w = world();
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 100, validFrom: '2026-01-01', idempotencyKey: key() }), 'a');
  const before = snapshot(w);
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 110, validFrom: '2026-01-01', idempotencyKey: key() }), 'b');
  must(supplierPriceRankSet(w.ctx, { itemId: w.item, supplierContactIds: [w.v1], idempotencyKey: key() }), 'rank');
  const after = JSON.parse(snapshot(w));
  for (const old of JSON.parse(before)) assert.deepEqual(after.find((r) => r.id === old.id), old, 'an earlier row is unchanged');
  assert.equal(after.length, 2);
  // An idempotent retry writes nothing new.
  const kk = key();
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 120, validFrom: '2026-02-01', idempotencyKey: kk }), 'c');
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 120, validFrom: '2026-02-01', idempotencyKey: kk }), 'c again');
  assert.equal(rowCount(w), 3);
});

test('§H-TENANT: another workspace never sees these prices or rankings', () => {
  const w = world();
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 100, validFrom: '2026-01-01', idempotencyKey: key() }), 'a');
  must(supplierPriceRankSet(w.ctx, { itemId: w.item, supplierContactIds: [w.v1], idempotencyKey: key() }), 'rank');
  const theirs = must(supplierPriceList(w.other, {}), 'other list');
  assert.equal(theirs.prices.length, 0);
  assert.equal(theirs.current.length, 0);
  assert.equal(preferredSupplierFor(w.other, w.item), null);
  assert.equal(resolveSupplierPrice(w.other, { supplierContactId: w.v1, itemId: w.item }), null, 'a foreign item is unknown');
});

test('ek-use-price-learn: off writes nothing; on_send learns a differing price somebody stated once', () => {
  const w = world();
  must(supplierPriceUpsert(w.ctx, { supplierContactId: w.v1, itemId: w.item, priceRappen: 100, validFrom: '2026-01-01', idempotencyKey: key() }), 'base');
  const po = must(poUpsert(w.ctx, { supplierContactId: w.v1, lines: [{ itemId: w.item, qty: 5, unitPriceRappen: 95, priceStatement: { by: 'person' }, taxCode: null }], idempotencyKey: key() }), 'po');
  must(poSend(w.ctx, { poId: po.poId, idempotencyKey: key() }), 'send');
  assert.deepEqual(learnSupplierPricesFromPo(w.ctx, po.poId).learned, [], 'off: nothing');
  assert.equal(rowCount(w), 1);
  set(w.ctx, 'purchasing.learn_supplier_price', 'on_send');
  const first = learnSupplierPricesFromPo(w.ctx, po.poId).learned;
  assert.equal(first.length, 1);
  assert.equal(first[0].priceRappen, 95);
  assert.equal(first[0].source, 'learned');
  assert.equal(learnSupplierPricesFromPo(w.ctx, po.poId).learned.length, 0, 'a second call learns nothing twice');
  assert.equal(resolveSupplierPrice(w.ctx, { supplierContactId: w.v1, itemId: w.item }).priceRappen, 95, 'the next order starts from it');
});

test('ek-use-item-cost: off and other triggers change nothing; the named trigger writes the CHF line price once', () => {
  const w = world();
  const po = must(poUpsert(w.ctx, { supplierContactId: w.v1, lines: [{ itemId: w.item, qty: 5, unitPriceRappen: 77, taxCode: null }], idempotencyKey: key() }), 'po');
  const cost = () => w.store.db.prepare('SELECT cost_price_minor AS c FROM item WHERE id = ?').get(w.item).c;
  const was = cost();
  assert.deepEqual(followItemCost(w.ctx, 'receipt', { poId: po.poId }).changed, [], 'off');
  set(w.ctx, 'purchasing.update_item_cost', 'on_bill');
  assert.deepEqual(followItemCost(w.ctx, 'receipt', { poId: po.poId }).changed, [], 'another trigger');
  assert.equal(cost(), was);
  const changed = followItemCost(w.ctx, 'bill', { poId: po.poId }).changed;
  assert.equal(changed.length, 1);
  assert.equal(cost(), 77);
  assert.deepEqual(followItemCost(w.ctx, 'bill', { poId: po.poId }).changed, [], 'already equal: nothing again');
  const audit = w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'item' AND entity_id = ?").all(w.ctx.workspaceId, w.item);
  assert.equal(audit.length, 1, 'one audited item edit');
  // §H-TENANT: the other workspace calling with this PO id finds no lines and changes nothing.
  set(w.other, 'purchasing.update_item_cost', 'on_bill');
  assert.deepEqual(followItemCost(w.other, 'bill', { poId: po.poId }).changed, []);
});

test('ek-price-preferred and a contact merge: a merged-away supplier in a ranking reads as its survivor', () => {
  const w = world();
  must(supplierPriceRankSet(w.ctx, { itemId: w.item, supplierContactIds: [w.v2, w.v1], idempotencyKey: key() }), 'rank');
  must(mergeContacts(w.ctx, { sourceId: w.v2, targetId: w.v1, idempotencyKey: key() }), 'merge');
  assert.equal(preferredSupplierFor(w.ctx, w.item), w.v1, 'rank 1 was the duplicate: it reads as the survivor');
});
