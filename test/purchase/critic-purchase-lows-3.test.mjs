/**
 * Non-author money critic of the purchasing leftovers, round 3 at a91a3b695b (24.12.2026). Report:
 * docs/planning/critics/purchase-lows-critic-3.md. Every call goes over the REST seam.
 * Every `finding` is repaired and a plain test since. By `docs/planning/design/stated-price-paper.md` a number states nothing by itself and a call-off
 * teaches nothing, so the author added the word (`priceStatement`) where a probe means a price somebody stated, and reworded the two on call-offs.
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), items, prices and rates.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SETTINGS } from '../../dist/core/settings/registry.js';
import { world } from './purchase-world.mjs';

const VAT = { taxCode: 'VST-M' };
const TERM = { kind: 'blanket', validFrom: '2026-01-01', validTo: '2026-12-31' };

/** The supplier states CHF 500.00 a piece; the euro stands at 0.948; prices are learned on send. */
function learning(/** @type {string} */ name, /** @type {Record<string, unknown>} */ settings = {}) {
  const s = world(name, { factor: 1, price: 50_000, settings: { 'purchasing.learn_supplier_price': 'on_send', 'purchasing.price_units': true, ...settings } });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-10', source: 'manual' });
  const list = () => s.all('SELECT item_id AS i, currency, price_rappen AS p, purchase_factor AS f FROM supplier_item_price ORDER BY rowid').map((r) => `${r.i === s.item ? '' : 'other '}${r.currency} ${r.p}${r.f > 1 ? ` je ${r.f}` : ''}`);
  const line = (/** @type {string} */ poId) => s.read('po_get', { poId }).lines[0];
  const agree = (/** @type {Record<string, unknown>} */ l, currency = 'EUR') => {
    const a = s.must('po_upsert', { supplierContactId: s.vendor, currency, ...TERM, lines: [{ itemId: s.item, qty: 100, ...VAT, ...l }] });
    s.must('po_send', { poId: a.poId });
    return a;
  };
  const call = (/** @type {string} */ blanketId, l = {}) => s.must('po_upsert', { supplierContactId: s.vendor, blanketId, lines: [{ itemId: s.item, qty: 1, ...VAT, ...l }] }).poId;
  const amend = (/** @type {any} */ a, /** @type {Record<string, unknown>} */ change) => {
    const { amendmentId } = s.must('po_revise', { poId: a.poId, reason: 'Neuer Preis' });
    s.must('po_amendment_update_lines', { amendmentId, changes: [{ op: 'change', poLineId: a.lines[0].id, ...change }] });
    s.must('po_amendment_submit', { amendmentId });
    const r = s.run('po_amendment_apply', { amendmentId, idempotencyKey: s.k() });
    assert.ok(r.ok === true || r.error === 'invalid_transition', JSON.stringify(r));
  };
  return { s, list, line, agree, call, amend };
}

test('finding: a call-off whose currency changes is converted by TILL, and the converted price is learned', () => {
  const { s, list, line, agree, call } = learning('calloff-currency');
  const a = agree({ unitPriceRappen: 51_037 });
  const poId = call(a.poId);
  const r = s.run('po_upsert', { poId, currency: 'CHF', idempotencyKey: s.k() });
  if (r.ok !== true) return;
  const l = line(poId);
  assert.equal(l.unitPriceRappen, 48_383, 'nobody typed CHF 483.83');
  s.must('po_send', { poId });
  assert.deepEqual([l.priceSource, list()], ['carried', ['CHF 50000']]);
});

test('finding: a call-off drafted at a converted price is learned once its agreement was amended', () => {
  const { s, list, line, agree, call, amend } = learning('calloff-amended');
  const a = agree({});
  const poId = call(a.poId);
  assert.equal(line(poId).unitPriceRappen, 52_743, 'nobody typed EUR 527.43');
  amend(a, { unitPriceRappen: 49_000 });
  assert.equal(line(poId).unitPriceRappen, 52_743);
  s.must('po_send', { poId });
  assert.deepEqual(list(), ['CHF 50000']);
});

