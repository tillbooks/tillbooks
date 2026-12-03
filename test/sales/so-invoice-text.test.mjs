/**
 * D235 W0, US-D03.13 (row use-invoice-text): the invoice made from an order names the order and its
 * Lieferscheine with their ship days, in the customer's language (de-CH, fr-CH, it-CH, en), never a German
 * literal; a pure-service order names the order only; a contact without a language takes de-CH. Synthetic data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, stockItem, deliver, lineRows } from './so-w0-support.mjs';

const noteOf = (w, id) => w.store.db.prepare('SELECT notes FROM document WHERE id = ?').get(id).notes;

function twoDeliveries(w, lang) {
  if (lang !== undefined) w.store.db.prepare('UPDATE contact SET lang = ? WHERE id = ?').run(lang, w.contactId);
  const s = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 3000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const [line] = lineRows(w, id);
  const a = deliver(w, id, s.locationId, [{ soLineId: line.id, qty: 1000 }], { shippedOn: '2026-07-01' });
  const b = deliver(w, id, s.locationId, undefined, { shippedOn: '2026-07-10' });
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  const number = w.must('sales_order_get', { salesOrderId: id }).salesOrder.number;
  return { note: noteOf(w, inv.invoiceId), number, a: a.deliveryNote.number, b: b.deliveryNote.number };
}

const EXPECTED = {
  'de-CH': (r) => `Auftrag ${r.number}, Lieferscheine ${r.a} vom 01.07.2026 und ${r.b} vom 10.07.2026`,
  'fr-CH': (r) => `Commande ${r.number}, bulletins de livraison ${r.a} du 01.07.2026 et ${r.b} du 10.07.2026`,
  'it-CH': (r) => `Ordine ${r.number}, bollettini di consegna ${r.a} del 01.07.2026 e ${r.b} del 10.07.2026`,
  en: (r) => `Order ${r.number}, delivery notes ${r.a} dated 01.07.2026 and ${r.b} dated 10.07.2026`,
};

for (const [lang, expected] of Object.entries(EXPECTED)) {
  test(`the note names the order and both Lieferscheine in ${lang}`, () => {
    const w = book();
    const r = twoDeliveries(w, lang);
    assert.equal(r.note, expected(r));
  });
}

test('a contact without a language takes de-CH; one Lieferschein is named in the singular', () => {
  const w = book();
  const s = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const d = deliver(w, id, s.locationId, undefined, { shippedOn: '2026-07-03' });
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  const number = w.must('sales_order_get', { salesOrderId: id }).salesOrder.number;
  assert.equal(noteOf(w, inv.invoiceId), `Auftrag ${number}, Lieferschein ${d.deliveryNote.number} vom 03.07.2026`);
});

test('a pure-service order names the order only, in the customer language', () => {
  const w = book();
  w.store.db.prepare("UPDATE contact SET lang = 'fr-CH' WHERE id = ?").run(w.contactId);
  const id = confirmedOrder(w, [{ description: 'Conseil', quantityMilli: 1000, unitPriceMinor: 30000, taxCode: 'UST81' }]);
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  const number = w.must('sales_order_get', { salesOrderId: id }).salesOrder.number;
  assert.equal(noteOf(w, inv.invoiceId), `Commande ${number}`);
});

test('a second invoice names only the Lieferschein it bills', () => {
  const w = book();
  const s = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 3000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const [line] = lineRows(w, id);
  deliver(w, id, s.locationId, [{ soLineId: line.id, qty: 1000 }], { shippedOn: '2026-07-01' });
  w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  const second = deliver(w, id, s.locationId, undefined, { shippedOn: '2026-07-10' });
  const inv = w.must('sales_order_invoice', { salesOrderId: id, idempotencyKey: w.key('soi') });
  assert.match(noteOf(w, inv.invoiceId), new RegExp(`Lieferschein ${second.deliveryNote.number} vom 10\\.07\\.2026$`));
});
