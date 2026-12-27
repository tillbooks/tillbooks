/**
 * What the money critic of the purchasing leftovers asked for (L-1 to L-4), beyond their own probes: a call-off is proposed at the
 * agreed price, a price nobody typed teaches nothing, an unclear price in a file is refused, a draft bill is told apart.
 * SYNTHETIC BY CONSTRUCTION.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world } from './purchase-world.mjs';

const VAT = { taxCode: 'VST-M' };

/** An agreement over 100 pieces at 4.00; the list says 60.00 per Karton of 12. */
function agreement(name, line) {
  const s = world(name, { factor: 12, price: 6000, settings: { 'purchasing.blankets': true, 'purchasing.purchase_units': true } });
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, kind: 'blanket', currency: 'CHF', validFrom: '2026-01-01', validTo: '2026-12-31', lines: [{ itemId: s.item, ...line, ...VAT }] }).poId;
  s.must('po_send', { poId });
  return { s, blanketId: poId };
}

test('a call-off is proposed and saved at the agreed price and unit, whatever unit it states', () => {
  for (const [name, line] of /** @type {const} */ ([['pieces', { qty: 100, unitPriceRappen: 400, purchaseFactor: 1 }], ['cartons', { qty: 10, unitPriceRappen: 4800, purchaseUnit: 'Karton', purchaseFactor: 12 }]])) {
    for (const stated of [{}, { purchaseFactor: 1 }, { purchaseUnit: 'Karton', purchaseFactor: 12 }]) {
      const { s, blanketId } = agreement(`${name}-${JSON.stringify(stated).length}`, line);
      const h = s.read('po_line_suggest', { supplierContactId: s.vendor, currency: 'CHF', itemId: s.item, qty: 6, blanketId, ...stated });
      const [l] = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'CHF', blanketId, lines: [{ itemId: s.item, qty: 6, ...stated, ...VAT }] }).lines;
      assert.deepEqual([h.unitPriceMicro, h.priceUnit, h.purchaseUnit, h.purchaseFactor, h.priceSource], [l.unitPriceMicro, l.priceUnit, l.purchaseUnit, l.purchaseFactor, l.priceSource], `${name} ${JSON.stringify(stated)}`);
      assert.equal(l.priceSource, 'blanket');
      // The form sends the proposed unit back: nothing changes.
      const again = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'CHF', blanketId, lines: [{ itemId: s.item, qty: 6, ...(h.purchaseFactor === null ? {} : { purchaseUnit: h.purchaseUnit, purchaseFactor: h.purchaseFactor }), ...VAT }] });
      assert.equal(again.lines[0].lineTotalRappen, l.lineTotalRappen);
    }
  }
});

test('a call-off the save refuses is refused before it, for the same reason', () => {
  const { s, blanketId } = agreement('refused', { qty: 100, unitPriceRappen: 400, purchaseFactor: 1 });
  const other = s.must('create_contact', { partyRole: 'vendor', name: 'Muster Zubehör AG' }).contact.id;
  for (const [ask, want] of /** @type {const} */ ([[{ currency: 'EUR' }, 'currency_mismatch'], [{ supplierContactId: other }, 'supplier_mismatch'], [{ orderDate: '2027-02-01' }, 'blanket_out_of_term'], [{ blanketId: 'po_none' }, 'invalid_reference']])) {
    const input = { supplierContactId: s.vendor, currency: 'CHF', blanketId, ...ask };
    assert.equal(s.run('po_line_suggest', { ...input, itemId: s.item, qty: 1 }).error, want);
    assert.equal(s.run('po_upsert', { ...input, lines: [{ itemId: s.item, qty: 1, ...VAT }], idempotencyKey: s.k() }).error, want);
  }
});

