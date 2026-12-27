// A44 step 1, critic H2 (20.12.2026): «Weg zeigen» answers a document only to a caller who may read that document,
// and names the persons who could decide only to a caller who may read the member roster. Two locks, each pinned on
// its own so a mutant that removes one is caught even while the other holds:
//  - THE DOOR: the access map asks, for a preview by document id, the capability of the verb that reads that document
//    (`get_vendor_bill`, `get_payment_batch`, `po_get`, `requisition_get`), read from that verb's own rule;
//  - THE ENGINE: `previewRoute` asserts the same capability before it reads the document, and masks the approvers for
//    a caller `list_members` would refuse.
// Every name and amount is invented (synthetic by construction).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { requiredCapabilitiesFor } from '../../dist/core/access/actionCapabilities.js';
import { DOCUMENT_KINDS, DOCUMENT_READ_VERB } from '../../dist/core/approvals/kinds.js';
import { makeContext } from '../../dist/core/context.js';
import { ok, err } from '../../dist/core/result.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { previewRoute } from '../../dist/core/approvals/preview.js';
import { checkRules } from '../../dist/core/approvals/check.js';
import { createVendorBill } from '../../dist/core/purchase/index.js';
import { setup, addVendor, billInput } from '../purchase/support.mjs';

test('the door: a preview by document id asks the configuration read AND the document reader\'s own capability', () => {
  assert.deepEqual([...requiredCapabilitiesFor('approval_route_preview', { kind: 'purchase_order', amountMinor: 100 })], ['read_master_data'], 'typed values: the configuration read only');
  for (const kind of DOCUMENT_KINDS) {
    const asked = requiredCapabilitiesFor('approval_route_preview', { kind, documentId: 'doc_probe' });
    assert.ok(asked.includes('read_master_data'), `${kind}: the configuration read`);
    for (const c of requiredCapabilitiesFor(DOCUMENT_READ_VERB[kind], {})) assert.ok(asked.includes(c), `${kind}: ${c}, what ${DOCUMENT_READ_VERB[kind]} asks`);
  }
  assert.ok(requiredCapabilitiesFor('approval_route_preview', { kind: 'vendor_bill', documentId: 'b' }).includes('read_books'), 'a bill is a read_books document');
  assert.ok(requiredCapabilitiesFor('approval_route_preview', { kind: 'payment_run', documentId: 'r' }).includes('read_books'), 'a run is a read_books document');
});

/** A context on the same book whose capability port refuses `denied`. */
function denying(t, denied) {
  const capabilities = { assert: (c) => (denied.includes(c) ? err('permission_denied', { capability: c }) : ok()) };
  return makeContext(t.store, { workspaceId: t.workspaceId, actor: t.ctx.actor, clock: t.clock, ids: t.ids, capabilities });
}

test('the engine: by document id previewRoute refuses what the document\'s reader refuses, before reading it', () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Papier Beispiel AG', 'h2-v');
  const bill = createVendorBill(t.ctx, billInput(t, vendor, { idempotencyKey: 'h2-b' }));
  assert.equal(bill.ok, true, JSON.stringify(bill));
  const refused = previewRoute(denying(t, ['read_books']), { kind: 'vendor_bill', documentId: bill.vendorBillId });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'permission_denied');
  assert.ok(!JSON.stringify(refused).includes('amountBaseMinor'), 'the refusal carries no figure');
  assert.equal(previewRoute(denying(t, ['read_books']), { kind: 'purchase_order', amountMinor: 100 }).ok, true, 'typed values need no document right');
  assert.equal(previewRoute(t.ctx, { kind: 'vendor_bill', documentId: bill.vendorBillId }).ok, true, 'a reader of the bill gets its route');
});

test('the engine: approvers are named only for a caller who may read the members; else a count and nobody else', () => {
  const t = setup();
  const r = settingsSet(t.ctx, { key: 'purchasing.approval_threshold_rappen', value: 1, idempotencyKey: 'h2-thr' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const open = previewRoute(t.ctx, { kind: 'purchase_order', amountMinor: 5000 });
  assert.equal(open.ok, true, JSON.stringify(open));
  assert.equal(open.preview.approversNamed, true);
  assert.ok(open.preview.approvers[0].count >= 1);
  assert.equal(open.preview.approvers[0].persons.length, open.preview.approvers[0].count);

  const masked = previewRoute(denying(t, ['read_members']), { kind: 'purchase_order', amountMinor: 5000 });
  assert.equal(masked.ok, true, JSON.stringify(masked));
  assert.equal(masked.preview.approversNamed, false);
  assert.equal(masked.preview.approvers[0].count, open.preview.approvers[0].count, 'the count is the same');
  for (const p of masked.preview.approvers[0].persons) assert.equal(p.actor, t.ctx.actor, 'only the caller themselves');
});

test('the engine: «Regeln prüfen» gives a person\'s name only to a caller who may read the members', () => {
  const t = setup();
  const r = settingsSet(t.ctx, { key: 'requisitions.approvers', value: 'user_niemand', idempotencyKey: 'h2-appr' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const named = checkRules(denying(t, ['read_members'])).find((f) => f.code === 'approver_not_member');
  assert.ok(named !== undefined, 'the unknown approver is named');
  assert.equal(named.person, 'user_niemand', 'as configured');
  assert.equal(named.personName, null);
});
