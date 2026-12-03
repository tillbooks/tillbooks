// @ts-nocheck
/**
 * D237 (area 07 Kreditoren und Zahlungen), US-A17.14: the corrections of a POSTED bill without a storno,
 * rows kr-use-reclass and kr-use-vat-correct, and the chronicle kr-head-history. Money path: after each
 * correction account 2000 equals the open list, the journal only grows, the corrected VAT trace is the new
 * code's, a void returns every touched account to zero, and each verb is idempotent on ROWS.
 * Values asserted, not keys. Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, payablesBalance, billCounts, accountBalance, secondWorkspace } from './support.mjs';
import {
  recordExpense,
  createVendorBill,
  voidVendorBill,
  listVendorBills,
  getVendorBill,
  reclassifyVendorBill,
  correctVendorBillVat,
  getVendorBillHistory,
} from '../../dist/core/purchase/index.js';
import { recordPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { reverseEntry } from '../../dist/core/ledger/reverseEntry.js';

const world = () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Werkstatt AG', 'v-cor');
  const bill = recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'SW-1', idempotencyKey: 'cor-bill' }));
  assert.equal(bill.ok, true, JSON.stringify(bill));
  return { t, vendor, bill };
};

/** 2000 against the open list: the one invariant every correction must keep. */
const tied = (t) => {
  const list = listVendorBills(t.ctx, {});
  assert.equal(list.reconciled, true, `2000 and the open list drifted: ${list.reconciliationDifferenceMinor}`);
  return list;
};

const pay = (t, billId, key, amountMinor = 108100) =>
  recordPayment(t.ctx, {
    direction: 'outgoing',
    date: '2026-07-05',
    amountMinor,
    bankAccountId: t.bankId,
    allocations: [{ vendorBillId: billId, amountMinor }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: key,
  });

test('kr-use-reclass: a paid bill moves to another account with one entry; 2000 and 1170 do not move; idempotent on rows', () => {
  const { t, bill } = world();
  assert.equal(pay(t, bill.vendorBillId, 'cor-pay').ok, true);
  const before = { e6500: accountBalance(t.store, t.workspaceId, '6500'), e6570: accountBalance(t.store, t.workspaceId, '6570'), vst: accountBalance(t.store, t.workspaceId, '1170'), ap: payablesBalance(t.store, t.workspaceId) };
  const counts0 = billCounts(t.store, t.workspaceId);

  const input = { vendorBillId: bill.vendorBillId, expenseAccountId: t.acc('6570'), date: '2026-07-10', reason: 'Falsches Konto', idempotencyKey: 'rc-1' };
  const res = reclassifyVendorBill(t.ctx, input);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.movedMinor, 100000);
  assert.equal(accountBalance(t.store, t.workspaceId, '6500'), before.e6500 - 100000);
  assert.equal(accountBalance(t.store, t.workspaceId, '6570'), before.e6570 + 100000);
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), before.vst, 'the Vorsteuer never moves on a reclass');
  assert.equal(payablesBalance(t.store, t.workspaceId), before.ap, 'Kreditoren never moves on a reclass');
  const lines = t.store.db.prepare('SELECT tax_code FROM journal_line WHERE entry_id = ?').all(res.entryId);
  assert.equal(lines.length, 2);
  assert.ok(lines.every((l) => l.tax_code === null), 'a reclass carries no VAT code, so A07 reads nothing new');

  const after1 = billCounts(t.store, t.workspaceId);
  assert.equal(after1.entries, counts0.entries + 1);
  const replay = reclassifyVendorBill(t.ctx, input);
  assert.deepEqual(replay, res);
  assert.deepEqual(billCounts(t.store, t.workspaceId), after1, 'a replay writes no row');

  const read = getVendorBill(t.ctx, { vendorBillId: bill.vendorBillId });
  assert.equal(read.vendorBill.expenseAccountId, t.acc('6570'));
  assert.equal(read.vendorBill.corrected, true);
  assert.equal(read.vendorBill.taxCode, 'VST-M');
  tied(t);

  // The frozen row is untouched: the posting stays what it was.
  const row = t.store.db.prepare('SELECT expense_account_id FROM vendor_bill WHERE id = ?').get(bill.vendorBillId);
  assert.equal(row.expense_account_id, t.acc('6500'));
});

