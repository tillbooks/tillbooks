/**
 * Non-author money critic of the purchasing leftovers, delta at 7910c8777b (24.12.2026). Report:
 * docs/planning/critics/purchase-lows-critic-2.md. Every call goes over the REST seam.
 * A `finding` stated the right behaviour and was red; all are repaired and green since.
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), items, prices and rates.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { world } from './purchase-world.mjs';

const VAT = { taxCode: 'VST-M' };

/** The supplier states CHF 500.00 a piece; the euro stands at 0.948; prices are learned on send. */
function learning(/** @type {string} */ name) {
  const s = world(name, { factor: 1, price: 50_000, settings: { 'purchasing.learn_supplier_price': 'on_send' } });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-10', source: 'manual' });
  const list = () => s.all('SELECT currency, price_rappen AS p FROM supplier_item_price ORDER BY rowid').map((r) => `${r.currency} ${r.p}`);
  return { s, list };
}

test('finding (L-2 open, MEDIUM): a CHF price somebody typed, converted by TILL with the currency of the draft, is learned as his EUR price', () => {
  const { s, list } = learning('currency');
  const poId = s.draft({ qty: 4, unitPriceRappen: 45_000 }, { currency: 'CHF' });
  s.must('po_upsert', { poId, currency: 'EUR' });
  assert.equal(s.read('po_get', { poId }).lines[0].unitPriceRappen, 47_468, 'nobody typed EUR 474.68');
  s.must('po_send', { poId });
  assert.deepEqual(list(), ['CHF 50000']);
});

test('the number sent back while the order changes its currency is nobody\'s price in the new one; a number somebody states for it is', () => {
  for (const [typed, micro, learned] of /** @type {[string, number, string[]][]} */ ([['same', 450_000_000, []], ['new', 470_000_000, ['EUR 47000']]])) {
    const { s, list } = learning(`switched-${typed}`);
    const poId = s.draft({ qty: 4, unitPriceRappen: 45_000 }, { currency: 'CHF' });
    s.must('po_upsert', { poId, currency: 'EUR', lines: [{ itemId: s.item, qty: 4, unitPriceMicro: micro, ...(typed === 'new' ? { priceStatement: { by: 'person' } } : {}), ...VAT }] });
    s.must('po_send', { poId });
    assert.deepEqual(list(), ['CHF 50000', ...learned]);
  }
});

test('a line written before TILL kept where a price came from teaches nothing', () => {
  const { s, list } = learning('old-line');
  const poId = s.draft({ qty: 4, unitPriceRappen: 45_000 }, { currency: 'CHF' });
  s.db.exec('UPDATE po_line SET price_source = NULL');
  s.must('po_upsert', { poId, note: 'Bitte anrufen' });
  s.must('po_send', { poId });
  assert.deepEqual(list(), ['CHF 50000']);
});

test('finding (L-2 open, MEDIUM): a converted price in an old draft replaces the EUR price the supplier stated since', () => {
  const { s, list } = learning('quote');
  const poId = s.draft({ qty: 4 }, { currency: 'EUR' });
  s.addPrice({ priceRappen: 51_000, currency: 'EUR', validFrom: '2026-07-01' });
  s.must('po_send', { poId });
  const next = s.read('po_line_suggest', { supplierContactId: s.vendor, itemId: s.item, currency: 'EUR' });
  assert.deepEqual([list(), next.unitPriceMicro / 10_000], [['CHF 50000', 'EUR 51000'], 51_000], 'he asks EUR 510.00');
});

