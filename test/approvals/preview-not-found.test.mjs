// «Weg zeigen» (approval_route_preview) with a documentId that is not there answers the house's not-found error,
// whatever else travels with it: an unknown id and another workspace's id read the same (no difference a caller
// could use to learn that a document exists elsewhere), and a foreign amount typed beside the id never turns the
// answer into `refused` / `missing_fx_rate` (that outcome belongs to typed values and to a real foreign bill only).
// Every name and amount is invented (synthetic by construction).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { previewRoute } from '../../dist/core/approvals/preview.js';
import { DOCUMENT_KINDS } from '../../dist/core/approvals/kinds.js';
import { createVendorBill } from '../../dist/core/purchase/index.js';
import { world, secondWorkspace, must } from '../banking/bank-inbox-support.mjs';
import { addVendor, billInput } from '../purchase/support.mjs';

const strip = (r) => JSON.stringify({ ...r, documentId: undefined });

test('an unknown documentId answers not_found for every document kind, with or without typed values beside it', () => {
  const t = world();
  for (const kind of DOCUMENT_KINDS) {
    for (const extra of [{}, { currency: 'EUR' }, { amountMinor: 537634, currency: 'EUR' }]) {
      const r = previewRoute(t.ctx, { kind, documentId: 'doc_none_1', ...extra });
      assert.equal(r.ok, false, `${kind} ${JSON.stringify(extra)}: ${JSON.stringify(r)}`);
      assert.equal(r.error, 'not_found', `${kind} ${JSON.stringify(extra)}`);
      assert.ok(!JSON.stringify(r).includes('missing_fx_rate'), kind);
    }
  }
});

test('another workspace\'s bill id reads exactly like an unknown id', () => {
  const t = world();
  const vendor = addVendor(t.ctx, 'Nachweis Muster AG', 'pnf-v');
  const bill = must(createVendorBill(t.ctx, billInput(t, vendor, { idempotencyKey: 'pnf-b' })), 'bill');
  const other = secondWorkspace(t);
  const foreign = previewRoute(other.ctx, { kind: 'vendor_bill', documentId: bill.vendorBillId, currency: 'EUR', amountMinor: 100 });
  const unknown = previewRoute(other.ctx, { kind: 'vendor_bill', documentId: 'doc_none_2', currency: 'EUR', amountMinor: 100 });
  assert.equal(foreign.error, 'not_found');
  assert.equal(strip(foreign), strip(unknown), 'no difference between a document elsewhere and none at all');
  // Read by its own book, the same id is found: the not-found is the tenant wall, not a missing verb.
  assert.equal(previewRoute(t.ctx, { kind: 'vendor_bill', documentId: bill.vendorBillId }).ok, true);
});