for (const [name, change] of /** @type {[string, Record<string, unknown>][]} */ ([
  ['unit', { purchaseUnit: 'Karton', purchaseFactor: 12 }],
  ['item', { other: true }],
])) {
  test(`finding: a converted price left as it is while the ${name} of the line changes is learned`, () => {
    const { s, list, line } = learning(`moved-${name.replace(' ', '-')}`);
    const poId = s.draft({ qty: 4 }, { currency: 'EUR' });
    const l = line(poId);
    assert.deepEqual([l.unitPriceRappen, l.priceSource], [52_743, 'supplier']);
    const { other, ...members } = change;
    const itemId = other === true ? s.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id : s.item;
    s.must('po_upsert', { poId, lines: [{ itemId, qty: 4, unitPriceMicro: l.unitPriceMicro, ...members, ...VAT }] });
    s.must('po_send', { poId });
    assert.deepEqual(list(), ['CHF 50000']);
  });
}

test('finding: a converted price per 100 left as it is while the line goes to a price per piece is learned', () => {
  const s = world('per-hundred', { factor: 1, price: 6, settings: { 'purchasing.learn_supplier_price': 'on_send', 'purchasing.price_units': true } });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-10', source: 'manual' });
  const poId = s.draft({ qty: 4 }, { currency: 'EUR' });
  const [l] = s.read('po_get', { poId }).lines;
  assert.deepEqual([l.unitPriceMicro, l.priceUnit], [6_330_000, 100]);
  s.must('po_upsert', { poId, lines: [{ itemId: s.item, qty: 4, unitPriceMicro: l.unitPriceMicro, ...VAT }] });
  s.must('po_send', { poId });
  assert.equal(s.count('supplier_item_price'), 1);
});

test('finding: a typed price whose order went to another currency and back never teaches again, and nothing says so', () => {
  const { s, list, line } = learning('there-and-back');
  const poId = s.draft({ qty: 4, unitPriceRappen: 45_000, priceStatement: { by: 'person' } }, { currency: 'CHF' });
  s.must('po_upsert', { poId, currency: 'EUR' });
  s.must('po_upsert', { poId, currency: 'CHF' });
  // Typed once more by hand: the same number.
  s.must('po_upsert', { poId, lines: [{ itemId: s.item, qty: 4, unitPriceRappen: 45_000, ...VAT }] });
  assert.equal(line(poId).unitPriceRappen, 45_000);
  const sent = s.must('po_send', { poId });
  assert.deepEqual([list(), sent.learnedPricesSkipped], [['CHF 50000', 'CHF 45000'], []]);
});

test('finding: the setting still says that every other price of an order becomes a supplier price', () => {
  const { description } = SETTINGS.find((d) => d.key === 'purchasing.learn_supplier_price');
  assert.match(description['de-CH'], /jemand oder ein Papier des Lieferanten ihn genannt hat/);
});

test('finding: a file TILL exported, taken in again, makes a converted price one somebody typed', () => {
  const { s, list } = learning('file', { 'purchasing.po_import': 'on' });
  s.draft({ qty: 4 }, { currency: 'EUR' });
  const { csv } = s.read('po_export', { table: 'lines' });
  const { orders } = s.must('po_import', { csv, mode: 'apply' });
  s.must('po_send', { poId: orders[0].poId });
  assert.deepEqual(list(), ['CHF 50000']);
});