test('kr-use-reclass: nothing to change, a reserved account, a project and a draft are refused; a raw reverse of the correction is owned', () => {
  const { t, bill } = world();
  assert.equal(reclassifyVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, expenseAccountId: t.acc('6500'), idempotencyKey: 'x1' }).error, 'invalid_input');
  const reserved = reclassifyVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, expenseAccountId: t.acc('2000'), idempotencyKey: 'x2' });
  assert.equal(reserved.error, 'needs_account');
  assert.equal(reserved.reason, 'reserved_account');
  assert.equal(reclassifyVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, projectId: 'p1', idempotencyKey: 'x3' }).field, 'projectId');
  const draft = createVendorBill(t.ctx, billInput(t, addVendor(t.ctx, 'Entwurf AG', 'v-d'), { idempotencyKey: 'cor-draft' }));
  assert.equal(reclassifyVendorBill(t.ctx, { vendorBillId: draft.vendorBillId, expenseAccountId: t.acc('6570'), idempotencyKey: 'x4' }).error, 'not_posted');

  const moved = reclassifyVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, expenseAccountId: t.acc('6570'), date: '2026-07-10', idempotencyKey: 'x5' });
  assert.equal(moved.ok, true);
  const raw = reverseEntry(t.ctx, { entryId: moved.entryId, idempotencyKey: 'raw-rev' });
  assert.equal(raw.ok, false);
  assert.equal(raw.error, 'owned_by');
  assert.equal(raw.verb, 'void_vendor_bill');
});

test('kr-use-vat-correct: 8.1 % to 2.6 % on a paid bill: one entry, the Vorsteuer delta in the open period, 2000 untouched, the trace is the new code', () => {
  const { t, bill } = world();
  assert.equal(pay(t, bill.vendorBillId, 'cv-pay').ok, true);
  const ap0 = payablesBalance(t.store, t.workspaceId);
  const vst0 = accountBalance(t.store, t.workspaceId, '1170');
  const exp0 = accountBalance(t.store, t.workspaceId, '6500');

  const input = { vendorBillId: bill.vendorBillId, taxCode: 'VST-M26', date: '2026-07-10', reason: 'Reduzierter Satz', idempotencyKey: 'cv-1' };
  const res = correctVendorBillVat(t.ctx, input);
  assert.equal(res.ok, true, JSON.stringify(res));
  // Gross 1'081.00 at 2.6 %: net 1'053.61, tax 27.39 (1081.00 / 1.026 = 1053.606..., rounded to the Rappen).
  assert.equal(res.after.netMinor, 105361);
  assert.equal(res.after.taxAmountMinor, 2739);
  assert.equal(res.vorsteuerDeltaMinor, 2739 - 8100);
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), vst0 - 8100 + 2739);
  assert.equal(accountBalance(t.store, t.workspaceId, '6500'), exp0 + 8100 - 2739);
  assert.equal(payablesBalance(t.store, t.workspaceId), ap0, 'Kreditoren is untouched');
  const entry = t.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(res.entryId);
  assert.equal(entry.date, '2026-07-10', 'the correction books in the period of the correction');

  // The trace A07 reads: the bill's tagged lines over the posting and the correction sum to the new code only.
  const traced = t.store.db
    .prepare(
      `SELECT tax_code, SUM(tax_base_minor) AS base, SUM(tax_amount_minor) AS tax FROM journal_line
        WHERE entry_id IN (?, ?) AND tax_code IS NOT NULL GROUP BY tax_code ORDER BY tax_code`,
    )
    .all(bill.entryId, res.entryId);
  assert.deepEqual(traced.map((r) => [r.tax_code, r.base, r.tax]), [['VST-M', 0, 0], ['VST-M26', 105361, 2739]]);

  const counts1 = billCounts(t.store, t.workspaceId);
  assert.deepEqual(correctVendorBillVat(t.ctx, input), res);
  assert.deepEqual(billCounts(t.store, t.workspaceId), counts1, 'a replay writes no row');

  const read = getVendorBill(t.ctx, { vendorBillId: bill.vendorBillId }).vendorBill;
  assert.equal(read.taxCode, 'VST-M26');
  assert.equal(read.taxAmountMinor, 2739);
  assert.equal(read.baseTaxMinor, 2739);
  assert.equal(read.payableMinor, 108100);
  tied(t);
});