test('finding (L-2 open, MEDIUM): a price TILL found and converted for a request is learned once the request is ordered', () => {
  const { s, list } = learning('request');
  const lines = [{ description: 'Fracht', qtyMilli: 1000, estimatedUnitCostRappen: 700 }, { itemId: s.item, description: 'Kabelbinder', qtyMilli: 4000, preferredSupplierId: s.vendor }];
  const r = s.must('requisition_upsert', { neededBy: '2026-12-31', description: 'Bedarf', currency: 'EUR', lines }).requisition;
  assert.equal(r.lines[1].estimatedUnitCostRappen, 52_743, 'nobody stated EUR 527.43');
  s.submit(r);
  if (s.get(r.id).status !== 'approved') s.approve(r);
  const made = s.must('requisition_convert_to_po', { requisitionId: r.id, supplierContactId: s.vendor, taxCodes: Object.fromEntries(r.lines.map((/** @type {any} */ l) => [l.id, 'VST-M'])), lines: r.lines.map((/** @type {any} */ l) => ({ lineId: l.id, qtyMilli: l.qtyMilli })), createAs: 'draft' });
  s.must('po_send', { poId: made.purchaseOrderId ?? made.poId });
  assert.deepEqual(list(), ['CHF 50000']);
});

test('finding (develop too): a price filled from his list, sent after he stated a new one, replaces the new one', () => {
  const { s, list } = learning('same-currency');
  const poId = s.draft({ qty: 4 }, { currency: 'CHF' });
  s.addPrice({ priceRappen: 55_000, currency: 'CHF', validFrom: '2026-07-01' });
  s.must('po_send', { poId });
  assert.deepEqual(list(), ['CHF 50000', 'CHF 55000']);
});

// Decided since (stated-price-paper.md): the agreed price holds for the agreed quantity and term, so a call-off teaches none.
test('a price a person agreed by amendment reaches the call-off, and the call-off teaches no price', () => {
  const { s, list } = learning('amended');
  const id = s.must('po_upsert', { supplierContactId: s.vendor, kind: 'blanket', currency: 'EUR', validFrom: '2026-01-01', validTo: '2026-12-31', lines: [{ itemId: s.item, qty: 100, ...VAT }] });
  s.must('po_send', { poId: id.poId });
  const { amendmentId } = s.must('po_revise', { poId: id.poId, reason: 'Neuer Preis' });
  s.must('po_amendment_update_lines', { amendmentId, changes: [{ op: 'change', poLineId: id.lines[0].id, qty: 100, unitPriceRappen: 49_000 }] });
  s.must('po_amendment_submit', { amendmentId });
  if (s.read('po_get', { poId: id.poId }).lines[0].unitPriceRappen !== 49_000) s.must('po_amendment_apply', { amendmentId });
  const c = s.must('po_upsert', { supplierContactId: s.vendor, blanketId: id.poId, lines: [{ itemId: s.item, qty: 1, ...VAT }] });
  assert.equal(c.lines[0].unitPriceRappen, 49_000);
  s.must('po_send', { poId: c.poId });
  assert.deepEqual(list(), ['CHF 50000']);
});

test('finding (L-3 half closed, LOW): «1.234» in an order file may be 1234 as well as «1.250» may be 1250, and is read as 1.234', () => {
  const s = world('file2', { factor: 1, price: 500 });
  for (const price of ['1.234', '1,234', '12.345', '999.999']) {
    const csv = `Bestellung;Lieferant;Artikel;Menge;Preis;Währung;MWST-Code\r\nA-1;Muster Teile AG;Kabelbinder;2;${price};CHF;VST-M\r\n`;
    assert.equal(s.read('po_import', { csv }).counts.refused, 1, `${price}: develop refuses it`);
  }
});

test('finding (new, LOW): «Rechnung im Entwurf» is said while most of the goods still wait for a bill', () => {
  const s = world('part', { factor: 1, price: 500 });
  const poId = s.order({ qty: 10 });
  s.receive(poId, 4);
  s.must('po_bill_draft', { poId });
  s.receive(poId, 6);
  // The list shows `in_draft` for every unbilled order with this mark: the 6 pieces without a bill are not said.
  const { po } = s.read('po_get', { poId });
  assert.deepEqual([po.billingStatus, po.billInDraft], ['to_bill', false]);
});

