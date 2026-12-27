// @ts-nocheck
/**
 * D237 / A45 US-A45.6 (kr-line-retention), the Garantierückbehalt: off by default; on, a bill withholds a retention
 * credited to its own account, the payable is the gross less it, the cost and the VAT stay on the full amount; a
 * release moves it to 2000 as its own open item, a void of that item holds it again, and the source bill is frozen
 * against a void while a release lives. 2000 plus the retention account tie to the bill's gross at every step.
 * Every name, number and account is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, payablesBalance, accountBalance, secondWorkspace } from './support.mjs';
import { createVendorBill, postVendorBill, voidVendorBill, updateVendorBillDraft, getVendorBill, releaseBillRetention, reclassifyVendorBill, listVendorBills } from '../../dist/core/purchase/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

const RET = '2980';

function on() {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Baumeister Muster AG', 'v-ret');
  assert.equal(createAccount(t.ctx, { number: RET, name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: 'acc-ret' }).ok, true);
  assert.equal(settingsSet(t.ctx, { key: 'bills.retention_account', value: RET, idempotencyKey: 'ret-on' }).ok, true);
  return { t, vendor };
}
const retained = (t) => 0 - accountBalance(t.store, t.workspaceId, RET) || 0;
const bill = (t, id) => getVendorBill(t.ctx, { vendorBillId: id }).vendorBill;

test('off by default: a retention on a bill is refused with the setting named; nothing is written', () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Baumeister Muster AG', 'v-off');
  const res = createVendorBill(t.ctx, billInput(t, vendor, { retentionMinor: 5000, idempotencyKey: 'off-1' }));
  assert.equal(res.ok, false);
  assert.equal(res.error, 'invalid_input');
  assert.equal(res.field, 'retentionMinor');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill').get().n, 0);
});

test('on: the posting credits the retention account, the payable is gross less it, cost and Vorsteuer stay full; 2000 plus the retention tie to the gross', () => {
  const { t, vendor } = on();
  const created = createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: 'BM-1', retentionRateBp: 1000, idempotencyKey: 'r-1' }));
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(bill(t, created.vendorBillId).retentionMinor, 10810, '10 % of the 1081.00 gross');
  assert.equal(postVendorBill(t.ctx, { vendorBillId: created.vendorBillId, idempotencyKey: 'r-p' }).ok, true);
  const posted = bill(t, created.vendorBillId);
  assert.equal(posted.grossMinor, 108100);
  assert.equal(posted.payableMinor, 97290);
  assert.equal(posted.openMinor, 97290);
  assert.equal(payablesBalance(t.store, t.workspaceId), 97290);
  assert.equal(retained(t), 10810);
  assert.equal(payablesBalance(t.store, t.workspaceId) + retained(t), posted.grossMinor);
  assert.equal(accountBalance(t.store, t.workspaceId, '6500'), 100000, 'the cost is the full net');
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), 8100, 'the Vorsteuer is on the full amount');
  // The retention is frozen once posted.
  assert.throws(() => t.store.db.prepare('UPDATE bill_retention SET amount_minor = 1 WHERE vendor_bill_id = ?').run(created.vendorBillId), /bill_retention_frozen/);
  // A footprint correction does not model the split yet: refused, named.
  const reclass = reclassifyVendorBill(t.ctx, { vendorBillId: created.vendorBillId, expenseAccountId: t.acc('6570'), idempotencyKey: 'r-rc' });
  assert.equal(reclass.reason, 'bill_with_retention');
});

test('release: one entry 2980 to 2000, a new posted bill due on its date, paid like any; replay writes nothing; a void of it holds the retention again, and the source void waits for it', () => {
  const { t, vendor } = on();
  const created = createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: 'BM-2', retentionMinor: 5000, idempotencyKey: 'rr-1' }));
  assert.equal(postVendorBill(t.ctx, { vendorBillId: created.vendorBillId, idempotencyKey: 'rr-p' }).ok, true);
  assert.equal(releaseBillRetention(t.ctx, { vendorBillId: created.vendorBillId, dueDate: '2027-07-31', date: '2026-01-01', idempotencyKey: 'rr-bad' }).field, 'date');
  const entries = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  const before = entries();
  const released = releaseBillRetention(t.ctx, { vendorBillId: created.vendorBillId, dueDate: '2027-07-31', idempotencyKey: 'rr-rel' });
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(entries(), before + 1);
  assert.equal(retained(t), 0);
  assert.equal(payablesBalance(t.store, t.workspaceId), 108100, 'the full gross is owed on 2000 again');
  const item = bill(t, released.releaseBillId);
  assert.deepEqual([item.status, item.payableMinor, item.openMinor, item.dueDate, item.taxCode, item.retentionSourceBillId], ['posted', 5000, 5000, '2027-07-31', 'none', created.vendorBillId]);
  assert.equal(bill(t, created.vendorBillId).retentionReleaseBillId, released.releaseBillId);
  // Replay and a second release.
  assert.equal(releaseBillRetention(t.ctx, { vendorBillId: created.vendorBillId, dueDate: '2027-07-31', idempotencyKey: 'rr-rel' }).releaseBillId, released.releaseBillId);
  assert.equal(entries(), before + 1);
  assert.equal(releaseBillRetention(t.ctx, { vendorBillId: created.vendorBillId, dueDate: '2027-07-31', idempotencyKey: 'rr-rel2' }).error, 'already_released');
  // The source bill cannot be voided under a live release.
  assert.equal(voidVendorBill(t.ctx, { vendorBillId: created.vendorBillId, reason: 'falsch', idempotencyKey: 'rr-v0' }).error, 'retention_released');
  // Voiding the release holds the retention again; it may be released anew.
  assert.equal(voidVendorBill(t.ctx, { vendorBillId: released.releaseBillId, reason: 'zu früh', idempotencyKey: 'rr-v1' }).ok, true);
  assert.equal(listVendorBills(t.ctx, {}).reconciliationDifferenceMinor, 0, 'the voided release leaves the open list with 2000');
  assert.equal(retained(t), 5000);
  assert.equal(bill(t, created.vendorBillId).retentionReleaseBillId, null);
  const again = releaseBillRetention(t.ctx, { vendorBillId: created.vendorBillId, dueDate: '2027-08-31', idempotencyKey: 'rr-rel3' });
  assert.equal(again.ok, true);
  // The released item pays like any bill.
  const paid = recordPayment(t.ctx, {
    direction: 'outgoing',
    date: '2026-07-20',
    amountMinor: 5000,
    currency: 'CHF',
    bankAccountId: t.acc('1020'),
    counterpartyKind: 'supplier',
    counterpartyId: vendor,
    allocations: [{ vendorBillId: again.releaseBillId, amountMinor: 5000 }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: 'rr-pay',
  });
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.equal(bill(t, again.releaseBillId).openMinor, 0);
});

test('a draft edit keeps a rate-based retention at its rate; 0 clears it; a retention as large as the bill and a foreign bill are refused; another workspace sees nothing', () => {
  const { t, vendor } = on();
  const created = createVendorBill(t.ctx, billInput(t, vendor, { retentionRateBp: 500, idempotencyKey: 'rd-1' }));
  assert.equal(bill(t, created.vendorBillId).retentionMinor, 5405);
  assert.equal(updateVendorBillDraft(t.ctx, { vendorBillId: created.vendorBillId, amountMinor: 216200, idempotencyKey: 'rd-2' }).ok, true);
  assert.equal(bill(t, created.vendorBillId).retentionMinor, 10810);
  assert.equal(updateVendorBillDraft(t.ctx, { vendorBillId: created.vendorBillId, retentionMinor: 0, idempotencyKey: 'rd-3' }).ok, true);
  assert.equal(bill(t, created.vendorBillId).retentionMinor, 0);
  assert.equal(createVendorBill(t.ctx, billInput(t, vendor, { retentionMinor: 108100, idempotencyKey: 'rd-4' })).field, 'retentionMinor');
  assert.equal(createVendorBill(t.ctx, billInput(t, vendor, { currency: 'EUR', fxRate: '0.95', retentionMinor: 100, idempotencyKey: 'rd-5' })).error, 'retention_book_currency_only');
  const other = secondWorkspace(t);
  assert.equal(releaseBillRetention(other.ctx, { vendorBillId: created.vendorBillId, dueDate: '2027-01-31', idempotencyKey: 'rd-x' }).error, 'not_found');
});
