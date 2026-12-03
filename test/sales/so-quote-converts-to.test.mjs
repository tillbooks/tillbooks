/**
 * D235, D03 US-D03.16 (row use-two-orders): the workspace setting `sales_orders.quote_converts_to` names what the ONE
 * "In Auftrag umwandeln" on an accepted quote makes. `sales_order` (default) is the D03 order, `document_order` the
 * A10 order document. Every value sets and reads back, anything else is refused, and both MCP verbs keep their
 * meaning whatever the setting says. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { settingDef } from '../../dist/core/settings/registry.js';
import { book } from './so-w0-support.mjs';

const KEY = 'sales_orders.quote_converts_to';

test('the setting: two values, the D03 order by default, both locales, not a money key', () => {
  const d = settingDef(KEY);
  assert.ok(d !== undefined);
  assert.deepEqual(d.schema, { type: 'enum', values: ['sales_order', 'document_order'] });
  assert.equal(d.default, 'sales_order');
  assert.notEqual(d.moneyPath, true);
  assert.ok(d.label.en && d.label['de-CH'] && d.description.en && d.description['de-CH']);
});

test('every value sets and reads back; an unknown value is refused', () => {
  const w = book();
  assert.equal(w.must('settings_get', { key: KEY }).setting.value, 'sales_order');
  for (const value of ['document_order', 'sales_order']) {
    w.must('settings_set', { key: KEY, value, idempotencyKey: w.key('set') });
    assert.equal(w.must('settings_get', { key: KEY }).setting.value, value);
  }
  assert.equal(w.run('settings_set', { key: KEY, value: 'invoice', idempotencyKey: w.key('set') }).ok, false);
});

/** An accepted quote of one free-text line with a VAT code. */
function acceptedQuote(w) {
  const q = w.must('quotes_create', {
    contactId: w.contactId,
    lines: [{ description: 'Beratung', unitPriceMinor: 40000, taxCode: 'UST81' }],
    idempotencyKey: w.key('q'),
  });
  w.must('quotes_send', { quoteId: q.document.id, idempotencyKey: w.key('qs') });
  w.must('quotes_accept', { quoteId: q.document.id, idempotencyKey: w.key('qa') });
  return q.document.id;
}

test('over MCP both verbs keep their meaning under either value (U2)', () => {
  const w = book();
  w.must('settings_set', { key: KEY, value: 'document_order', idempotencyKey: w.key('set') });
  const so = w.must('sales_order_from_quote', { quoteId: acceptedQuote(w), idempotencyKey: w.key('sofq') });
  assert.match(so.salesOrder.id, /\S/, 'sales_order_from_quote still raises the D03 order');
  w.must('settings_set', { key: KEY, value: 'sales_order', idempotencyKey: w.key('set') });
  const doc = w.must('quotes_convert', { quoteId: acceptedQuote(w), to: 'order', idempotencyKey: w.key('qc') });
  assert.equal(doc.document.type, 'order', "quotes_convert to='order' still makes the A10 order document");
});
