// A44 step 1 (S1), FR8.08 THE FINGERPRINT (US-A44.126, the fingerprint part): one digest per kind over exactly the
// fields it declares. A declared field that moves changes it, an undeclared one (a note) never does, key order never
// does; the bill reuses its own `vbf2:` fingerprint; every read honours §H-TENANT. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { canonicalFingerprint, documentFingerprint, documentFacts, FINGERPRINT_PREFIX } from '../../dist/core/approvals/fingerprint.js';
import { createVendorBill, postVendorBill } from '../../dist/core/purchase/index.js';
import { approvalFingerprintOf } from '../../dist/core/purchase/vendorBill.js';
import { readVendorBillRow } from '../../dist/core/purchase/reads.js';
import { createContact } from '../../dist/core/sales/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { world, must } from '../banking/bank-inbox-support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);

test('canonicalFingerprint: declared fields change it, an undeclared one and the key order do not', () => {
  const facts = { supplier: 'c_1', currency: 'CHF', rate: null, lines: [{ item: 'i_1', qty: 1, price: 500000 }], totalBaseRappen: 500000, deliveryAddress: null };
  const fp = canonicalFingerprint('purchase_order', facts);
  assert.ok(fp.startsWith(FINGERPRINT_PREFIX));
  assert.equal(canonicalFingerprint('purchase_order', { ...facts, note: 'bitte bis Freitag' }), fp, 'a note is not declared');
  const reordered = Object.fromEntries(Object.entries(facts).reverse());
  assert.equal(canonicalFingerprint('purchase_order', reordered), fp, 'key order is not content');
  assert.notEqual(canonicalFingerprint('purchase_order', { ...facts, lines: [{ item: 'i_1', qty: 1, price: 500001 }] }), fp, 'one Rappen on a line');
  assert.notEqual(canonicalFingerprint('purchase_order', { ...facts, supplier: 'c_2' }), fp, 'another supplier');
  assert.notEqual(canonicalFingerprint('requisition', facts), fp, 'the kind is part of the digest');
});

function orderBook(seed) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const ws = (name, key) => mintWorkspace(deps, name, key).workspaceId;
  const a = ws('Fingerabdruck Muster AG', `${seed}-a`);
  const b = ws('Andere Beispiel GmbH', `${seed}-b`);
  const vendor = must(call(deps, 'create_contact', { workspaceId: a, partyRole: 'vendor', name: 'Nagel Beispiel AG', idempotencyKey: `${seed}-v` }), 'vendor').contact.id;
  const product = must(call(deps, 'create_item', { workspaceId: a, name: 'Nagel 40 mm', defaultUnitPriceMinor: 5, idempotencyKey: `${seed}-p` }), 'item').item.id;
  const ctx = (workspaceId) => makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  return { deps, a, b, vendor, product, ctxA: ctx(a), ctxB: ctx(b) };
}

test('the order: a price on a line changes the document fingerprint, the internal note does not', () => {
  const t = orderBook('fpo');
  const poId = must(call(t.deps, 'po_upsert', { workspaceId: t.a, supplierContactId: t.vendor, lines: [{ itemId: t.product, qty: 2, unitPriceRappen: 250000 }], idempotencyKey: 'fpo-1' }), 'po').poId;
  const fp0 = documentFingerprint(t.ctxA, 'purchase_order', poId);
  assert.ok(fp0.startsWith(FINGERPRINT_PREFIX));
  must(call(t.deps, 'po_upsert', { workspaceId: t.a, poId, note: 'Lieferung an Tor 2', idempotencyKey: 'fpo-note' }), 'note');
  assert.equal(documentFingerprint(t.ctxA, 'purchase_order', poId), fp0, 'a note keeps the approval');
  must(call(t.deps, 'po_upsert', { workspaceId: t.a, poId, lines: [{ itemId: t.product, qty: 2, unitPriceRappen: 250100 }], idempotencyKey: 'fpo-price' }), 'price');
  assert.notEqual(documentFingerprint(t.ctxA, 'purchase_order', poId), fp0, 'a price moves it');
});

test('§H-TENANT: another workspace reads no facts and no fingerprint of the order, and the preview answers not_found', () => {
  const t = orderBook('fpt');
  const poId = must(call(t.deps, 'po_upsert', { workspaceId: t.a, supplierContactId: t.vendor, lines: [{ itemId: t.product, qty: 1, unitPriceRappen: 1000 }], idempotencyKey: 'fpt-1' }), 'po').poId;
  assert.equal(documentFacts(t.ctxB, 'purchase_order', poId), null);
  assert.equal(documentFingerprint(t.ctxB, 'purchase_order', poId), null);
  const res = call(t.deps, 'approval_route_preview', { workspaceId: t.b, kind: 'purchase_order', documentId: poId });
  assert.equal(res.error, 'not_found');
});

function bill(t, seed, extra = {}) {
  const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: `Farbe Muster ${seed}`, idempotencyKey: `fv-${seed}` }), 'vendor').contact.id;
  return must(
    createVendorBill(t.ctx, { taxCode: 'none', vendorId: vendor, billDate: '2026-07-01', dueDate: '2026-07-20', amountMinor: 120000, expenseAccountId: t.acc('6500'), idempotencyKey: `fb-${seed}`, ...extra }),
    'createVendorBill',
  ).vendorBillId;
}

test('the bill: the engine reuses the bill\'s own vbf2 fingerprint, one bill one fingerprint', () => {
  const t = world();
  const id = bill(t, 'vbf');
  const fp = documentFingerprint(t.ctx, 'vendor_bill', id);
  assert.ok(fp.startsWith('vbf2:'));
  assert.equal(fp, approvalFingerprintOf(t.ctx, readVendorBillRow(t.ctx, id)));
});

test('a foreign bill: EUR 5376.34 at 0.93 is CHF 5000.00, the amount the posting chokepoint compares', () => {
  const t = world();
  must(settingsSet(t.ctx, { key: 'bills.approval_threshold_minor', value: 500000, idempotencyKey: 'eur-t' }), 'threshold');
  const id = bill(t, 'eur', { amountMinor: 537634, currency: 'EUR', fxRate: '0.93' });
  const facts = documentFacts(t.ctx, 'vendor_bill', id);
  assert.equal(facts.currency, 'EUR');
  assert.equal(facts.amountBaseMinor, 500000);
  const posted = postVendorBill(t.ctx, { vendorBillId: id, idempotencyKey: 'eur-p' });
  assert.equal(posted.error, 'needs_approval');
  assert.equal(posted.amountMinor, facts.amountBaseMinor, 'the site and the engine compare the same CHF amount');
});
