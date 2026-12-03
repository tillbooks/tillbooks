/**
 * D235 W3 security finding (C01 US-C01.14): `deals_list` gates on `deals.read` only, so what it derives from sales
 * documents (the contact's "customer since" from its invoices, and the deal chain's quote, orders and invoices) is
 * answered only to a caller who also holds `read_sales`, the capability `get_document` reads invoices with. A
 * deals-only principal sees the deal-only state and an empty chain. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { listDeals } from '../../dist/core/deals/index.js';

/** A capability port holding every capability except `read_sales`: a deals-only seat (as `deals.read` alone). */
const withoutReadSales = {
  assert: (capability) => (capability === 'read_sales' ? { ok: false, error: 'permission_denied', capability } : { ok: true }),
};

function worldWithIssuedInvoiceAndQuote() {
  const w = book();
  const d = w.must('deals_create', { contactId: w.contactId, title: 'Ladenbau Thun', valueMinor: 120000, idempotencyKey: w.key('dc') });
  w.must('deals_to_quote', { dealId: d.dealId, idempotencyKey: w.key('tq') });
  w.ctx.store.db
    .prepare(
      `INSERT INTO document (id, workspace_id, type, status, contact_id, currency, issue_date, created_at)
       VALUES ('doc_inv', ?, 'invoice', 'issued', ?, 'CHF', '2025-03-04', '2026-07-16')`,
    )
    .run(w.workspaceId, w.contactId);
  const dealsOnly = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'user_2', clock: w.ctx.clock, ids: w.ids, capabilities: withoutReadSales });
  // The engine reads the principal's own capability port off the context (the api layer builds it from the seat,
  // `ctxOf` in src/api/registry.ts), so the read is asked as each principal directly.
  const listAs = (ctx) => listDeals(ctx, { contactId: w.contactId });
  return { w, dealsOnly, listAs };
}

test('a caller with read_sales sees the invoice-derived state and the chain', () => {
  const { w, listAs } = worldWithIssuedInvoiceAndQuote();
  const full = listAs(w.ctx);
  assert.equal(full.ok, true);
  assert.deepEqual(full.contactLifecycle, { state: 'customer', since: '2025-03-04' });
  assert.notEqual(full.deals[0].chain.quote, null);
});

test('a deals-only caller never learns that or since when the contact was invoiced, nor the chain documents', () => {
  const { dealsOnly, listAs } = worldWithIssuedInvoiceAndQuote();
  const limited = listAs(dealsOnly);
  assert.equal(limited.ok, true, JSON.stringify(limited));
  assert.deepEqual(limited.contactLifecycle, { state: 'prospect' }, 'the deal-only state, no invoice date');
  assert.equal(JSON.stringify(limited).includes('2025-03-04'), false, 'the invoice day appears nowhere in the answer');
  assert.deepEqual(limited.deals[0].chain, { quote: null, orders: [], invoices: [] });
});