test('a price TILL converted teaches nothing after an edit; one a person states does', () => {
  const learn = (/** @type {string} */ name, /** @type {(s: any, poId: string, l: any) => void} */ edit) => {
    const s = world(name, { factor: 1, price: 50_000, settings: { 'purchasing.learn_supplier_price': 'on_send' } });
    s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-10', source: 'manual' });
    const poId = s.draft({ qty: 4 }, { currency: 'EUR' });
    edit(s, poId, s.read('po_get', { poId }).lines[0]);
    s.must('po_send', { poId });
    return s.all('SELECT currency, price_rappen AS p FROM supplier_item_price ORDER BY rowid').length;
  };
  const line = (/** @type {any} */ s, /** @type {any} */ l, /** @type {any} */ over) => ({ lines: [{ itemId: s.item, qtyMilli: l.qtyMilli, unitPriceMicro: l.unitPriceMicro, ...VAT, ...over }] });
  assert.equal(learn('note-after-rate', (s, poId) => {
    s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '1.05', asOf: '2026-07-16', source: 'manual' });
    s.must('po_upsert', { poId, note: 'Bitte anrufen' });
  }), 1, 'the rate moved between the draft and the note');
  assert.equal(learn('more', (s, poId, l) => s.must('po_upsert', { poId, ...line(s, l, { qtyMilli: 9000 }) })), 1, 'another quantity at the same price');
  assert.equal(learn('typed', (s, poId, l) => s.must('po_upsert', { poId, ...line(s, l, { unitPriceMicro: 5_200_000, priceStatement: { by: 'person' } }) })), 2, 'a price somebody stated');
});

test('an order file: a price that may be thousands is refused, a clear one is shown as it was read', () => {
  const s = world('file', { factor: 1, price: 500 });
  const plan = (/** @type {string} */ price) => s.read('po_import', { csv: `Bestellung;Lieferant;Artikel;Menge;Preis;Währung;MWST-Code\r\nA-1;Muster Teile AG;Kabelbinder;2;${price};CHF;VST-M\r\n` });
  for (const p of ['1.250', '1,250', '12.000', '250,100']) assert.deepEqual(plan(p).orders[0].problems.map((/** @type {any} */ x) => x.field), ['price'], p);
  for (const [p, micro, per] of /** @type {const} */ ([['1250.00', 1_250_000_000, 1], ["1'250", 1_250_000_000, 1], ['0,250', 250_000, 1], ['1,2345', 1_234_500, 1], ['0,0012345', 12_345, 10]])) {
    const [l] = plan(p).orders[0].lines;
    assert.deepEqual([l.unitPriceMicro, l.priceUnit], [micro, per], p);
  }
});

test('an order with a bill in draft says so, and no longer once that bill is posted', () => {
  const s = world('draft-bill', { factor: 1, price: 500, settings: { 'purchasing.bill_control': 'ordered' } });
  const poId = s.draft({ qty: 4 });
  s.must('po_send', { poId });
  const said = () => s.read('po_get', { poId }).po.billInDraft;
  assert.equal(said(), false);
  const billId = s.must('po_bill_draft', { poId }).bills[0].vendorBillId;
  assert.equal(said(), true);
  s.must('match_three_way_create', { billId, allowPartial: true });
  s.must('post_vendor_bill', { vendorBillId: billId });
  assert.equal(said(), false);
});

test('«cheapest per line» leaves a call-off line on the agreement line it named, when the item was agreed twice', () => {
  const s = world('calloff-cheapest', { factor: 1, price: 200, settings: { 'purchasing.alternatives': true } });
  const glue = s.must('create_item', { name: 'Holzleim', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  for (const [supplierContactId, itemId, priceRappen] of [[s.vendor, glue, 500], [s.vendor2, glue, 300], [s.vendor2, s.item, 900]]) {
    s.must('supplier_price_upsert', { supplierContactId, itemId, priceRappen, currency: 'CHF', validFrom: '2020-01-01' });
  }
  const blanketId = s.must('po_upsert', {
    supplierContactId: s.vendor, kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31',
    lines: [[100, 190], [50, 170]].map(([qty, unitPriceRappen]) => ({ itemId: s.item, qty, unitPriceRappen, taxCode: 'VST-M' })),
  }).poId;
  s.must('po_send', { poId: blanketId });
  const second = s.read('po_get', { poId: blanketId }).lines[1].id;
  const { poId } = s.must('po_upsert', { supplierContactId: s.vendor, blanketId, lines: [{ itemId: s.item, qty: 6, blanketLineId: second }, { itemId: glue, qty: 3 }] });
  s.must('po_alternative_create', { poId, supplierContactId: s.vendor2 });
  s.must('po_alternative_choose', { poId, mode: 'cheapest_per_line' });
  assert.deepEqual(s.read('po_get', { poId }).lines.map((l) => [l.itemId, l.qty, l.unitPriceRappen, l.blanketLineId]), [[s.item, 6, 170, second]]);
  assert.deepEqual(s.read('po_get', { poId: blanketId }).blanket.lines.map((l) => l.remainingQty), [100, 44]);
});
