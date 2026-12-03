/**
 * D235 W0, C01 US-C01.6 (row use-deal-vat): "In Offerte umwandeln" seeds a quote whose line carries the VAT code
 * of `invoices.default_revenue_account` in a registered book; without such a default the quote is still created
 * as a draft and its send refuses `needs_tax_code` (the shared chokepoint), so nothing leaves at 0 %. A book that
 * is not registered seeds as before. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

function dealQuote(w) {
  const d = w.must('deals_create', { contactId: w.contactId, title: 'Ladenbau Filiale Bern', valueMinor: 450000, idempotencyKey: w.key('dc') });
  const q = w.must('deals_to_quote', { dealId: d.dealId, idempotencyKey: w.key('dq') });
  const lines = w.store.db.prepare('SELECT tax_code FROM document_line WHERE workspace_id = ? AND document_id = ?').all(w.workspaceId, q.quoteId);
  return { quoteId: q.quoteId, lines };
}

test('a deal without lines seeds the default revenue account VAT code', () => {
  const w = book();
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3200'").run(w.workspaceId);
  const { quoteId, lines } = dealQuote(w);
  assert.deepEqual(lines.map((l) => l.tax_code), ['UST81']);
  w.must('quotes_send', { quoteId, idempotencyKey: w.key('qs') });
});

test('without such a default the quote is a draft and its send refuses needs_tax_code', () => {
  const w = book();
  w.store.db.prepare("UPDATE account SET vat_code_default = NULL WHERE workspace_id = ? AND number = '3200'").run(w.workspaceId);
  const { quoteId, lines } = dealQuote(w);
  assert.deepEqual(lines.map((l) => l.tax_code), [null]);
  const r = w.run('quotes_send', { quoteId, idempotencyKey: w.key('qs') });
  assert.equal(r.error, 'needs_tax_code');
  assert.equal(r.position, 1);
  assert.equal(w.store.db.prepare('SELECT status FROM document WHERE id = ?').get(quoteId).status, 'draft');
});

test('a book that is not VAT-registered seeds and sends as before', () => {
  const w = book({ registered: false });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3200'").run(w.workspaceId);
  const { quoteId, lines } = dealQuote(w);
  assert.deepEqual(lines.map((l) => l.tax_code), [null]);
  w.must('quotes_send', { quoteId, idempotencyKey: w.key('qs') });
});
