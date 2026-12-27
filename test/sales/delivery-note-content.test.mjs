/**
 * D235 W0, US-D03.14 (row slip-content): the Lieferschein names the sender, the recipient and the delivery
 * address, the order number, the ship day (dd.mm.yyyy) and per line the quantity with its unit, the item number
 * and the item name, in the customer's language; never an internal id, never VAT. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, stockItem, deliver } from './so-w0-support.mjs';
import { getFileContent } from '../../dist/core/files/index.js';

function slip(w, lang) {
  w.store.db
    .prepare("UPDATE workspace SET creditor_name = 'Atelier Feldmann GmbH', creditor_address = ? WHERE id = ?")
    .run(JSON.stringify({ street: 'Werkstrasse', buildingNo: '12', zip: '3011', town: 'Bern', country: 'CH' }), w.workspaceId);
  w.store.db
    .prepare("UPDATE contact SET lang = ?, address_street = 'Marktgasse', address_house_no = '5', address_zip = '9998', address_city = 'Müsterwil', address_country = 'CH' WHERE id = ?")
    .run(lang ?? null, w.contactId);
  const s = stockItem(w, 10, 'Holzregal Eiche');
  w.store.db.prepare("UPDATE item SET item_sku = 'HR-100', unit = 'Stk' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, s.itemId);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  const note = deliver(w, id, s.locationId, undefined, { shippedOn: '2026-07-09' });
  const r = w.must('delivery_note_render', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('rd') });
  const content = getFileContent(w.ctx, { fileId: r.artifactDocumentId });
  const pdf = Buffer.from(content.contentBase64, 'base64').toString('latin1');
  const number = w.must('sales_order_get', { salesOrderId: id }).salesOrder.number;
  return { pdf, number, note: note.deliveryNote.number, itemId: s.itemId, orderId: id };
}

const WORDS = {
  'de-CH': ['Lieferschein', 'Absender', 'Empfänger', 'Lieferadresse', 'Lieferdatum', 'Artikelnummer'],
  'fr-CH': ['Bulletin de livraison', 'Expéditeur', 'Destinataire', 'Adresse de livraison', 'Date de livraison'],
  'it-CH': ['Bollettino di consegna', 'Mittente', 'Destinatario', 'Indirizzo di consegna', 'Data di consegna'],
  en: ['Delivery note', 'Sender', 'Recipient', 'Delivery address', 'Delivery date', 'Item number'],
};

for (const [lang, words] of Object.entries(WORDS)) {
  test(`the Lieferschein names sender, recipient, address, order and items in ${lang}`, () => {
    const w = book();
    const r = slip(w, lang);
    for (const word of words) assert.ok(r.pdf.includes(word), `${lang}: ${word}`);
    assert.ok(r.pdf.includes('Atelier Feldmann GmbH, Werkstrasse 12, 3011 Bern, CH'), 'the sender');
    assert.ok(r.pdf.includes('Bäckerei Moser AG, Marktgasse 5, 9998 Müsterwil, CH'), 'the recipient');
    assert.ok(r.pdf.includes(r.number), 'the order number');
    assert.ok(r.pdf.includes(r.note), 'its own number');
    assert.ok(r.pdf.includes('09.07.2026'), 'the ship day as dd.mm.yyyy');
    assert.ok(r.pdf.includes('2 Stk | HR-100 | Holzregal Eiche'), 'quantity and unit, item number and name');
    assert.ok(!r.pdf.includes(r.itemId) && !r.pdf.includes(r.orderId), 'never an internal id');
    assert.ok(!/MWST|Mehrwertsteuer|\bVAT\b|\bTVA\b|\bIVA\b|Steuer/i.test(r.pdf), 'no VAT statement');
  });
}

test('a contact without a language gets the German Lieferschein', () => {
  const w = book();
  const r = slip(w, undefined);
  assert.ok(r.pdf.includes('Lieferschein') && r.pdf.includes('Empfänger'));
});