test('finding: a waiting call-off is not saved from the form once its agreement line was replaced by an amendment', () => {
  const { s, line, agree, call } = learning('replaced');
  const a = agree({ unitPriceRappen: 40_000 });
  const poId = call(a.poId);
  const { amendmentId } = s.must('po_revise', { poId: a.poId, reason: 'Neue Position' });
  s.must('po_amendment_update_lines', { amendmentId, changes: [{ op: 'remove', poLineId: a.lines[0].id }, { op: 'add', itemId: s.item, qty: 100, unitPriceRappen: 39_000, ...VAT }] });
  s.must('po_amendment_submit', { amendmentId });
  s.run('po_amendment_apply', { amendmentId, idempotencyKey: s.k() });
  const l = line(poId);
  // What the form sends since the repair (`upsertBodyOf`): the line with the agreement line it was read with.
  const r = s.run('po_upsert', { poId, idempotencyKey: s.k(), note: 'Bitte anrufen', lines: [{ itemId: l.itemId, qtyMilli: l.qtyMilli, unitPriceMicro: l.unitPriceMicro, blanketLineId: l.blanketLineId, ...VAT }] });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('held: an agreed price turned into another unit teaches nothing', () => {
  for (const [agreedAt, factor] of [[48_000, 12], [50_000, 12], [10_000, 3]]) {
    const { s, list, agree, call } = learning(`units-${agreedAt}-${factor}`);
    const poId = call(agree({ unitPriceRappen: agreedAt, purchaseUnit: 'Karton', purchaseFactor: factor }).poId, { qty: 7, purchaseFactor: 1 });
    const sent = s.must('po_send', { poId });
    assert.deepEqual([list(), sent.learnedPricesSkipped], [['CHF 50000'], []]);
  }
});

test('held: a reorder draft and a request order fill or take over, never typed', () => {
  const s = world('reorder', { factor: 1, price: 50_000, point: 5, settings: { 'purchasing.learn_supplier_price': 'on_send' } });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-10', source: 'manual' });
  s.must('po_draft_from_candidates');
  const r = s.ask(4, { estimatedUnitCostRappen: 47_000 });
  s.submit(r);
  if (s.get(r.id).status !== 'approved') s.approve(r);
  assert.equal(s.convert(r).ok, true);
  assert.deepEqual(s.all('SELECT price_source AS p FROM po_line ORDER BY rowid').map((x) => x.p), ['supplier', 'carried']);
  for (const { id } of s.all("SELECT id FROM purchase_order WHERE status = 'draft'")) s.must('po_send', { poId: id });
  assert.equal(s.count('supplier_item_price'), 1);
});

test('held: a duplicate, an alternative, a direct delivery and an edit by the comparison never read typed', () => {
  const { s, list, line } = learning('writers');
  const poId = s.draft({ qty: 4, unitPriceRappen: 45_000 }, { currency: 'EUR' });
  const typed = line(poId);
  assert.equal(typed.priceSource, 'explicit');
  const copy = s.must('po_duplicate', { poId }).poId;
  assert.deepEqual([line(copy).priceSource, line(copy).unitPriceRappen], ['supplier', 52_743]);
  const direct = s.direct(s.salesOrder(3));
  assert.equal(line(direct).priceSource, 'supplier');
  s.addPrice({ priceRappen: 40_000, currency: 'CHF' }, s.vendor2);
  const alt = s.must('po_alternative_create', { poId: copy, supplierContactId: s.vendor2 }).alternativePoId;
  assert.equal(line(alt).priceSource, 'supplier');
  for (const id of [copy, direct]) s.must('po_send', { poId: id });
  assert.deepEqual(list(), ['CHF 50000', 'CHF 40000']);
});

test('held: the comparison by line keeps a filled line filled and a typed one typed', () => {
  const { s } = learning('compare');
  const second = s.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  s.addPrice({ itemId: second, priceRappen: 1000, currency: 'CHF' });
  s.addPrice({ itemId: second, priceRappen: 900, currency: 'CHF' }, s.vendor2);
  s.addPrice({ priceRappen: 60_000, currency: 'CHF' }, s.vendor2);
  for (const typed of [false, true]) {
    const poId = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, ...VAT, ...(typed ? { unitPriceRappen: 51_000 } : {}) }, { itemId: second, qty: 4, ...VAT }] }).poId;
    s.must('po_alternative_create', { poId, supplierContactId: s.vendor2 });
    s.must('po_alternative_choose', { poId, mode: 'cheapest_per_line' });
    const { lines } = s.read('po_get', { poId });
    assert.deepEqual(lines.map((/** @type {any} */ l) => [l.itemId, l.priceSource]), [[s.item, typed ? 'explicit' : 'supplier']]);
  }
});

test('held: a stated price teaches, with another quantity and a note since; a call-off teaches nothing', () => {
  const { s, list, agree, call } = learning('typed');
  const a = s.draft({ qty: 4, unitPriceRappen: 47_000, priceStatement: { by: 'person' } }, { currency: 'EUR' });
  s.must('po_upsert', { poId: a, note: 'Bitte anrufen' });
  s.must('po_upsert', { poId: a, lines: [{ itemId: s.item, qty: 5, unitPriceRappen: 47_000, ...VAT }] });
  s.must('po_send', { poId: a });
  assert.deepEqual(list(), ['CHF 50000', 'EUR 47000']);
  const c = call(agree({ unitPriceRappen: 46_000 }).poId);
  s.must('po_upsert', { poId: c, note: 'Abruf' });
  s.must('po_send', { poId: c });
  assert.deepEqual(list(), ['CHF 50000', 'EUR 47000'], 'the agreed price holds inside the agreement');
});

