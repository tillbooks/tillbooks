/**
 * Non-author critic probes for claude/fix-approval-race-1812 (18.12.2026). Synthetic data only.
 *
 * F1 (todo until fixed): under `bills.vat_period_date = received_date` the Eingangsdatum dates the posting and
 * the Vorsteuer period (postBillRow), but `approvalFingerprintOf` does not cover `received_date`, so a second
 * writer can move the posting into another VAT period under an approval that carries the old fingerprint.
 *
 * P2: the cases the fix claims, re-measured by the critic: a stale fingerprint after a payee IBAN change refuses;
 * a mismatch refusal stores nothing (the same key then posts once); a cross-tenant id answers not_found with no
 * fingerprint in the answer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createVendorBill, updateVendorBillDraft, approveVendorBill, vendorBillEcho } from '../../dist/core/purchase/index.js';
import { setCreditorBankProfile } from '../../dist/core/banking/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { setup, addVendor, billInput, secondWorkspace } from './support.mjs';
import { must } from '../banking/bank-inbox-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';

const ENTRIES = (t) => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n;

function world(extra = {}) {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Probe AG', 'v-probe');
  const draft = must(createVendorBill(t.ctx, billInput(t, vendor, { amountMinor: 400000, taxCode: 'none', idempotencyKey: 'probe-draft', ...extra })));
  return { t, vendor, billId: draft.vendorBillId, approver: makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_2', clock: t.clock, ids: t.ids, ...ledgerPorts({ store: t.store, workspaceId: t.workspaceId, ids: t.ids }) }) };
}

test('F1: received_date moves the posting date under bills.vat_period_date = received_date; the fingerprint must move with it', () => {
  const w = world({ receivedDate: '2026-07-02' });
  must(settingsSet(w.t.ctx, { key: 'bills.vat_period_date', value: 'received_date', idempotencyKey: 'probe-vpd' }));
  const seen = vendorBillEcho(w.t.ctx, w.billId).approvalFingerprint;
  must(updateVendorBillDraft(w.t.ctx, { vendorBillId: w.billId, receivedDate: '2026-10-05', idempotencyKey: 'probe-rd' }));
  const after = vendorBillEcho(w.t.ctx, w.billId).approvalFingerprint;
  assert.notEqual(after, seen, 'the Eingangsdatum changed the posting date, the fingerprint did not move');
});

test('P2a: a payee IBAN change after the read refuses approval_version_mismatch, nothing booked', () => {
  const w = world();
  must(setCreditorBankProfile(w.t.ctx, { vendorId: w.vendor, iban: 'CH9300762011623852957', idempotencyKey: 'probe-iban1' }));
  const seen = vendorBillEcho(w.t.ctx, w.billId).approvalFingerprint;
  must(settingsSet(w.t.ctx, { key: 'vendors.iban_change_confirm', value: 'direct', idempotencyKey: 'probe-icc' }));
  const changed = setCreditorBankProfile(w.t.ctx, { vendorId: w.vendor, iban: 'CH5604835012345678009', idempotencyKey: 'probe-iban2' });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.notEqual(vendorBillEcho(w.t.ctx, w.billId).approvalFingerprint, seen);
  const e0 = ENTRIES(w.t);
  const res = approveVendorBill(w.approver, { vendorBillId: w.billId, idempotencyKey: 'probe-ap', expectedFingerprint: seen });
  assert.equal(res.error, 'approval_version_mismatch', JSON.stringify(res));
  assert.equal(ENTRIES(w.t), e0);
  // The refusal stored nothing: the same key with the current fingerprint posts, once.
  const now = vendorBillEcho(w.t.ctx, w.billId).approvalFingerprint;
  const ok1 = approveVendorBill(w.approver, { vendorBillId: w.billId, idempotencyKey: 'probe-ap', expectedFingerprint: now });
  assert.equal(ok1.ok, true, JSON.stringify(ok1));
  const ok2 = approveVendorBill(w.approver, { vendorBillId: w.billId, idempotencyKey: 'probe-ap', expectedFingerprint: 'vbf1:other' });
  assert.deepEqual(ok2, ok1, 'a replay answers the first result, whatever the payload');
  assert.equal(ENTRIES(w.t), e0 + 1);
});

test('P2b: a cross-tenant bill id answers not_found and never a fingerprint', () => {
  const w = world();
  const seen = vendorBillEcho(w.t.ctx, w.billId).approvalFingerprint;
  const other = secondWorkspace(w.t);
  const res = approveVendorBill(other.ctx, { vendorBillId: w.billId, idempotencyKey: 'probe-x', expectedFingerprint: seen });
  assert.equal(res.error, 'not_found', JSON.stringify(res));
  assert.equal(JSON.stringify(res).includes('vbf1:'), false);
});
