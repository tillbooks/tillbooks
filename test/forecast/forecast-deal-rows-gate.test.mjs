/**
 * D235 W5 security finding (C03 US-C03.9, fc-board): `forecast_revenue` gates on `read_books`, and its deal rows
 * (`openDeals`: deal id, title, weighted value, expected close) name deals. They are answered only to a caller who
 * also holds `deals.read`; a read_books-only principal keeps the aggregate forecast and gets no deal row. Synthetic
 * data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { revenue } from '../../dist/core/forecast/index.js';

/** A capability port holding every capability except `deals.read`: a read_books-only seat for this read. */
const withoutDealsRead = {
  assert: (capability) => (capability === 'deals.read' ? { ok: false, error: 'permission_denied', capability } : { ok: true }),
};

function world() {
  const w = book();
  w.must('deals_create', { contactId: w.contactId, title: 'Ladenbau Thun', valueMinor: 120000, expectedCloseOn: '2026-08-10', idempotencyKey: w.key('dc') });
  const booksOnly = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'user_2', clock: w.ctx.clock, ids: w.ids, capabilities: withoutDealsRead });
  return { w, booksOnly };
}

test('a caller with deals.read sees the deal rows behind the weighted figure', () => {
  const { w } = world();
  const full = revenue(w.ctx, { horizonMonths: 3 });
  assert.equal(full.ok, true);
  assert.deepEqual(full.openDeals.map((d) => d.title), ['Ladenbau Thun']);
});

test('a read_books-only caller gets the aggregate forecast and no deal row', () => {
  const { booksOnly } = world();
  const limited = revenue(booksOnly, { horizonMonths: 3 });
  assert.equal(limited.ok, true, JSON.stringify(limited));
  assert.equal(limited.totalWeightedOpenMinor, 12000, 'the aggregate stays');
  assert.deepEqual(limited.openDeals, []);
  assert.equal(JSON.stringify(limited).includes('Ladenbau Thun'), false, 'the deal title appears nowhere in the answer');
});