test('finding (develop too): two lines of one item in an agreement, and both call-off lines take the first one', () => {
  const s = world('two', { factor: 1, price: 500 });
  const a = s.must('po_upsert', { supplierContactId: s.vendor, kind: 'blanket', currency: 'CHF', validFrom: '2026-01-01', validTo: '2026-12-31', lines: [{ itemId: s.item, qty: 100, unitPriceRappen: 400, ...VAT }, { itemId: s.item, qty: 50, unitPriceRappen: 300, ...VAT }] });
  s.must('po_send', { poId: a.poId });
  // What «Abruf erstellen» sends since the repair: each line that is left, by its own agreement line (`onCallOff`, Purchasing.tsx).
  const c = s.must('po_upsert', { supplierContactId: s.vendor, blanketId: a.poId, lines: a.lines.map((/** @type {any} */ l) => ({ itemId: s.item, qty: l.qty, blanketLineId: l.id, ...VAT })) });
  assert.equal(c.lines.reduce((/** @type {number} */ n, /** @type {any} */ l) => n + l.lineTotalRappen, 0), 55_000);
});

test('held: a random call-off is proposed as it is saved, new, over the agreed quantity, edited, and with the units switched off since', () => {
  const s = world('calls', { factor: 12, price: 6000, settings: { 'purchasing.price_units': true } });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-16', source: 'manual' });
  let a = 7;
  const d = (/** @type {number} */ n) => {
    a = (a * 48_271) % 2_147_483_647;
    return a % n;
  };
  const pick = (/** @type {any[]} */ x) => x[d(x.length)];
  const units = [{}, { purchaseFactor: 1 }, { purchaseUnit: 'Karton', purchaseFactor: 12 }, { purchaseUnit: 'Bund', purchaseFactor: 7 }];
  const other = s.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  s.addPrice({ itemId: other, priceRappen: 700, currency: 'CHF' });
  const said = (/** @type {any} */ x) => [x.unitPriceMicro, x.priceUnit, x.purchaseUnit ?? null, x.purchaseFactor ?? null, x.priceSource, x.blanketLineId ?? null];
  const odd = [];
  let priced = 0;
  for (let i = 0; i < 90; i += 1) {
    s.set('purchasing.purchase_units', true);
    const currency = pick(['CHF', 'CHF', 'EUR']);
    const agreed = Array.from({ length: 1 + d(3) }, () => ({ itemId: s.item, qty: pick([1, 10, 100]), ...pick(units), ...(d(4) === 0 ? {} : { unitPriceMicro: pick([1, 333, 4_000_000, 48_000_000, 1_234_567]), priceUnit: pick([1, 10, 100, 1000]) }), ...VAT }));
    const b = s.must('po_upsert', { supplierContactId: s.vendor, kind: 'blanket', currency, validFrom: '2026-01-01', validTo: '2026-12-31', lines: agreed });
    s.must('po_send', { poId: b.poId });
    if (d(3) === 0) s.must('po_upsert', { supplierContactId: s.vendor, blanketId: b.poId, lines: [{ itemId: s.item, qty: 200, ...VAT }] });
    if (d(4) === 0) s.set('purchasing.purchase_units', false);
    const line = { itemId: d(5) === 0 ? other : s.item, qty: pick([1, 3, 7, 333, 10_000]), ...pick(units), ...(d(3) === 0 ? { priceUnit: pick([10, 100]) } : {}), ...(d(3) === 0 ? { blanketLineId: pick(b.lines).id } : {}) };
    const head = { supplierContactId: s.vendor, blanketId: b.poId, currency, ...(d(6) === 0 ? { orderDate: '2027-01-01' } : {}) };
    const h = s.run('po_line_suggest', { ...head, ...line });
    const v = s.run('po_upsert', { ...head, lines: [{ ...line, ...VAT }], idempotencyKey: s.k() });
    if (h.ok !== true || v.ok !== true) {
      // Two reasons at once may be said in another order; a proposal without an order never happens, nor the reverse.
      if (h.ok === v.ok) continue;
      odd.push([line, h.error ?? 'ok', v.error ?? 'ok']);
      continue;
    }
    priced += 1;
    if (JSON.stringify(said(h)) !== JSON.stringify(said(v.lines[0]))) odd.push([line, said(h), said(v.lines[0])]);
    const e = s.run('po_line_suggest', { ...head, draftPoId: v.poId, ...line, qty: 5 });
    const w = s.run('po_upsert', { poId: v.poId, lines: [{ ...line, qty: 5, ...VAT }], idempotencyKey: s.k() });
    if (e.ok !== true || w.ok !== true || JSON.stringify(said(e)) !== JSON.stringify(said(w.lines[0]))) odd.push(['edit', line, e.ok ? said(e) : e.error, w.ok ? said(w.lines[0]) : w.error]);
  }
  assert.deepEqual(odd.slice(0, 3), [], `${odd.length} differ`);
  assert.ok(priced > 50, `${priced} priced`);
});

