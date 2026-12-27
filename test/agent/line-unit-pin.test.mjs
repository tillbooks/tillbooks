// @ts-nocheck
/**
 * D315 critic of 22.12.2026 (M2, the sweep): what an approval shows of a line includes its unit and whether it has a
 * price. The same number and the same price in another unit is another document. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { pinFor } from '../../dist/core/agent/vorschlagPin.js';

const BOX = { unit: 'box', unitNum: 12, unitDen: 1 };

function world() {
  const w = book();
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 's' });
  const itemId = w.must('create_item', { name: 'Mineral', unit: 'piece', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  return { w, itemId };
}
const set = (w, documentId, lineId, fields) => w.must('document_edit', { documentId, ops: [{ op: 'line_set', lineId, fields }] });

test('an invoice and a quote: another unit, another factor and a price stated as 0 make the approval ask again', () => {
  for (const [type, verb, key] of [['invoice', 'issue_invoice', 'invoiceId'], ['quote', 'quotes_send', 'quoteId']]) {
    const { w, itemId } = world();
    const d = w.must('create_document', { type, contactId: w.contactId, lines: [{ itemId, ...BOX, quantityMilli: 2000, unitPriceMinor: 1100 }, { description: 'Reise', priceOpen: true, taxCode: 'UST81' }], idempotencyKey: 'd' });
    const pin = () => pinFor(w.ctx, verb, { [key]: d.document.id }).digest;
    const shown = pin();
    set(w, d.document.id, d.lines[0].id, { unit: 'piece' });
    const pieces = pin();
    assert.notEqual(pieces, shown, `${type}: 2 pieces`);
    set(w, d.document.id, d.lines[0].id, { ...BOX, unitPriceMinor: 1100 });
    assert.equal(pin(), shown, `${type}: back is the same document`);
    set(w, d.document.id, d.lines[1].id, { unitPriceMinor: 0 });
    assert.notEqual(pin(), shown, `${type}: a price stated`);
  }
});

test('an order: another unit of a line makes the approval ask again', () => {
  const { w, itemId } = world();
  const id = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId, description: 'Mineral', ...BOX, quantityMilli: 2000, unitPriceMinor: 1100, taxCode: 'UST81' }], idempotencyKey: 'o' }).salesOrder.id;
  const pin = () => pinFor(w.ctx, 'sales_order_hold', { salesOrderId: id }).digest;
  const shown = pin();
  w.store.db.prepare('UPDATE so_line SET unit_num = 10 WHERE sales_order_id = ?').run(id);
  assert.notEqual(pin(), shown, 'the factor');
  w.store.db.prepare("UPDATE so_line SET unit_num = NULL, unit_den = NULL, stamp_unit = 'piece' WHERE sales_order_id = ?").run(id);
  assert.notEqual(pin(), shown, 'the unit');
});
