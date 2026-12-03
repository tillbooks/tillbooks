/**
 * D235 W1, C01 US-C01.7 (row prod-line): items on a deal (item, text, quantity, price, VAT code, the quote line
 * whitelist) make its value (their net sum) and seed its quote with their own VAT codes; without lines the typed
 * value stays, as today. A bad line answers `invalid_input` naming the field; a closed deal refuses `deal_closed`.
 * Synthetic data only (invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { createItem } from '../../dist/core/sales/index.js';

const LINES = [
  { description: 'Ladenbau Filiale Bern', quantityMilli: 1000, unitPriceMinor: 400000, taxCode: 'UST81' },
  { description: 'Fachliteratur', quantityMilli: 2500, unitPriceMinor: 2000, taxCode: 'UST26' },
];

test('lines make the value and travel with the deal; no lines keep the typed value', () => {
  const w = book();
  const d = w.must('deals_create', { contactId: w.contactId, title: 'Filiale Bern', lines: LINES, idempotencyKey: w.key('dc') });
  assert.equal(d.deal.valueMinor, 405000);
  assert.deepEqual(d.deal.lines.map((l) => [l.position, l.quantityMilli, l.unitPriceMinor, l.taxCode, l.netMinor]), [
    [1, 1000, 400000, 'UST81', 400000],
    [2, 2500, 2000, 'UST26', 5000],
  ]);
  const plain = w.must('deals_create', { contactId: w.contactId, title: 'Ohne Positionen', valueMinor: 90000, idempotencyKey: w.key('dc') });
  assert.equal(plain.deal.valueMinor, 90000);
  assert.deepEqual(plain.deal.lines, []);
  assert.equal(w.run('deals_create', { contactId: w.contactId, title: 'Weder noch', idempotencyKey: w.key('dc') }).error, 'invalid_input');
});

test('an update replaces the lines and the value follows; [] removes them and the value stays', () => {
  const w = book();
  const d = w.must('deals_create', { contactId: w.contactId, title: 'Filiale Bern', lines: LINES, idempotencyKey: w.key('dc') });
  const u = w.must('deals_update', { dealId: d.dealId, patch: { lines: [{ description: 'Beratung', quantityMilli: 3000, unitPriceMinor: 15000, taxCode: 'UST81' }] }, idempotencyKey: w.key('du') });
  assert.equal(u.deal.valueMinor, 45000);
  assert.equal(u.deal.valueBaseMinor, 45000, 'the FX trio re-freezes with the value');
  assert.equal(u.deal.lines.length, 1);
  assert.equal(w.run('deals_update', { dealId: d.dealId, patch: { lines: LINES, valueMinor: 1 }, idempotencyKey: w.key('du') }).error, 'invalid_input');
  const cleared = w.must('deals_update', { dealId: d.dealId, patch: { lines: [] }, idempotencyKey: w.key('du') });
  assert.equal(cleared.deal.valueMinor, 45000);
  assert.deepEqual(cleared.deal.lines, []);
});

test('a bad line is refused by its field; an item fills its own price and VAT code', () => {
  const w = book();
  for (const [line, field] of [
    [{ quantityMilli: 1000, unitPriceMinor: 100 }, 'lines[0].description'],
    [{ description: 'x', quantityMilli: 0, unitPriceMinor: 100 }, 'lines[0].quantityMilli'],
    [{ description: 'x', unitPriceMinor: -1 }, 'lines[0].unitPriceMinor'],
    [{ description: 'x', unitPriceMinor: 100, taxCode: 'NOPE' }, 'lines[0].taxCode'],
    [{ itemId: 'item_other', unitPriceMinor: 100 }, 'lines[0].itemId'],
  ]) {
    const r = w.run('deals_create', { contactId: w.contactId, title: 'T', lines: [line], idempotencyKey: w.key('dc') });
    assert.equal(r.error, 'invalid_input', field);
    assert.equal(r.field, field);
  }
  const item = createItem(w.ctx, { name: 'Holzregal', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const d = w.must('deals_create', { contactId: w.contactId, title: 'Regale', lines: [{ itemId: item.item.id, quantityMilli: 4000 }], idempotencyKey: w.key('dc') });
  assert.deepEqual([d.deal.valueMinor, d.deal.lines[0].unitPriceMinor, d.deal.lines[0].taxCode], [20000, 5000, 'UST81']);
});

test('the quote is seeded with the lines, each with its own VAT code', () => {
  const w = book();
  const d = w.must('deals_create', { contactId: w.contactId, title: 'Filiale Bern', lines: LINES, idempotencyKey: w.key('dc') });
  const q = w.must('deals_to_quote', { dealId: d.dealId, idempotencyKey: w.key('dq') });
  const lines = w.store.db
    .prepare('SELECT description, quantity_milli, unit_price_minor, tax_code FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(w.workspaceId, q.quoteId)
    .map((l) => ({ ...l }));
  assert.deepEqual(lines, [
    { description: 'Ladenbau Filiale Bern', quantity_milli: 1000, unit_price_minor: 400000, tax_code: 'UST81' },
    { description: 'Fachliteratur', quantity_milli: 2500, unit_price_minor: 2000, tax_code: 'UST26' },
  ]);
});

test('a closed deal refuses a lines patch with deal_closed', () => {
  const w = book();
  const d = w.must('deals_create', { contactId: w.contactId, title: 'Filiale Bern', lines: LINES, idempotencyKey: w.key('dc') });
  w.must('deals_mark', { dealId: d.dealId, status: 'won', idempotencyKey: w.key('dm') });
  assert.equal(w.run('deals_update', { dealId: d.dealId, patch: { lines: [] }, idempotencyKey: w.key('du') }).error, 'deal_closed');
});