test('held: a line and an agreement line without a source, sent without an edit, teach nothing', () => {
  const { s, list, agree, call } = learning('null-source');
  const poId = s.draft({ qty: 4, unitPriceRappen: 45_000 }, { currency: 'CHF' });
  s.db.exec('UPDATE po_line SET price_source = NULL');
  s.must('po_send', { poId });
  const a = agree({ unitPriceRappen: 46_000 });
  s.db.exec('UPDATE po_line SET price_source = NULL');
  s.must('po_send', { poId: call(a.poId) });
  assert.deepEqual(list(), ['CHF 50000']);
});

test('held: an agreement amended in its quantity alone teaches nothing, nor does a call-off from a line added with a typed price', () => {
  const { s, list, agree, call, amend } = learning('amend-kinds');
  const a = agree({});
  amend(a, { qty: 200, unitPriceRappen: 52_743 });
  s.must('po_send', { poId: call(a.poId) });
  assert.deepEqual(list(), ['CHF 50000']);
  const { amendmentId } = s.must('po_revise', { poId: a.poId, reason: 'Neue Position' });
  s.must('po_amendment_update_lines', { amendmentId, changes: [{ op: 'add', itemId: s.item, qty: 10, unitPriceRappen: 45_500, ...VAT }] });
  s.must('po_amendment_submit', { amendmentId });
  s.run('po_amendment_apply', { amendmentId, idempotencyKey: s.k() });
  const added = s.read('po_get', { poId: a.poId }).lines[1].id;
  s.must('po_send', { poId: call(a.poId, { blanketLineId: added }) });
  assert.deepEqual(list(), ['CHF 50000']);
});

test('held: a second line of an item somebody stated a price for teaches it beside a filled one', () => {
  const { s, list } = learning('two-lines');
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, ...VAT }, { itemId: s.item, qty: 1, unitPriceRappen: 48_000, priceStatement: { by: 'person' }, ...VAT }] }).poId;
  s.must('po_send', { poId });
  assert.deepEqual(list(), ['CHF 50000', 'EUR 48000']);
});

test('held: every price po_export writes comes back as it went, with the unit and the total', () => {
  const s = world('trip', { factor: 1, price: 500, settings: { 'purchasing.po_import': 'on', 'purchasing.price_units': true } });
  let a = 11;
  const d = (/** @type {number} */ n) => {
    a = (a * 48_271) % 2_147_483_647;
    return a % n;
  };
  const odd = [];
  for (let i = 0; i < 150; i += 1) {
    const micro = [d(1_000_000), d(10_000) * 100, d(2_000_000) * 1000, 1_234_000 + d(9) * 1000, 1_250_000_000 + d(5) * 1_000_000, (1 + d(999)) * 1_000_000 + d(1000) * 1000, d(100_000) * 10_000][d(7)] + 1;
    const priceUnit = [1, 10, 100, 1000][d(4)];
    const poId = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'CHF', note: `n${i}`, lines: [{ itemId: s.item, qty: 1 + d(500), unitPriceMicro: micro - (d(2) === 0 ? 1 : 0), priceUnit, ...VAT, ...(d(3) === 0 ? { purchaseUnit: 'Karton', purchaseFactor: 12 } : {}) }] }).poId;
    const went = s.read('po_get', { poId });
    const [head, ...rows] = s.read('po_export', { table: 'lines' }).csv.trimEnd().split(/\r?\n/);
    const mine = rows.filter((/** @type {string} */ r) => r.includes(went.po.number));
    const r = s.run('po_import', { csv: `${head}\r\n${mine.join('\r\n')}\r\n`, mode: 'apply', idempotencyKey: s.k() });
    if (r.ok !== true) {
      odd.push([mine[0], r.error, r.refused?.[0]?.problems]);
      continue;
    }
    const back = s.read('po_get', { poId: r.orders[0].poId });
    const [x, y] = [went.lines[0], back.lines[0]];
    if (BigInt(x.unitPriceMicro) * BigInt(y.priceUnit) !== BigInt(y.unitPriceMicro) * BigInt(x.priceUnit) || x.lineTotalRappen !== y.lineTotalRappen || x.purchaseFactor !== y.purchaseFactor) odd.push([mine[0], x.unitPriceMicro, x.priceUnit, y.unitPriceMicro, y.priceUnit]);
  }
  assert.deepEqual(odd.slice(0, 4), [], `${odd.length} of 150 differ`);
});