test('kr-use-vat-correct: the same code, a sales code and a code that changes the debt are refused; "none" books the Vorsteuer into the cost', () => {
  const { t, bill } = world();
  assert.equal(correctVendorBillVat(t.ctx, { vendorBillId: bill.vendorBillId, taxCode: 'VST-M', idempotencyKey: 'n1' }).error, 'invalid_input');
  assert.equal(correctVendorBillVat(t.ctx, { vendorBillId: bill.vendorBillId, taxCode: 'UST81', idempotencyKey: 'n2' }).error, 'needs_input_tax_code');

  const vst0 = accountBalance(t.store, t.workspaceId, '1170');
  const none = correctVendorBillVat(t.ctx, { vendorBillId: bill.vendorBillId, taxCode: 'none', date: '2026-07-10', idempotencyKey: 'n3' });
  assert.equal(none.ok, true, JSON.stringify(none));
  assert.equal(none.after.taxAmountMinor, 0);
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), vst0 - 8100);
  assert.equal(accountBalance(t.store, t.workspaceId, '6500'), 108100);
  tied(t);
});

test('kr-use-reclass + kr-use-vat-correct then void: every touched account returns to zero and the chronicle tells it in order', () => {
  const { t, bill } = world();
  assert.equal(reclassifyVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, expenseAccountId: t.acc('6570'), date: '2026-07-10', idempotencyKey: 'v1' }).ok, true);
  const vat = correctVendorBillVat(t.ctx, { vendorBillId: bill.vendorBillId, taxCode: 'VST-M26', date: '2026-07-11', idempotencyKey: 'v2' });
  assert.equal(vat.ok, true, JSON.stringify(vat));
  // The VAT correction lands on the CURRENT account, the reclassified one.
  assert.equal(accountBalance(t.store, t.workspaceId, '6570'), 105361);
  assert.equal(accountBalance(t.store, t.workspaceId, '6500'), 0);

  const voided = voidVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, date: '2026-07-12', idempotencyKey: 'v3' });
  assert.equal(voided.ok, true, JSON.stringify(voided));
  for (const n of ['6500', '6570', '1170', '2000']) {
    assert.equal(accountBalance(t.store, t.workspaceId, n), 0, `account ${n} after the void`);
  }
  tied(t);

  const history = getVendorBillHistory(t.ctx, { vendorBillId: bill.vendorBillId });
  assert.equal(history.ok, true);
  const kinds = history.events.map((e) => e.kind);
  assert.deepEqual(kinds.filter((k) => ['post', 'reclassify', 'correct_vat', 'reverse'].includes(k)), ['post', 'reclassify', 'correct_vat', 'reverse']);
  const vatEvent = history.events.find((e) => e.kind === 'correct_vat');
  assert.equal(vatEvent.detail.fromTaxCode, 'VST-M');
  assert.equal(vatEvent.detail.toTaxCode, 'VST-M26');
});

test('kr-head-history: a payment and its reversal show; a bill of another workspace is not found (§H-TENANT)', () => {
  const { t, bill } = world();
  const p = pay(t, bill.vendorBillId, 'h-pay');
  assert.equal(p.ok, true);
  assert.equal(reversePayment(t.ctx, { paymentId: p.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'h-rev' }).ok, true);
  const h = getVendorBillHistory(t.ctx, { vendorBillId: bill.vendorBillId });
  assert.ok(h.events.some((e) => e.kind === 'paid' && e.detail.paymentStatus !== 'posted'));

  const other = secondWorkspace(t);
  assert.equal(getVendorBillHistory(other.ctx, { vendorBillId: bill.vendorBillId }).error, 'not_found');
  assert.equal(reclassifyVendorBill(other.ctx, { vendorBillId: bill.vendorBillId, expenseAccountId: t.acc('6570'), idempotencyKey: 'h-x' }).error, 'not_found');
  assert.equal(correctVendorBillVat(other.ctx, { vendorBillId: bill.vendorBillId, taxCode: 'VST-M26', idempotencyKey: 'h-y' }).error, 'not_found');
});