test('held: a note, the lines sent back, two edits and an agreement in between keep a converted price out of his list', () => {
  const { s, list } = learning('kept');
  const poId = s.draft({ qty: 4 }, { currency: 'EUR' });
  const back = () => s.read('po_get', { poId }).lines.map((/** @type {any} */ l) => ({ itemId: l.itemId, qtyMilli: l.qtyMilli, unitPriceMicro: l.unitPriceMicro, priceUnit: l.priceUnit, ...VAT }));
  s.must('po_upsert', { poId, lines: back() });
  s.must('po_upsert', { poId, note: 'Bitte anrufen' });
  s.must('po_upsert', { poId, lines: [{ description: 'Fracht', qty: 1, unitPriceRappen: 900, ...VAT }, ...back()] });
  s.must('po_send', { poId });
  const agreement = s.must('po_upsert', { supplierContactId: s.vendor, kind: 'blanket', currency: 'EUR', validFrom: '2026-01-01', validTo: '2026-12-31', lines: [{ itemId: s.item, qty: 100, ...VAT }] });
  s.must('po_upsert', { poId: agreement.poId, note: 'Rahmen' });
  s.must('po_send', { poId: agreement.poId });
  const c = s.must('po_upsert', { supplierContactId: s.vendor, blanketId: agreement.poId, lines: [{ itemId: s.item, qty: 1, ...VAT }] });
  s.must('po_upsert', { poId: c.poId, note: 'Abruf' });
  assert.equal(s.read('po_get', { poId: c.poId }).lines[0].priceSource, 'blanket');
  s.must('po_send', { poId: c.poId });
  assert.deepEqual(list(), ['CHF 50000']);
});

test('held: the worth of the receipt lines of an order adds up to the order, and the mark of a draft bill ends with the bill', () => {
  const { s } = learning('worth');
  const poId = s.order({ qty: 4 }, { currency: 'EUR' });
  s.receive(poId, 3);
  s.receive(poId, 1);
  const worth = s.all('SELECT id FROM goods_receipt_doc ORDER BY rowid').flatMap((r) => s.read('goods_receipt_get', { grId: r.id }).goodsReceipt.lines.map((/** @type {any} */ l) => l.valueRappen));
  assert.deepEqual([worth, worth.reduce((a, b) => a + b, 0)], [[150_001, 50_000], 200_001]);
  const draft = () => s.read('po_get', { poId }).po.billInDraft;
  const bill = s.must('po_bill_draft', { poId }).bills[0].vendorBillId;
  assert.equal(draft(), true);
  s.must('void_vendor_bill', { vendorBillId: bill, reason: 'Testfall' });
  assert.equal(draft(), false);
});

test('held: a filled price whose order changes its currency, and the cost of an item nobody prices, teach nothing abroad', () => {
  const { s, list } = learning('abroad');
  s.must('record_exchange_rate', { baseCurrency: 'USD', rate: '0.8', asOf: '2026-07-10', source: 'manual' });
  const poId = s.draft({ qty: 4 }, { currency: 'CHF' });
  s.must('po_upsert', { poId, currency: 'USD' });
  const [l] = s.read('po_get', { poId }).lines;
  assert.deepEqual([l.unitPriceRappen, l.priceSource], [62_500, 'supplier']);
  s.must('po_send', { poId });
  const own = s.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 900, costPriceMinor: 800, trackStock: true }).item.id;
  const other = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'USD', lines: [{ itemId: own, qty: 1, ...VAT }] });
  assert.deepEqual([other.lines[0].unitPriceRappen, other.lines[0].priceSource], [1000, 'item_cost']);
  s.must('po_send', { poId: other.poId });
  assert.deepEqual(list(), ['CHF 50000']);
});