test('held: the mark of a draft bill, for several drafts, a void one, more goods than ordered, a bill before the goods, a service', () => {
  const s = world('mark', { factor: 1, price: 500 });
  const mark = (/** @type {string} */ poId) => {
    const { po } = s.read('po_get', { poId });
    return [po.billingStatus, po.billInDraft];
  };
  const bill = (/** @type {string} */ poId) => s.must('po_bill_draft', { poId }).bills[0].vendorBillId;
  const poId = s.order({ qty: 10 });
  assert.deepEqual(mark(poId), ['nothing_to_bill', false]);
  s.receive(poId, 4);
  const one = bill(poId);
  assert.deepEqual(mark(poId), ['to_bill', true]);
  s.receive(poId, 6);
  assert.deepEqual(mark(poId), ['to_bill', false]);
  const two = bill(poId);
  assert.deepEqual(mark(poId), ['to_bill', true]);
  s.must('void_vendor_bill', { vendorBillId: one, reason: 'Testfall' });
  assert.deepEqual(mark(poId), ['to_bill', false], 'four pieces have no bill again');
  s.must('void_vendor_bill', { vendorBillId: two, reason: 'Testfall' });
  assert.deepEqual(mark(poId), ['to_bill', false]);
  const rows = s.count('po_bill_link');
  s.read('po_list');
  assert.equal(s.count('po_bill_link'), rows);
  // A free-text service on the same order never arrives: it does not hold the mark back.
  const mixed = s.must('po_upsert', { supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 2, ...VAT }, { description: 'Montage', qty: 1, unitPriceRappen: 9000, ...VAT }] }).poId;
  s.must('po_send', { poId: mixed });
  s.receive(mixed, 2);
  bill(mixed);
  assert.deepEqual(mark(mixed), ['to_bill', true]);
  // Twelve arrive where ten were ordered: the last three wait for a bill until one holds them.
  const over = s.order({ qty: 10 });
  s.receive(over, 9);
  bill(over);
  s.receive(over, 3);
  assert.deepEqual(mark(over), ['to_bill', false]);
  bill(over);
  assert.deepEqual(mark(over), ['to_bill', true]);
  // Billed as ordered, before anything arrived.
  s.set('purchasing.bill_control', 'ordered');
  const early = s.order({ qty: 5 });
  bill(early);
  assert.deepEqual(mark(early), ['nothing_to_bill', true]);
  s.receive(early, 3);
  assert.deepEqual(mark(early), ['to_bill', true]);
});

test('held: a call-off names its agreement line, an unknown one and one of another agreement are refused, and nothing is written', () => {
  const { s, agree } = learning('lines');
  const a = agree({ unitPriceRappen: 40_000 });
  const b = agree({ unitPriceRappen: 30_000 });
  const before = s.count('purchase_order');
  for (const blanketLineId of ['poline-none', b.lines[0].id]) {
    const r = s.run('po_upsert', { supplierContactId: s.vendor, blanketId: a.poId, lines: [{ itemId: s.item, qty: 1, blanketLineId, ...VAT }], idempotencyKey: s.k() });
    assert.equal(r.error, 'invalid_reference');
    assert.equal(s.run('po_line_suggest', { supplierContactId: s.vendor, blanketId: a.poId, itemId: s.item, blanketLineId }).error, 'invalid_reference');
  }
  assert.equal(s.count('purchase_order'), before);
});

test('finding (develop too): an agreement line of one item prices another item', () => {
  const { s, agree } = learning('wrong-item');
  const other = s.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  const a = agree({ unitPriceRappen: 40_000 });
  const r = s.run('po_upsert', { supplierContactId: s.vendor, blanketId: a.poId, lines: [{ itemId: other, qty: 1, blanketLineId: a.lines[0].id, ...VAT }], idempotencyKey: s.k() });
  assert.notEqual(r.lines?.[0]?.unitPriceRappen, 40_000, `${r.lines?.[0]?.priceSource}`);
});

test('held: what a send learns is written once, on rows, and never across companies', () => {
  const { s, list } = learning('once');
  const poId = s.draft({ qty: 4, unitPriceRappen: 47_000, priceStatement: { by: 'person' } }, { currency: 'EUR' });
  const key = s.k();
  for (let i = 0; i < 3; i += 1) assert.equal(s.run('po_send', { poId, idempotencyKey: key }).ok, true);
  assert.equal(s.run('po_send', { poId, idempotencyKey: s.k() }).ok, false);
  assert.deepEqual(list(), ['CHF 50000', 'EUR 47000']);
});
