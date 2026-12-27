// @ts-nocheck
/**
 * D04.1 (US-D04.1, US-D04.2): `price_explain`, each source, each reason, what may be claimed about a stored line, and
 * who may read it. The lines here point to no stored steps, as every line written before D04.2: what is claimed from the
 * prices recorded today (the stored ones: `price-trace.test.mjs`). Synthetic book, invented figures. The figures against the old build: `price-explain-parity.test.mjs`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { getAction } from '../../dist/api/registry.js';
import { LINE_STATES, NOT_USED_REASONS } from '../../dist/core/sales/priceExplain.js';
import { listsOfContact, listsOfWarehouse } from '../../dist/core/sales/priceLists.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { book } from './so-w0-support.mjs';

const TODAY = '2026-07-16';

/** One item at 37.50, a customer in two segments, and helpers. */
function shop(options) {
  const w = book(options);
  // A line from before D04.2: whatever writes it, it points to no steps.
  for (const table of ['document_line', 'so_line'])
    for (const act of ['INSERT', 'UPDATE'])
      w.store.db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS before_d042_${table}_${act} AFTER ${act} ON ${table} WHEN NEW.price_trace_id IS NOT NULL BEGIN UPDATE ${table} SET price_trace_id = NULL WHERE id = NEW.id; END`);
  const itemId = w.must('create_item', { name: 'Kabel', sku: `K-${w.workspaceId}`, unit: 'piece', kind: 'product', defaultUnitPriceMinor: 3750, defaultTaxCode: 'UST81', idempotencyKey: w.key('i') }).item.id;
  const customer = w.must('create_contact', { name: 'Muster Bau AG', partyRole: 'customer', segments: ['Handwerk', 'Gastro'], idempotencyKey: w.key('c') }).contact.id;
  const list = (name, scope) => w.must('price_lists_upsert', { name, ...scope, idempotencyKey: w.key('l') }).priceList.id;
  const price = (priceListId, priceMinor, extra = {}) => w.must('price_lists_set_price', { priceListId, itemId, priceMinor, validFrom: '2026-01-01', idempotencyKey: w.key('p'), ...extra });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('s') });
  const ask = (q = {}) => w.must('price_explain', { itemId, contactId: customer, ...q });
  const lineOf = (table = 'document_line') => w.store.db.prepare(`SELECT id FROM ${table} ORDER BY rowid DESC LIMIT 1`).get().id;
  return { w, itemId, customer, list, price, set, ask, lineOf };
}
const de = (list) => list.map((x) => x.words.de);
const lineSays = (s, table) => s.w.must('price_explain', { lineId: s.lineOf(table) }).line;

test('the case of the paper: the customer\'s own list counts, and the rest says why it does not', () => {
  const s = shop();
  s.price(s.list('Muster Bau', { contactId: s.customer }), 3700);
  s.price(s.list('Handwerk', { segment: 'Handwerk' }), 3600);
  s.price(s.list('Gastro', { segment: 'Gastro' }), 3650);
  const e = s.ask();
  assert.deepEqual([e.priceMinor, e.currency, e.unit, e.day, e.dayFrom, e.quantityMilli], [3700, 'CHF', 'piece', TODAY, 'today', 1000]);
  assert.deepEqual(de(e.steps), ['Preisliste Muster Bau: 37.00 pro piece']);
  assert.deepEqual(de(e.notUsed), [
    'Preisliste Handwerk: 36.00, ein näherer Preis geht vor',
    'Preisliste Gastro: 36.50, ein näherer Preis geht vor',
    'Artikelpreis: 37.50, ein näherer Preis geht vor',
  ]);
  assert.equal(e.steps[0].words.en, 'Price list Muster Bau: 37.00 per piece');
  assert.equal(s.ask({ at: '2026-03-01' }).dayFrom, 'asked');
});

test('segments: the first one decides, or the lowest, and the other one is told', () => {
  const s = shop();
  s.price(s.list('Handwerk', { segment: 'Handwerk' }), 3600);
  s.price(s.list('Gastro', { segment: 'Gastro' }), 3500);
  assert.deepEqual([s.ask().priceMinor, s.ask().notUsed[0].reason, s.ask().notUsed[0].priceMinor], [3600, 'other_segment', 3500]);
  s.set('items.price.segment_order', 'lowest_price');
  assert.deepEqual([s.ask().priceMinor, s.ask().notUsed[0].reason, s.ask().notUsed[0].priceMinor], [3500, 'other_segment', 3600]);
});

test('a price group row: the item price, then the percent, with its effect; and the item\'s own row goes first', () => {
  const s = shop();
  s.w.must('update_item', { itemId: s.itemId, patch: { priceGroup: 'KABEL' } });
  const own = s.list('Muster Bau', { contactId: s.customer });
  s.w.must('price_lists_set_group_price', { priceListId: own, priceGroup: 'KABEL', adjustBp: -1000, validFrom: '2026-01-01', idempotencyKey: 'g' });
  const e = s.ask();
  assert.deepEqual(e.steps.map((x) => [x.kind, x.beforeMinor, x.effectMinor, x.afterMinor]), [['price', null, null, 3750], ['percent', 3750, -375, 3375]]);
  assert.equal(e.steps[1].words.de, 'Preisliste Muster Bau, Preisgruppe: -10 % (-3.75) = 33.75 pro piece');
  assert.deepEqual(e.notUsed, [], 'the item price is a step here, not a price that did not count');
  s.price(own, 3300);
  const now = s.ask();
  assert.equal(now.priceMinor, 3300);
  assert.equal(now.notUsed[0].words.de, 'Preisliste Muster Bau, Preisgruppe: -10 %, der eigene Preis des Artikels in dieser Liste geht vor');
});

test('breaks and days: from which quantity, from which day, until which day, and what waits for a second person', () => {
  const s = shop();
  const own = s.list('Muster Bau', { contactId: s.customer });
  s.price(own, 3500, { minQtyMilli: 10_000 });
  s.price(own, 3400, { validFrom: '2026-09-01' });
  s.price(own, 3300, { minQtyMilli: 5000, validFrom: '2026-01-01', validTo: '2026-03-31' });
  s.set('items.price.approval', 'by_other');
  s.price(own, 3200, { validFrom: '2026-02-01', minQtyMilli: 2000 });
  const e = s.ask();
  assert.equal(e.priceMinor, 3750);
  assert.deepEqual(de(e.notUsed).sort(), [
    'Preisliste Muster Bau, ab 10 piece: 35.00 pro piece, für eine grössere Menge erfasst als diese',
    'Preisliste Muster Bau, ab 2 piece: 32.00 pro piece, wartet auf eine zweite Person',
    'Preisliste Muster Bau, ab 5 piece: 33.00 pro piece, erfasst bis 31.03.2026',
    'Preisliste Muster Bau: 34.00 pro piece, erfasst ab 01.09.2026',
  ]);
  assert.equal(s.ask({ quantityMilli: 10_000 }).priceMinor, 3500);
  assert.equal(s.ask({ at: '2026-09-01' }).priceMinor, 3400);
});

test('a price per box for a line in pieces, and the other way round: the factor is a step', () => {
  const s = shop();
  s.set('items.units', 'on');
  s.w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
  const own = s.list('Muster Bau', { contactId: s.customer });
  s.price(own, 3700);
  const box = s.ask({ unit: 'Karton' });
  assert.deepEqual(box.steps.map((x) => [x.kind, x.afterMinor, x.effectMinor, x.perUnit]), [['price', 3700, null, 'piece'], ['unit', 44400, null, 'Karton']]);
  assert.equal(box.steps[1].words.de, '1 Karton = 12 piece: 444.00 pro Karton');
  s.price(own, 42000, { unit: 'Karton' });
  assert.equal(s.ask({ unit: 'Karton' }).priceMinor, 42000);
  assert.equal(s.ask().notUsed.find((x) => x.reason === 'other_unit').words.de, 'Preisliste Muster Bau: 420.00 pro Karton, für eine andere Einheit erfasst als diese');
});

test('a set is the sum of its parts less its discount; a return takes the credit price', () => {
  const s = shop();
  s.set('items.price.kit_mode', 'sum_discounted');
  s.set('items.price.credit', 'own');
  const kit = s.w.must('create_item', { name: 'Set', sku: 'S', defaultUnitPriceMinor: 9900, defaultTaxCode: 'UST81', idempotencyKey: 'k' }).item.id;
  s.w.must('item_components_set', { itemId: kit, components: [{ itemId: s.itemId, quantityMilli: 2000 }], idempotencyKey: 'kc' });
  s.w.must('update_item', { itemId: kit, patch: { kitDiscountBp: 1000 } });
  const e = s.w.must('price_explain', { itemId: kit });
  assert.deepEqual(de(e.steps), ['Summe der Teile: 75.00', 'Set-Rabatt: -10 % (-7.50) = 67.50']);
  s.w.must('update_item', { itemId: s.itemId, patch: { creditPriceMinor: 3000 } });
  const back = s.ask({ forCredit: true });
  assert.deepEqual([back.priceMinor, back.source, back.notUsed[0].reason, back.notUsed[0].priceMinor], [3000, 'credit', 'return_price', 3750]);
});

test('a stored line: it agrees, it was changed, the price moved since, or it simply differs', () => {
  const s = shop();
  const own = s.list('Muster Bau', { contactId: s.customer });
  s.price(own, 3700);
  const doc = (line, type = 'invoice') => s.w.must('create_document', { type, contactId: s.customer, lines: [{ quantityMilli: 1000, ...line }], idempotencyKey: s.w.key('d') }).document.id;

  doc({ itemId: s.itemId, fillFromItem: true });
  assert.deepEqual([lineSays(s).state, lineSays(s).words.de], ['same', 'Entspricht den erfassten Preisen für den 16.07.2026']);
  const filled = s.lineOf();
  s.price(own, 4000);
  const later = s.w.must('price_explain', { lineId: filled }).line;
  assert.deepEqual([later.state, later.words.de], ['differs', 'Auf der Zeile stehen 37.00. Die erfassten Preise ergeben für den 16.07.2026 jetzt 40.00']);
  s.w.store.db.prepare('UPDATE document_line SET unit_price_minor = 3500 WHERE id = ?').run(filled);
  assert.deepEqual(s.w.must('price_explain', { lineId: filled }).line.words, { en: '37.00 was taken over, the line says 35.00', de: 'Übernommen wurden 37.00, auf der Zeile stehen 35.00' });

  doc({ itemId: s.itemId, unitPriceMinor: 3333, taxCode: 'UST81', description: 'Kabel' });
  assert.deepEqual([lineSays(s).state, lineSays(s).words.de], ['differs', 'Auf der Zeile stehen 33.33. Die erfassten Preise ergeben für den 16.07.2026 jetzt 40.00']);

  doc({ description: 'Anfahrt', unitPriceMinor: 5000, taxCode: 'UST81' });
  const free = s.w.must('price_explain', { lineId: s.lineOf() });
  assert.deepEqual([free.line.state, free.line.words.de, free.steps, free.notUsed], ['no_item', 'Freie Zeile, ohne Artikel', [], []]);

  // An archived item is still explained on its line, and refused as a question.
  s.w.store.db.prepare('UPDATE item SET archived = 1 WHERE id = ?').run(s.itemId);
  assert.equal(s.w.must('price_explain', { lineId: filled }).priceMinor, 4000);
  assert.equal(s.w.run('price_explain', { itemId: s.itemId }).error, 'item_archived');
});

test('the day of a line is its supply date, else the day it was written; an order line never claims a fill', () => {
  const s = shop();
  const own = s.list('Muster Bau', { contactId: s.customer });
  s.price(own, 3700);
  s.price(own, 3900, { validFrom: '2026-08-01' });
  s.w.must('create_document', { type: 'quote', contactId: s.customer, lines: [{ itemId: s.itemId, quantityMilli: 1000, fillFromItem: true, supplyDate: '2026-08-15' }], idempotencyKey: 'q' });
  const e = s.w.must('price_explain', { lineId: s.lineOf() });
  assert.deepEqual([e.priceMinor, e.day, e.dayFrom, e.line.state, e.line.documentKind], [3900, '2026-08-15', 'line', 'same', 'quote']);

  // Priced the older way on the day of the order although the line is supplied later: that day is the answer.
  s.w.must('sales_order_create', { contactId: s.customer, orderDate: TODAY, lines: [{ itemId: s.itemId, quantityMilli: 1000, supplyDate: '2026-08-15' }], idempotencyKey: 'o' });
  const o = s.w.must('price_explain', { lineId: s.lineOf('so_line') });
  assert.deepEqual([o.priceMinor, o.day, o.dayFrom, o.line.state, o.line.documentKind], [3700, TODAY, 'document', 'same', 'sales_order']);
  s.price(own, 3650);
  assert.deepEqual(lineSays(s, 'so_line').state, 'differs');
  assert.ok(!/etippt/.test(lineSays(s, 'so_line').words.de));
});

test('a credit names the invoice line, claims its price only where it stands, and a part is a part', () => {
  const s = shop();
  const inv = s.w.must('create_document', { type: 'invoice', contactId: s.customer, lines: [{ itemId: s.itemId, quantityMilli: 3000, fillFromItem: true }], idempotencyKey: 'inv' }).document.id;
  s.w.must('issue_invoice', { invoiceId: inv, idempotencyKey: 'iss' });
  s.w.must('create_credit_note', { fromInvoiceId: inv, mode: 'partial', amountMinor: 500, idempotencyKey: 'cn1' });
  assert.deepEqual([lineSays(s).state, lineSays(s).words.de], ['credit_share', 'Gutschrift zur Rechnungszeile 1, nach Betrag']);
  const s2 = shop();
  const inv2 = s2.w.must('create_document', { type: 'invoice', contactId: s2.customer, lines: [{ itemId: s2.itemId, quantityMilli: 3000, fillFromItem: true }], idempotencyKey: 'inv' }).document.id;
  s2.w.must('issue_invoice', { invoiceId: inv2, idempotencyKey: 'iss' });
  s2.w.must('create_credit_note', { fromInvoiceId: inv2, idempotencyKey: 'cn' });
  const full = lineSays(s2);
  assert.deepEqual([full.state, full.creditOf.documentId, full.words.de], ['credit_of_invoice', inv2, 'Gutschrift zur Rechnungszeile 1: es gilt ihr Preis']);
});

test('another currency is shown and never compared; a refusal is named', () => {
  const s = shop();
  const own = s.list('Muster Bau', { contactId: s.customer });
  s.w.must('create_document', { type: 'quote', contactId: s.customer, lines: [{ itemId: s.itemId, quantityMilli: 1000, unitPriceMinor: 3000, description: 'Kabel', taxCode: 'UST81' }], idempotencyKey: 'q' });
  s.price(own, 3000, { currency: 'EUR' });
  assert.deepEqual([lineSays(s).state, lineSays(s).words.de], ['other_currency', 'Die Zeile sagt CHF 30.00, der erfasste Preis ist EUR 30.00']);
  s.set('items.units', 'on');
  s.w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 7, den: 3, idempotencyKey: 'u' });
  s.price(own, 1000);
  const refused = s.w.run('price_explain', { itemId: s.itemId, contactId: s.customer, unit: 'Karton' });
  assert.equal(refused.error, 'unit_conversion_inexact');
  s.w.store.db.prepare("UPDATE document_line SET unit = 'Karton', unit_num = 7, unit_den = 3 WHERE id = ?").run(s.lineOf());
  const line = s.w.must('price_explain', { lineId: s.lineOf() });
  assert.deepEqual([line.line.state, line.line.error, line.steps], ['not_priced', 'unit_conversion_inexact', []]);
});

test('either a line or a question; an unknown line is not found', () => {
  const s = shop();
  assert.equal(s.w.run('price_explain', {}).error, 'invalid_input');
  assert.equal(s.w.run('price_explain', { lineId: 'x', itemId: s.itemId }).error, 'invalid_input');
  assert.equal(s.w.run('price_explain', { lineId: 'x' }).error, 'not_found');
  assert.equal(s.w.run('price_explain', { itemId: 'x' }).error, 'not_found');
  assert.equal(s.w.run('price_explain', { itemId: s.itemId, at: '16.07.2026' }).error, 'invalid_input');
});

test('§H-TENANT: a line, a list and a customer of another book are not there', () => {
  const a = shop();
  const b = shop({ name: 'Zweite Firma GmbH', store: a.w.store, ids: a.w.ids });
  a.price(a.list('Fremde Liste', { contactId: a.customer }), 100);
  a.w.must('create_document', { type: 'quote', contactId: a.customer, lines: [{ itemId: a.itemId, quantityMilli: 1000, fillFromItem: true }], idempotencyKey: 'q' });
  const lineId = a.lineOf();
  assert.equal(a.w.must('price_explain', { lineId }).priceMinor, 100);
  assert.equal(b.w.run('price_explain', { lineId }).error, 'not_found');
  assert.equal(b.w.run('price_explain', { itemId: a.itemId }).error, 'not_found');
  a.w.must('sales_order_create', { contactId: a.customer, lines: [{ itemId: a.itemId, quantityMilli: 1000 }], idempotencyKey: 'o' });
  const orderLine = a.lineOf('so_line');
  assert.equal(a.w.must('price_explain', { lineId: orderLine }).priceMinor, 100);
  assert.deepEqual(b.w.run('price_explain', { lineId: orderLine }), { ok: false, error: 'not_found', lineId: orderLine });
  // A credit that points at an invoice of another book learns nothing about its price.
  const billed = (x, unitPriceMinor) => {
    const id = x.w.must('create_document', { type: 'invoice', contactId: x.customer, lines: [{ itemId: x.itemId, quantityMilli: 1000, unitPriceMinor, description: 'Kabel', taxCode: 'UST81' }], idempotencyKey: x.w.key('inv') }).document.id;
    x.w.must('issue_invoice', { invoiceId: id, idempotencyKey: x.w.key('iss') });
    return id;
  };
  const foreign = billed(a, 777);
  b.w.must('create_credit_note', { fromInvoiceId: billed(b, 777), idempotencyKey: 'cn' });
  const credit = b.lineOf();
  assert.equal(b.w.must('price_explain', { lineId: credit }).line.state, 'credit_of_invoice');
  b.w.store.db.prepare('UPDATE document SET credited_document_id = ? WHERE id = (SELECT document_id FROM document_line WHERE id = ?)').run(foreign, credit);
  assert.equal(b.w.must('price_explain', { lineId: credit }).line.state, 'credit_share');
  // The lists of a customer and of a warehouse, named by the id of another book, and the invoice behind a credit.
  a.set('items.price.site_scope', 'on');
  b.set('items.price.site_scope', 'on');
  const place = a.w.must('warehouse_create', { name: 'Fremdes Lager', code: 'FL', idempotencyKey: 'w' }).warehouse.id;
  a.price(a.list('Fremder Ort', { warehouseId: place }), 200);
  assert.equal(listsOfContact(a.w.ctx, a.customer).length, 1);
  assert.deepEqual(listsOfContact(b.w.ctx, a.customer), []);
  assert.equal(listsOfWarehouse(a.w.ctx, place).length, 1);
  assert.deepEqual(listsOfWarehouse(b.w.ctx, place), []);
  assert.ok(!JSON.stringify(b.w.must('price_explain', { itemId: b.itemId, warehouseId: place })).includes('Fremder Ort'));
  const e = b.w.must('price_explain', { itemId: b.itemId, contactId: a.customer });
  assert.equal(e.priceMinor, 3750);
  assert.ok(!JSON.stringify(e).includes('Fremde Liste'));
});

test('a factor is told exactly, whichever way round it is whole', () => {
  const s = shop();
  s.set('items.units', 'on');
  const own = s.list('Muster Bau', { contactId: s.customer });
  const unit = (name, num, den = 1) => s.w.must('item_unit_set', { itemId: s.itemId, unit: name, num, den, idempotencyKey: s.w.key('u') });
  unit('Karton', 12);
  unit('Rolle', 3, 2);
  unit('Paar', 2, 3);
  s.w.must('update_item', { itemId: s.itemId, patch: { priceGroup: 'KABEL', defaultUnitPriceMinor: 3600 } });
  const words = (q) => s.ask(q).steps.filter((x) => x.kind === 'unit').map((x) => x.words.de);
  assert.deepEqual(words({ unit: 'Karton' }), ['1 Karton = 12 piece: 432.00 pro Karton']);
  assert.deepEqual(words({ unit: 'Rolle' }), ['1 Rolle = 1.5 piece: 54.00 pro Rolle']);
  assert.deepEqual(words({ unit: 'Paar' }), ['3 Paar = 2 piece: 24.00 pro Paar']);
  s.price(own, 3500);
  const stamped = s.w.must('sales_order_create', { contactId: s.customer, lines: [{ itemId: s.itemId, quantityMilli: 1000, unit: 'Karton' }], idempotencyKey: 'o' });
  s.w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 10, den: 1, reason: 'neue Verpackung', idempotencyKey: 'u10' });
  // The factor of a stored line is its stamp, not the one the unit has today.
  const line = s.w.must('price_explain', { lineId: stamped.lines[0].id });
  assert.deepEqual([line.line.state, line.priceMinor, line.steps[1].factor, line.steps[1].words.de], ['same', 42000, { num: 12, den: 1 }, '1 Karton = 12 piece: 420.00 pro Karton']);
});

test('a set price that lost is not called the sum of its parts once a discount is off it', () => {
  const s = shop();
  s.set('items.price.kit_mode', 'sum_discounted');
  const kit = s.w.must('create_item', { name: 'Set', sku: 'S', defaultUnitPriceMinor: 9900, defaultTaxCode: 'UST81', idempotencyKey: 'k' }).item.id;
  s.w.must('item_components_set', { itemId: kit, components: [{ itemId: s.itemId, quantityMilli: 2000 }], idempotencyKey: 'kc' });
  s.w.must('price_lists_set_price', { priceListId: s.list('Muster Bau', { contactId: s.customer }), itemId: kit, priceMinor: 6000, validFrom: '2026-01-01', idempotencyKey: 'p' });
  const lost = () => de(s.w.must('price_explain', { itemId: kit, contactId: s.customer }).notUsed);
  assert.deepEqual(lost(), ['Summe der Teile: 75.00, ein näherer Preis geht vor']);
  s.w.must('update_item', { itemId: kit, patch: { kitDiscountBp: 1000 } });
  assert.deepEqual(lost(), ['Set-Preis: 67.50, ein näherer Preis geht vor']);
});

test('the day of a fill is the book day, also between midnight here and midnight UTC', () => {
  const s = shop();
  const own = s.list('Muster Bau', { contactId: s.customer });
  s.price(own, 3700);
  s.w.must('create_document', { type: 'quote', contactId: s.customer, lines: [{ itemId: s.itemId, quantityMilli: 1000, fillFromItem: true }], idempotencyKey: 'q' });
  const lineId = s.lineOf();
  s.w.store.db.prepare("UPDATE document_line SET filled_from_item_at = '2026-12-31T23:30:00.000Z' WHERE id = ?").run(lineId);
  s.w.store.db.prepare("UPDATE document SET created_at = '2026-12-31T23:30:00.000Z', issue_date = NULL").run();
  s.price(own, 4000, { validFrom: '2027-01-01' });
  const e = s.w.must('price_explain', { lineId });
  assert.deepEqual([e.day, e.dayFrom, e.line.state], ['2027-01-01', 'filled', 'differs']);
  assert.equal(e.line.words.de, 'Auf der Zeile stehen 37.00. Die erfassten Preise ergeben für den 01.01.2027 jetzt 40.00');
  s.w.store.db.prepare("UPDATE document_line SET unit_price_minor = 4000 WHERE id = ?").run(lineId);
  assert.equal(s.w.must('price_explain', { lineId }).line.state, 'changed_after_fill', 'also when the changed price is today\'s');
});

test('which day a line answers for: each day in its turn, and the first one when none agrees', () => {
  const s = shop();
  const own = s.list('Muster Bau', { contactId: s.customer });
  const months = { '2026-02-01': 1200, '2026-03-01': 1300, '2026-04-01': 1400, '2026-05-01': 1500, '2026-06-01': 1600 };
  for (const [validFrom, minor] of Object.entries(months)) s.price(own, minor, { validFrom });
  const db = s.w.store.db;
  s.w.must('create_document', { type: 'quote', contactId: s.customer, lines: [{ itemId: s.itemId, quantityMilli: 1000, unitPriceMinor: 1, description: 'Kabel', taxCode: 'UST81' }], idempotencyKey: 'q' });
  const lineId = s.lineOf();
  db.prepare("UPDATE document_line SET supply_date = '2026-02-10', filled_from_item_at = '2026-04-10T09:00:00.000Z' WHERE id = ?").run(lineId);
  db.prepare("UPDATE document SET supply_date = '2026-03-10', created_at = '2026-05-10T09:00:00.000Z', issue_date = '2026-06-10'").run();
  const at = (minor) => {
    db.prepare('UPDATE document_line SET unit_price_minor = ? WHERE id = ?').run(minor, lineId);
    const e = s.w.must('price_explain', { lineId });
    return [e.day, e.dayFrom, e.line.state];
  };
  assert.deepEqual(at(1200), ['2026-02-10', 'line', 'same']);
  assert.deepEqual(at(1300), ['2026-03-10', 'document_supply', 'same']);
  assert.deepEqual(at(1400), ['2026-04-10', 'filled', 'same']);
  assert.deepEqual(at(1500), ['2026-05-10', 'document', 'same']);
  assert.deepEqual(at(1600), ['2026-06-10', 'document', 'same']);
  assert.deepEqual(at(9999), ['2026-02-10', 'line', 'differs']);

  s.w.must('sales_order_create', { contactId: s.customer, lines: [{ itemId: s.itemId, quantityMilli: 1000 }], idempotencyKey: 'o' });
  const so = s.lineOf('so_line');
  db.prepare("UPDATE so_line SET supply_date = '2026-02-10', created_at = '2026-05-10T09:00:00.000Z' WHERE id = ?").run(so);
  db.prepare("UPDATE sales_order SET supply_date = '2026-03-10', order_date = '2026-04-10'").run();
  const order = (minor) => {
    db.prepare('UPDATE so_line SET unit_price_rappen = ? WHERE id = ?').run(minor, so);
    const e = s.w.must('price_explain', { lineId: so });
    return [e.day, e.line.state];
  };
  assert.deepEqual([1200, 1300, 1400, 1500, 9999].map(order), [['2026-02-10', 'same'], ['2026-03-10', 'same'], ['2026-04-10', 'same'], ['2026-05-10', 'same'], ['2026-02-10', 'differs']]);
});

test('an amount in another currency names it, in the words and as a field', () => {
  const s = shop();
  s.set('items.price.segment_order', 'lowest_price');
  s.price(s.list('Handwerk', { segment: 'Handwerk' }), 3500);
  const gastro = s.list('Gastro', { segment: 'Gastro' });
  s.price(gastro, 3000, { currency: 'EUR' });
  s.price(gastro, 2900, { currency: 'EUR', validFrom: '2026-09-01' });
  const e = s.ask();
  assert.deepEqual([e.priceMinor, e.currency], [3500, 'CHF']);
  assert.deepEqual(e.notUsed.map((x) => [x.reason, x.currency, x.words.de]), [
    ['not_yet', 'EUR', 'Preisliste Gastro: EUR 29.00 pro piece, erfasst ab 01.09.2026'],
    ['other_segment', 'EUR', 'Preisliste Gastro: EUR 30.00, ein anderes Segment der Kundschaft entscheidet'],
    ['more_specific', 'CHF', 'Artikelpreis: 37.50, ein näherer Preis geht vor'],
  ]);
  s.price(s.list('Muster Bau', { contactId: s.customer }), 3400);
  assert.equal(s.ask().notUsed.find((x) => x.name.de === 'Preisliste Gastro').words.de, 'Preisliste Gastro: EUR 30.00, ein näherer Preis geht vor');
  // The same where the EUR list is the one its level would have answered.
  s.w.must('update_contact', { contactId: s.customer, patch: { segments: ['Gastro'] } });
  const alone = s.ask().notUsed.find((x) => x.reason === 'more_specific');
  assert.deepEqual([alone.currency, alone.priceMinor, alone.words.en], ['EUR', 3000, 'Price list Gastro: EUR 30.00, a nearer price applies']);
});

test('a list that states no price is named with the reason in words, and hides no other list', () => {
  const s = shop();
  s.set('items.price.site_scope', 'on');
  s.w.must('update_item', { itemId: s.itemId, patch: { priceGroup: 'KABEL' } });
  const group = (priceListId, extra) => s.w.must('price_lists_set_group_price', { priceListId, priceGroup: 'KABEL', validFrom: '2026-01-01', idempotencyKey: s.w.key('g'), ...extra });
  const warehouseId = s.w.must('warehouse_create', { name: 'Lager Bern', code: 'BE', idempotencyKey: 'w' }).warehouse.id;
  s.price(s.list('Muster Bau', { contactId: s.customer }), 3400);
  group(s.list('Lager Bern', { warehouseId }), { adjustMinor: -200, currency: 'EUR' });
  s.price(s.list('Gastro', { segment: 'Gastro' }), 3600);
  group(s.list('Handwerk', { segment: 'Handwerk' }), { adjustMinor: -100, currency: 'EUR' });
  const why = 'kein Preis für diese Zeile: der Auf- oder Abschlag steht in einer anderen Währung als der Artikelpreis';
  for (const order of ['contact_order', 'lowest_price']) {
    s.set('items.price.segment_order', order);
    const e = s.ask({ warehouseId });
    assert.equal(e.priceMinor, 3400);
    assert.deepEqual(e.notUsed.map((x) => [x.reason, x.source, x.error, x.words.de]), [
      ['no_price', 'segment', 'currency_mismatch', `Preisliste Handwerk: ${why}`],
      ['more_specific', 'segment', undefined, 'Preisliste Gastro: 36.00, ein näherer Preis geht vor'],
      ['no_price', 'site', 'currency_mismatch', `Preisliste Lager Bern: ${why}`],
      ['more_specific', 'item', undefined, 'Artikelpreis: 37.50, ein näherer Preis geht vor'],
    ]);
  }
  // The item itself states none for a third of a piece.
  s.set('items.units', 'on');
  s.w.must('item_unit_set', { itemId: s.itemId, unit: 'Teil', num: 1, den: 7, idempotencyKey: 'u' });
  s.price(s.list('Zweite', { contactId: s.w.must('create_contact', { name: 'Zweite Bau AG', partyRole: 'customer', idempotencyKey: 'c2' }).contact.id }), 700, { unit: 'Teil' });
  const other = s.w.store.db.prepare("SELECT id FROM contact WHERE name = 'Zweite Bau AG'").get().id;
  assert.deepEqual(de(s.w.must('price_explain', { itemId: s.itemId, contactId: other, unit: 'Teil' }).notUsed), ['Artikelpreis: kein Preis für diese Zeile: der Betrag lässt sich nicht genau auf Teil umrechnen']);
});

test('a row for another quantity or another day is told as it is recorded, without a word about there', () => {
  const said = (s, q, list) => de(s.ask(q).notUsed).find((x) => x.startsWith(`Preisliste ${list}`));
  // Two segments, both from 10: the first one of the contact goes first there.
  const s = shop();
  const first = s.list('Eins', { segment: 'Handwerk' });
  const second = s.list('Zwei', { segment: 'Gastro' });
  s.price(first, 3600, { minQtyMilli: 10_000 });
  s.price(second, 3500, { minQtyMilli: 10_000 });
  assert.equal(said(s, {}, 'Eins'), 'Preisliste Eins, ab 10 piece: 36.00 pro piece, für eine grössere Menge erfasst als diese');
  assert.equal(said(s, {}, 'Zwei'), 'Preisliste Zwei, ab 10 piece: 35.00 pro piece, für eine grössere Menge erfasst als diese');
  // The customer's own list starts on the same day.
  s.price(second, 3400, { validFrom: '2026-09-01' });
  s.price(s.list('Eigene', { contactId: s.customer }), 3800, { validFrom: '2026-09-01' });
  assert.match(de(s.ask().notUsed).find((x) => x.includes('34.00')), / erfasst ab 01\.09\.2026$/);

  // A row that ends lets the group row in later: it is named with its first day, nothing more.
  const t = shop();
  t.w.must('update_item', { itemId: t.itemId, patch: { priceGroup: 'KABEL' } });
  const own = t.list('Eigene', { contactId: t.customer });
  const group = (extra) => t.w.must('price_lists_set_group_price', { priceListId: own, priceGroup: 'KABEL', validFrom: '2026-01-01', idempotencyKey: t.w.key('g'), ...extra });
  t.price(own, 3600, { validTo: '2026-08-31' });
  group({ adjustBp: -1000, validFrom: '2026-08-01' });
  assert.equal(said(t, {}, 'Eigene'), 'Preisliste Eigene, Preisgruppe: -10 %, erfasst ab 01.08.2026');
  // In another currency than the item: at that quantity the prices give none.
  const other = t.w.must('create_item', { name: 'Rohr', sku: 'R', unit: 'piece', defaultUnitPriceMinor: 4200, defaultTaxCode: 'UST81', idempotencyKey: 'r' }).item.id;
  t.w.must('update_item', { itemId: other, patch: { priceGroup: 'ROHR' } });
  group({ priceGroup: 'ROHR', adjustMinor: -100, currency: 'EUR', minQtyMilli: 5000 });
  assert.deepEqual(t.w.must('price_explain', { itemId: other, contactId: t.customer }).notUsed.map((x) => [x.reason, x.minQtyMilli, x.words.de])[0],
    ['quantity', 5000, 'Preisliste Eigene, Preisgruppe, ab 5 piece: EUR -1.00, für eine grössere Menge erfasst als diese']);
});

test('a break in pieces beside a line in boxes; a future row in another unit is told by its unit, one in the item\'s own by its day', () => {
  const s = shop();
  s.set('items.units', 'on');
  s.w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
  s.w.must('update_item', { itemId: s.itemId, patch: { priceGroup: 'KABEL' } });
  const own = s.list('Eigene', { contactId: s.customer });
  s.price(own, 3500, { minQtyMilli: 50_000 });
  s.price(own, 41000, { unit: 'Karton', minQtyMilli: 6000, validFrom: '2026-09-01' });
  s.w.must('price_lists_set_group_price', { priceListId: own, priceGroup: 'KABEL', priceMinor: 1500, unit: 'piece', validFrom: '2026-10-01', idempotencyKey: 'g' });
  const rows = (q) => s.ask(q).notUsed.filter((x) => x.priceRowId !== undefined).map((x) => [x.reason, x.minQtyMilli]);
  assert.deepEqual(rows({ unit: 'Karton' }), [['quantity', 50_000], ['not_yet', 6000], ['not_yet', undefined]]);
  assert.deepEqual(rows({}), [['quantity', 50_000], ['other_unit', 6000], ['not_yet', undefined]]);
  assert.deepEqual([4000, 5000].map((quantityMilli) => s.ask({ unit: 'Karton', quantityMilli }).source), ['base', 'contact']);
  // A stamp from before the factor changed never takes the price of the new box.
  const line = s.w.must('sales_order_create', { contactId: s.customer, lines: [{ itemId: s.itemId, quantityMilli: 1000, unit: 'Karton' }], idempotencyKey: 'o' }).lines[0].id;
  s.w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 10, den: 1, reason: 'neue Verpackung', idempotencyKey: 'u10' });
  const told = () => s.w.must('price_explain', { lineId: line });
  assert.equal(told().notUsed.find((x) => x.minQtyMilli === 6000).words.de, 'Preisliste Eigene, ab 6 Karton: 410.00 pro Karton, erfasst ab 01.09.2026');
  s.price(own, 40000, { unit: 'Karton' });
  assert.deepEqual([told().line.state, told().line.error, told().line.words.de], ['not_priced', 'unit_factor_changed', 'Die erfassten Preise ergeben für diese Zeile jetzt keinen Preis: der Faktor der Einheit Karton ist heute ein anderer']);
});

test('what refuses is told as what it is: a part of a set, a warehouse list only while site prices are on, the sales price of a return', () => {
  const s = shop();
  s.set('items.units', 'on');
  s.w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 7, den: 1, idempotencyKey: 'u' });
  const warehouseId = s.w.must('warehouse_create', { name: 'Lager Bern', code: 'BE', idempotencyKey: 'w' }).warehouse.id;
  s.set('items.price.site_scope', 'on');
  // Per piece neither the warehouse price nor the item price comes out even; the customer's own price does.
  s.price(s.list('Lager Bern', { warehouseId }), 4201, { unit: 'Karton' });
  s.w.must('update_item', { itemId: s.itemId, patch: { defaultUnitPriceMinor: 4201, unitPrice: 'Karton', priceGroup: 'KABEL' } });
  s.w.must('price_lists_set_group_price', { priceListId: s.w.store.db.prepare('SELECT id FROM price_list').get().id, priceGroup: 'KABEL', adjustBp: -1000, validFrom: '2026-01-01', idempotencyKey: 'g' });
  s.price(s.list('Eigene', { contactId: s.customer }), 3000);
  const told = () => s.ask({ warehouseId }).notUsed.map((x) => [x.reason, x.source, x.words.de]);
  const inexact = 'kein Preis für diese Zeile: der Betrag lässt sich nicht genau auf piece umrechnen';
  assert.deepEqual(told(), [['no_price', 'site', `Preisliste Lager Bern: ${inexact}`], ['no_price', 'item', `Artikelpreis: ${inexact}`]]);
  s.set('items.price.site_scope', 'off');
  assert.deepEqual(told(), [['no_price', 'item', `Artikelpreis: ${inexact}`]], 'a list that is not read is not explained');

  // The part is priced per box of 7: per piece it does not come out even, and the set has none.
  s.set('items.price.kit_mode', 'sum');
  const kit = s.w.must('create_item', { name: 'Set', sku: 'S', defaultUnitPriceMinor: 9900, defaultTaxCode: 'UST81', idempotencyKey: 'k' }).item.id;
  s.w.must('item_components_set', { itemId: kit, components: [{ itemId: s.itemId, quantityMilli: 1000 }], idempotencyKey: 'kc' });
  s.w.must('create_document', { type: 'quote', contactId: s.customer, lines: [{ itemId: kit, quantityMilli: 1000, unitPriceMinor: 5000, description: 'Set', taxCode: 'UST81' }], idempotencyKey: 'q' });
  const line = s.w.must('price_explain', { lineId: s.lineOf() }).line;
  assert.deepEqual([line.state, line.error, line.words.de], ['not_priced', 'unit_conversion_inexact', 'Die erfassten Preise ergeben für diese Zeile jetzt keinen Preis: der Preis eines Teils lässt sich nicht genau auf seine Lagereinheit umrechnen']);
  s.w.store.db.prepare("UPDATE item SET currency = 'EUR' WHERE id = ?").run(s.itemId);
  assert.match(s.w.must('price_explain', { lineId: s.lineOf() }).line.words.de, /: ein Teil des Sets hat einen Preis in einer anderen Währung$/);

  const t = shop();
  t.set('items.price.credit', 'own');
  t.w.must('update_item', { itemId: t.itemId, patch: { creditPriceMinor: 3000, priceGroup: 'KABEL' } });
  t.w.must('price_lists_set_group_price', { priceListId: t.list('Eigene', { contactId: t.customer }), priceGroup: 'KABEL', adjustMinor: -100, currency: 'EUR', validFrom: '2026-01-01', idempotencyKey: 'g' });
  assert.deepEqual(de(t.ask({ forCredit: true }).notUsed), ['Verkaufspreis: kein Preis für diese Zeile: der Auf- oder Abschlag steht in einer anderen Währung als der Artikelpreis']);
});

test('a refusal names the unit that fails, which need not be the one of the line', () => {
  const s = shop();
  s.set('items.units', 'on');
  s.w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
  // 100.00 per box, a line in boxes: only the percent, worked out per piece, does not come out even.
  s.w.must('update_item', { itemId: s.itemId, patch: { defaultUnitPriceMinor: 10_000, unitPrice: 'Karton', priceGroup: 'KABEL' } });
  s.w.must('price_lists_set_group_price', { priceListId: s.list('Gastro', { segment: 'Gastro' }), priceGroup: 'KABEL', adjustBp: -1000, validFrom: '2026-01-01', idempotencyKey: 'g' });
  s.w.must('create_document', { type: 'quote', contactId: s.customer, lines: [{ itemId: s.itemId, quantityMilli: 1000, unitPriceMinor: 9000, unit: 'Karton', description: 'Kabel', taxCode: 'UST81' }], idempotencyKey: 'q' });
  assert.equal(lineSays(s).words.de, 'Die erfassten Preise ergeben für diese Zeile jetzt keinen Preis: der Betrag lässt sich nicht genau auf piece umrechnen');
  // The same list beside a segment that wins, and beside the customer's own list.
  s.price(s.list('Handwerk', { segment: 'Handwerk' }), 9500, { unit: 'Karton' });
  const gastro = () => s.ask({ unit: 'Karton' }).notUsed.find((x) => x.name.de === 'Preisliste Gastro');
  const words = 'Preisliste Gastro: kein Preis für diese Zeile: der Betrag lässt sich nicht genau auf piece umrechnen';
  assert.deepEqual([gastro().reason, gastro().words.de], ['no_price', words]);
  s.price(s.list('Eigene', { contactId: s.customer }), 9400, { unit: 'Karton' });
  assert.equal(gastro().words.de, words);
});

test('a line says where its price came from only as far as TILL knows: a new price taken later, a row it was priced by', () => {
  const s = shop();
  s.set('items.units', 'on');
  const own = s.list('Eigene', { contactId: s.customer });
  s.price(own, 3700);
  s.w.must('sales_order_create', { contactId: s.customer, lines: [{ itemId: s.itemId, quantityMilli: 1000 }], idempotencyKey: 'o' });
  s.price(own, 4000);
  // The order line knows its price row, a document line keeps the day of its first fill when a new price is taken:
  // the sentence claims neither a missing origin nor a day.
  assert.equal(lineSays(s, 'so_line').words.de, 'Auf der Zeile stehen 37.00. Die erfassten Preise ergeben für den 16.07.2026 jetzt 40.00');
  assert.equal(lineSays(s, 'so_line').words.en, 'The line says 37.00. The recorded prices now give 40.00 for 16.07.2026');
  for (const state of LINE_STATES) assert.ok(!/record|now|since/.test(state), state);
});

test('every refusal of the resolver has its own sentence, in both languages', () => {
  const s = shop();
  s.set('items.units', 'on');
  s.set('items.units_by_company', 'on');
  s.w.must('unit_conversion_set', { fromUnit: 'Harass', toUnit: 'piece', num: 20, den: 1, idempotencyKey: 'uc' });
  s.w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 7, den: 1, idempotencyKey: 'u' });
  const line = (extra) => { s.w.must('create_document', { type: 'quote', contactId: s.customer, lines: [{ itemId: s.itemId, quantityMilli: 1000, unitPriceMinor: 1, description: 'Kabel', taxCode: 'UST81', ...extra }], idempotencyKey: s.w.key('q') }); return s.lineOf(); };
  const why = (lineId) => { const l = s.w.must('price_explain', { lineId }).line; return [l.error, l.words.en.split(': ')[1], l.words.de.split(': ')[1]]; };
  const plain = line({});
  const boxed = line({ unit: 'Karton' });

  s.w.must('update_item', { itemId: s.itemId, patch: { defaultUnitPriceMinor: 4201, unitPrice: 'Karton' } });
  assert.deepEqual(why(plain), ['unit_conversion_inexact', 'the amount cannot be converted exactly to piece', 'der Betrag lässt sich nicht genau auf piece umrechnen']);
  s.w.must('update_item', { itemId: s.itemId, patch: { unitPrice: 'Harass' } });
  s.set('items.units_by_company', 'off');
  assert.deepEqual(why(plain), ['unit_factor_invalid', 'there is no factor for the unit Harass', 'für die Einheit Harass gibt es keinen Faktor']);
  s.w.must('update_item', { itemId: s.itemId, patch: { unitPrice: null, priceGroup: 'KABEL', defaultUnitPriceMinor: 100 } });
  s.w.must('price_lists_set_group_price', { priceListId: s.list('Eigene', { contactId: s.customer }), priceGroup: 'KABEL', adjustMinor: -500, validFrom: '2026-01-01', idempotencyKey: 'g' });
  assert.deepEqual(why(plain), ['invalid_price', 'no valid price is left', 'es bleibt kein gültiger Preis']);
  s.set('items.units', 'off');
  assert.deepEqual(why(boxed), ['setting_off', 'units are switched off', 'Einheiten sind ausgeschaltet']);
});

test('group rows beside an own row: each with its break or its first day', () => {
  const s = shop();
  s.w.must('update_item', { itemId: s.itemId, patch: { priceGroup: 'KABEL' } });
  const own = s.list('Muster Bau', { contactId: s.customer });
  const group = (extra) => s.w.must('price_lists_set_group_price', { priceListId: own, priceGroup: 'KABEL', validFrom: '2026-01-01', idempotencyKey: s.w.key('g'), ...extra });
  s.price(own, 3500, { minQtyMilli: 5000 });
  group({ adjustBp: -2000, minQtyMilli: 10_000 });
  group({ adjustBp: -500, minQtyMilli: 3000 });
  assert.deepEqual(de(s.ask().notUsed).filter((x) => x.includes('Muster')), ['Preisliste Muster Bau, ab 5 piece: 35.00 pro piece, für eine grössere Menge erfasst als diese', 'Preisliste Muster Bau, Preisgruppe, ab 3 piece: -5 %, für eine grössere Menge erfasst als diese', 'Preisliste Muster Bau, Preisgruppe, ab 10 piece: -20 %, für eine grössere Menge erfasst als diese']);
  assert.deepEqual([3000, 10_000].map((quantityMilli) => s.ask({ quantityMilli }).priceMinor), [3563, 3500]);
  s.price(own, 3400, { validFrom: '2026-09-01' });
  s.price(own, 3300, { validFrom: '2026-10-01' });
  group({ adjustBp: -700, validFrom: '2026-09-01' });
  group({ adjustBp: -600, validFrom: '2026-08-01' });
  assert.deepEqual(de(s.ask().notUsed).filter((x) => x.includes('erfasst ab')), ['Preisliste Muster Bau: 34.00 pro piece, erfasst ab 01.09.2026', 'Preisliste Muster Bau, Preisgruppe: -6 %, erfasst ab 01.08.2026']);
});

test('the ends of a row, the lists of the warehouse, and a segment list that was never asked', () => {
  const s = shop();
  s.set('items.price.site_scope', 'on');
  const warehouseId = s.w.must('warehouse_create', { name: 'Lager Bern', code: 'BE', idempotencyKey: 'w' }).warehouse.id;
  const site = s.list('Lager Bern', { warehouseId });
  s.price(site, 3300, { minQtyMilli: 5000 });
  s.price(site, 3200, { minQtyMilli: 2000, validTo: TODAY });
  assert.deepEqual(de(s.ask({ warehouseId }).notUsed).sort(), ['Preisliste Lager Bern, ab 2 piece: 32.00 pro piece, für eine grössere Menge erfasst als diese', 'Preisliste Lager Bern, ab 5 piece: 33.00 pro piece, für eine grössere Menge erfasst als diese']);
  s.price(site, 3600);
  assert.deepEqual(de(s.ask({ warehouseId }).notUsed).slice(-1), ['Artikelpreis: 37.50, ein näherer Preis geht vor']);
  s.price(s.list('Handwerk', { segment: 'Handwerk' }), 3500);
  s.price(s.list('Gastro', { segment: 'Gastro' }), 3000, { minQtyMilli: 9000 });
  const e = s.ask({ warehouseId });
  assert.deepEqual(de(e.notUsed), ['Preisliste Lager Bern: 36.00, ein näherer Preis geht vor', 'Artikelpreis: 37.50, ein näherer Preis geht vor']);
  // A waiting row whose last day is over is no news.
  s.set('items.price.approval', 'by_other');
  s.price(s.list('Muster Bau', { contactId: s.customer }), 1000, { validFrom: '2026-01-01', validTo: '2026-02-28' });
  assert.ok(!s.ask().notUsed.some((x) => x.reason === 'waiting'));
});

test('a group row that names the item\'s own stock unit prices it, and with units off it says why it does not', () => {
  const s = shop();
  s.set('items.units', 'on');
  s.w.must('update_item', { itemId: s.itemId, patch: { priceGroup: 'KABEL' } });
  s.w.must('price_lists_set_group_price', { priceListId: s.list('Muster Bau', { contactId: s.customer }), priceGroup: 'KABEL', priceMinor: 1500, unit: 'piece', validFrom: '2026-01-01', idempotencyKey: 'g' });
  const e = s.ask();
  assert.deepEqual([e.priceMinor, e.source, e.steps.at(-1).afterMinor], [1500, 'contact', 1500]);
  s.set('items.units', 'off');
  const off = s.ask();
  assert.equal(off.priceMinor, 3750);
  assert.deepEqual([off.notUsed[0].reason, off.notUsed[0].words.de], ['unit_not_read', 'Preisliste Muster Bau, Preisgruppe: 15.00 pro piece, nennt eine Einheit, und Einheiten sind ausgeschaltet']);
});

test('a draft line without a price says so, with an item, with a free item and without any; typed 0.00 is a price', () => {
  const s = shop();
  const free = s.w.must('create_item', { name: 'Muster gratis', sku: 'GRATIS', unit: 'piece', kind: 'product', defaultUnitPriceMinor: 0, defaultTaxCode: 'UST81', idempotencyKey: 'free' }).item.id;
  const documentId = s.w.must('create_document', { type: 'invoice', contactId: s.customer, lines: [{ itemId: s.itemId, fillFromItem: true, quantityMilli: 1000 }], idempotencyKey: 'd' }).document.id;
  const add = (line) => s.w.must('document_edit', { documentId, ops: [{ op: 'line_add', line }] });
  add({ itemId: s.itemId, quantityMilli: 1000 });
  add({ itemId: free, quantityMilli: 1000 });
  add({ description: 'Beratung', quantityMilli: 1000 });
  add({ itemId: free, quantityMilli: 1000, unitPriceMinor: 0 });
  const said = s.w.must('get_document', { documentId }).lines.map((l) => s.w.must('price_explain', { lineId: l.id }));
  assert.deepEqual(said.map((e) => e.line.state), ['same', 'no_price_yet', 'no_price_yet', 'no_price_yet', 'same']);
  assert.deepEqual([said[1].line.words, said[1].steps, said[1].priceMinor], [{ en: 'This line has no price yet', de: 'Diese Zeile hat noch keinen Preis' }, [], undefined]);
});

test('a price the draft calculated again on a later day agrees with the prices of that day, in every way it gets there', () => {
  const s = shop();
  let now = Date.parse('2026-07-16T08:00:00.000Z');
  s.w.ctx.clock = { now: () => new Date(now).toISOString() };
  const list = s.list('Muster Bau', { contactId: s.customer });
  const documentId = s.w.must('create_document', { type: 'invoice', contactId: s.customer, lines: [{ itemId: s.itemId, fillFromItem: true, quantityMilli: 1000 }], idempotencyKey: 'd' }).document.id;
  const line = (i = 0) => s.w.must('get_document', { documentId }).lines[i];
  const says = (i = 0) => { const e = s.w.must('price_explain', { lineId: line(i).id }); return [e.line.unitPriceMinor, e.line.state, e.day, e.dayFrom]; };
  const edit = (ops) => { now += 120_000; return s.w.must('document_edit', { documentId, ops }); };
  const setLine = (fields) => edit([{ op: 'line_set', lineId: line().id, fields }]);
  const undo = () => s.w.must('document_undo', { documentId, revisionId: s.w.must('document_history', { documentId }).undoable, idempotencyKey: s.w.key('u') });
  assert.deepEqual(says(), [3750, 'same', '2026-07-16', 'filled']);
  s.price(list, 3500, { validFrom: '2026-07-20' });
  now = Date.parse('2026-07-22T08:00:00.000Z');
  assert.deepEqual(says(), [3750, 'same', '2026-07-16', 'filled'], 'nobody asked again');
  setLine({ quantityMilli: 2000 });
  assert.deepEqual(says(), [3500, 'same', '2026-07-22', 'calculated']);
  undo();
  assert.deepEqual(says(), [3750, 'same', '2026-07-16', 'filled'], 'the price from before, on its day');
  setLine({ quantityMilli: 3000 });
  edit([{ op: 'line_add', line: { itemId: s.itemId, quantityMilli: 1000, price: 'calculated', taxCode: 'UST81' } }]);
  assert.deepEqual(says(1), [3500, 'same', '2026-07-22', 'calculated']);
  // The list moves on; the lines were calculated before it did.
  s.price(list, 3400, { validFrom: '2026-07-25' });
  now = Date.parse('2026-07-28T08:00:00.000Z');
  assert.deepEqual([says(), says(1)], [[3500, 'same', '2026-07-22', 'calculated'], [3500, 'same', '2026-07-22', 'calculated']]);
  s.w.must('issue_invoice', { invoiceId: documentId, idempotencyKey: 'x' });
  assert.deepEqual(says(), [3500, 'same', '2026-07-22', 'calculated'], 'issued on another day, the price is still the one of its day');
});

test('the day of a price asked again with the same answer counts, taking back asks none, and an unreadable history breaks nothing', () => {
  const s = shop();
  let now = Date.parse('2026-07-16T08:00:00.000Z');
  s.w.ctx.clock = { now: () => new Date(now).toISOString() };
  const list = s.list('Muster Bau', { contactId: s.customer });
  s.price(list, 3000, { minQtyMilli: 10_000 });
  s.price(list, 3750, { minQtyMilli: 10_000, validFrom: '2026-07-20' });
  const documentId = s.w.must('create_document', { type: 'invoice', contactId: s.customer, lines: [{ itemId: s.itemId, fillFromItem: true, quantityMilli: 1000 }], idempotencyKey: 'd' }).document.id;
  const says = () => { const e = s.w.must('price_explain', { lineId: s.lineOf() }); return [e.line.unitPriceMinor, e.line.state, e.day, e.dayFrom]; };
  now = Date.parse('2026-07-22T08:00:00.000Z');
  s.w.must('document_edit', { documentId, ops: [{ op: 'line_set', lineId: s.lineOf(), fields: { quantityMilli: 10_000 } }] });
  assert.deepEqual(says(), [3750, 'same', '2026-07-22', 'calculated'], 'the price is the same figure, the break is not');
  now = Date.parse('2026-07-28T08:00:00.000Z');
  s.w.must('document_undo', { documentId, revisionId: s.w.must('document_history', { documentId }).undoable, idempotencyKey: 'u' });
  const back = says();
  assert.deepEqual([back[0], back[1]], [3750, 'same']);
  assert.notEqual(back[2], '2026-07-28', 'nobody asked for a price that day');
  s.w.store.db.prepare("UPDATE document_revision SET changes_json = '[\"x\", 1, null]'").run();
  assert.deepEqual(says(), [3750, 'same', '2026-07-16', 'filled']);
});

test('a typed price on a later day is not said to be calculated', () => {
  const s = shop();
  let now = Date.parse('2026-07-16T08:00:00.000Z');
  s.w.ctx.clock = { now: () => new Date(now).toISOString() };
  s.price(s.list('Muster Bau', { contactId: s.customer }), 3500, { validFrom: '2026-07-20' });
  const documentId = s.w.must('create_document', { type: 'invoice', contactId: s.customer, lines: [{ itemId: s.itemId, fillFromItem: true, quantityMilli: 1000 }], idempotencyKey: 'd' }).document.id;
  now = Date.parse('2026-07-22T08:00:00.000Z');
  s.w.must('document_edit', { documentId, ops: [{ op: 'line_set', lineId: s.lineOf(), fields: { unitPriceMinor: 3500 } }] });
  const e = s.w.must('price_explain', { lineId: s.lineOf() });
  assert.deepEqual([e.line.state, e.day, e.dayFrom], ['changed_after_fill', '2026-07-16', 'filled']);
});

test('rights: a question needs read_master_data, a line read_sales as well, before it is looked up', () => {
  /** The same book, asked by a seat that holds exactly these rights (define_role, invite_member, set_role). */
  const seatedAs = (capabilities, tag) => {
    const deps = freshDeps();
    deps.actor = 'studio';
    const { workspaceId } = mintWorkspace(deps, 'Muster Handel GmbH', `pe-${tag}`);
    const own = (verb, input) => {
      const r = getAction(verb).run(deps, { workspaceId, ...input });
      assert.ok(r.ok, `${verb}: ${JSON.stringify(r)}`);
      return r;
    };
    const itemId = own('create_item', { name: 'Kabel', defaultUnitPriceMinor: 3750, idempotencyKey: 'i' }).item.id;
    const order = own('sales_order_create', { lines: [{ itemId, quantityMilli: 1000 }], idempotencyKey: 'o' });
    const role = own('define_role', { name: `Rolle ${tag}`, capabilities, idempotencyKey: 'r' });
    own('invite_member', { email: `${tag}@muster.example`, role: role.roleId, idempotencyKey: 'm' });
    const seat = own('list_members', {}).members.find((m) => m.actorId === 'agent');
    own('set_role', { memberId: seat.memberId, role: role.roleId });
    const ask = (input) => getAction('price_explain').run({ ...deps, actor: 'agent' }, { workspaceId, ...input });
    return { question: ask({ itemId }), line: ask({ lineId: order.lines[0].id }), unknown: ask({ lineId: 'unknown' }) };
  };
  const master = seatedAs(['read_master_data'], 'stamm');
  assert.equal(master.question.ok, true);
  assert.deepEqual([master.line.error, master.line.capability], ['permission_denied', 'read_sales']);
  assert.equal(master.unknown.error, 'permission_denied', 'no hint whether the line exists');
  const sales = seatedAs(['read_sales'], 'verkauf');
  assert.deepEqual([sales.question.error, sales.line.error], ['permission_denied', 'permission_denied']);
  const two = seatedAs(['read_master_data', 'read_sales'], 'beide');
  assert.deepEqual([two.question.ok, two.line.ok, two.unknown.error], [true, true, 'not_found']);
});

test('one calculator: the module asks the resolver and holds no price arithmetic; without the option the resolver answers no trail', async () => {
  const source = readFileSync(fileURLToPath(new URL('../../src/core/sales/priceExplain.ts', import.meta.url)), 'utf8');
  for (const word of ['applyBp', 'convertUnitPrice', 'default_unit_price_minor', 'credit_price_minor', 'INSERT', 'UPDATE ', 'DELETE ']) assert.ok(!source.includes(word), word);
  const { resolvePriceDetailed } = await import('../../dist/core/sales/priceLists.js');
  const s = shop();
  assert.equal(Object.hasOwn(resolvePriceDetailed(s.w.ctx, { itemId: s.itemId }), 'trail'), false);
  assert.equal(new Set(LINE_STATES).size + new Set(NOT_USED_REASONS).size, 22);
});
