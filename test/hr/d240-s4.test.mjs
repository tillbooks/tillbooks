// D240 S4 (E02 US-E02.10): payment depth on the money path. The owner's claim credited to their current
// account (sp-pay-owner-account), advances offset against the next reimbursement (sp-pay-advance), and what
// each person is still owed (sp-pay-balance). Each write is asserted on ROWS (idempotent, append-only, a
// refusal writes nothing) and on the ledger (2260 nets to zero, never 2000). Synthetic data only.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { approveClaim, reimburseClaim, reverseClaim, payAdvance, employeeBalances, listEmployees } from '../../dist/core/hr/index.js';
import { reversePayment } from '../../dist/core/payments/index.js';
import { setup, addEmployee, submittedClaim, counts, claimRow, payablesBalance, vendorApBalance, accountBalance, secondWorkspace } from './support.mjs';

function setSetting(t, key, value) {
  t.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(t.workspaceId, key, JSON.stringify(value), '2026-06-01T00:00:00Z', 'test');
}

function approved(t, employeeId, opts = {}, key = 'c') {
  const { claimId } = submittedClaim(t.ctx, employeeId, opts, key);
  const a = approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: `${key}-ap` });
  assert.equal(a.ok, true, JSON.stringify(a));
  return claimId;
}

const agent = (t) => makeContext(t.store, { workspaceId: t.workspaceId, actor: 'agent', clock: t.clock, ids: t.ids });

// --- owner current account -----------------------------------------------------------------------

test('D240 owner account: the claim is credited Dr 2260 / Cr 2850, no payment, idempotent on rows, reason kept', () => {
  const t = setup();
  setSetting(t, 'spesen.owner_account', '2850');
  const { employeeId } = addEmployee(t.ctx, {}, 'o1');
  const claimId = approved(t, employeeId, { amountMinor: 4000 }, 'o1');
  assert.equal(payablesBalance(t.store, t.workspaceId), 4000);

  const preview = reimburseClaim(t.ctx, { claimId, payoutMode: 'owner_account', reason: 'eigene Spesen', idempotencyKey: 'o-prev' });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.confirmed, false);
  assert.equal(claimRow(t.store, t.workspaceId, claimId).status, 'approved', 'a preview writes nothing');

  const r = reimburseClaim(t.ctx, { claimId, payoutMode: 'owner_account', reason: 'eigene Spesen', confirm: true, idempotencyKey: 'o-1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const after = counts(t.store, t.workspaceId);
  assert.equal(after.payments, 0, 'no payment leaves the bank');
  assert.equal(payablesBalance(t.store, t.workspaceId), 0, '2260 nets to zero');
  assert.equal(accountBalance(t.store, t.workspaceId, '2850'), 4000, 'the owner current account is credited');
  assert.equal(vendorApBalance(t.store, t.workspaceId), 0, '2000 is never touched');
  const row = claimRow(t.store, t.workspaceId, claimId);
  assert.equal(row.status, 'reimbursed');
  assert.equal(row.payout_mode, 'owner_account');
  assert.equal(row.payout_reason, 'eigene Spesen');

  const replay = reimburseClaim(t.ctx, { claimId, payoutMode: 'owner_account', reason: 'eigene Spesen', confirm: true, idempotencyKey: 'o-1' });
  assert.equal(replay.ok, true);
  const again = reimburseClaim(t.ctx, { claimId, payoutMode: 'owner_account', reason: 'nochmals', confirm: true, idempotencyKey: 'o-2' });
  assert.equal(again.alreadyReimbursed, true);
  assert.deepEqual(counts(t.store, t.workspaceId), after, 'a second key and a replay add no row');
});

test('D240 owner account: a person only, with a reason, on a named account; each refusal writes nothing', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'o2');
  const claimId = approved(t, employeeId, {}, 'o2');
  const before = counts(t.store, t.workspaceId);
  assert.equal(reimburseClaim(t.ctx, { claimId, payoutMode: 'owner_account', reason: 'x', confirm: true, idempotencyKey: 'n1' }).error, 'needs_setting');
  setSetting(t, 'spesen.owner_account', '2850');
  assert.equal(reimburseClaim(t.ctx, { claimId, payoutMode: 'owner_account', confirm: true, idempotencyKey: 'n2' }).error, 'needs_reason');
  assert.equal(reimburseClaim(agent(t), { claimId, payoutMode: 'owner_account', reason: 'x', confirm: true, idempotencyKey: 'n3' }).error, 'owner_account_person_only');
  setSetting(t, 'spesen.owner_account', '2260');
  assert.equal(reimburseClaim(t.ctx, { claimId, payoutMode: 'owner_account', reason: 'x', confirm: true, idempotencyKey: 'n4' }).error, 'invalid_input');
  setSetting(t, 'spesen.owner_account', '9999');
  assert.equal(reimburseClaim(t.ctx, { claimId, payoutMode: 'owner_account', reason: 'x', confirm: true, idempotencyKey: 'n5' }).error, 'needs_account');
  assert.deepEqual(counts(t.store, t.workspaceId).entries, before.entries);
  assert.equal(claimRow(t.store, t.workspaceId, claimId).status, 'approved');
});

test('D240 owner account: the setting is the default, and reverse takes both postings back (2260 and 2850 at zero)', () => {
  const t = setup();
  setSetting(t, 'spesen.owner_account', '2850');
  setSetting(t, 'spesen.payout_mode', 'owner_account');
  const { employeeId } = addEmployee(t.ctx, {}, 'o3');
  const claimId = approved(t, employeeId, { amountMinor: 5000 }, 'o3');
  const r = reimburseClaim(t.ctx, { claimId, reason: 'Inhaber', confirm: true, idempotencyKey: 'o3-r' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.payoutMode, 'owner_account');
  const rev = reverseClaim(t.ctx, { claimId, reason: 'falsch', idempotencyKey: 'o3-v' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  assert.ok(rev.settlementReversalEntryId);
  assert.equal(claimRow(t.store, t.workspaceId, claimId).status, 'reversed');
  assert.equal(payablesBalance(t.store, t.workspaceId), 0);
  assert.equal(accountBalance(t.store, t.workspaceId, '2850'), 0);
  const entries = counts(t.store, t.workspaceId).entries;
  assert.equal(reverseClaim(t.ctx, { claimId, idempotencyKey: 'o3-v2' }).error, 'already_reversed');
  assert.equal(counts(t.store, t.workspaceId).entries, entries);
});

test('D240 owner account: the settlement id is sealed by a trigger (set once)', () => {
  const t = setup();
  setSetting(t, 'spesen.owner_account', '2850');
  const { employeeId } = addEmployee(t.ctx, {}, 'o4');
  const claimId = approved(t, employeeId, {}, 'o4');
  reimburseClaim(t.ctx, { claimId, payoutMode: 'owner_account', reason: 'x', confirm: true, idempotencyKey: 'o4-r' });
  assert.throws(
    () => t.store.db.prepare("UPDATE expense_claim SET settlement_entry_id = 'other' WHERE id = ?").run(claimId),
    /expense_claim_settlement_entry_immutable/,
  );
});

// --- advances --------------------------------------------------------------------------------------

test('D240 advance: off by default (setting_off), nothing written', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'a0');
  const before = counts(t.store, t.workspaceId);
  const r = payAdvance(t.ctx, { employeeId, amountMinor: 10000, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'a0' });
  assert.equal(r.error, 'setting_off');
  assert.deepEqual(counts(t.store, t.workspaceId), before);
});

test('D240 advance: paid on 2260, offset against the next claim, the rest paid; 2260 nets to zero; idempotent', () => {
  const t = setup();
  setSetting(t, 'spesen.advances', 'on');
  const { employeeId } = addEmployee(t.ctx, {}, 'a1');
  const preview = payAdvance(t.ctx, { employeeId, amountMinor: 3000, bankAccountId: t.bankId, idempotencyKey: 'adv-p' });
  assert.equal(preview.confirmed, false);
  assert.equal(counts(t.store, t.workspaceId).payments, 0);
  const adv = payAdvance(t.ctx, { employeeId, amountMinor: 3000, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'adv-1' });
  assert.equal(adv.ok, true, JSON.stringify(adv));
  const once = counts(t.store, t.workspaceId);
  payAdvance(t.ctx, { employeeId, amountMinor: 3000, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'adv-1' });
  assert.deepEqual(counts(t.store, t.workspaceId), once, 'the replay pays nothing twice');
  assert.equal(payablesBalance(t.store, t.workspaceId), -3000, 'the advance stands on 2260 in the person\'s favour of the company');

  const claimId = approved(t, employeeId, { amountMinor: 5000 }, 'a1');
  const bal = employeeBalances(t.ctx, { employeeId });
  assert.equal(bal.balances[0].owedBaseMinor, 2000, 'owed is the claim less the open advance');
  const prev = reimburseClaim(t.ctx, { claimId, bankAccountId: t.bankId, idempotencyKey: 'a1-prev' });
  assert.equal(prev.preview.amountMinor, 2000);
  assert.equal(prev.preview.advanceOffsetMinor, 3000);
  const r = reimburseClaim(t.ctx, { claimId, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'a1-r' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.advanceOffsetMinor, 3000);
  const payment = t.store.db.prepare('SELECT amount_minor FROM payment WHERE workspace_id = ? AND id = ?').get(t.workspaceId, r.paymentId);
  assert.equal(payment.amount_minor, 2000, 'only the rest is paid');
  assert.equal(payablesBalance(t.store, t.workspaceId), 0);
  assert.equal(vendorApBalance(t.store, t.workspaceId), 0);
  assert.equal(employeeBalances(t.ctx, { employeeId }).balances[0].owedBaseMinor, 0);
});

test('D240 advance: covering the whole claim closes it with no payment; reverse releases the advance', () => {
  const t = setup();
  setSetting(t, 'spesen.advances', 'on');
  const { employeeId } = addEmployee(t.ctx, {}, 'a2');
  payAdvance(t.ctx, { employeeId, amountMinor: 10000, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'a2-adv' });
  const claimId = approved(t, employeeId, { amountMinor: 4000 }, 'a2');
  const paymentsBefore = counts(t.store, t.workspaceId).payments;
  const r = reimburseClaim(t.ctx, { claimId, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'a2-r' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.paymentId, null);
  assert.equal(counts(t.store, t.workspaceId).payments, paymentsBefore, 'nothing leaves the bank');
  assert.equal(claimRow(t.store, t.workspaceId, claimId).status, 'reimbursed');
  assert.equal(employeeBalances(t.ctx, { employeeId }).balances[0].openAdvanceMinor, 6000);

  const rev = reverseClaim(t.ctx, { claimId, idempotencyKey: 'a2-v' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  assert.equal(claimRow(t.store, t.workspaceId, claimId).status, 'reversed');
  assert.equal(employeeBalances(t.ctx, { employeeId }).balances[0].openAdvanceMinor, 10000, 'the advance is open again');
  assert.equal(payablesBalance(t.store, t.workspaceId), -10000, '2260 holds the advance alone');
});

test('D240 advance: a reversed reimbursement payment releases its offset', () => {
  const t = setup();
  setSetting(t, 'spesen.advances', 'on');
  const { employeeId } = addEmployee(t.ctx, {}, 'a3');
  payAdvance(t.ctx, { employeeId, amountMinor: 1000, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'a3-adv' });
  const claimId = approved(t, employeeId, { amountMinor: 4000 }, 'a3');
  const r = reimburseClaim(t.ctx, { claimId, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'a3-r' });
  assert.equal(r.ok, true);
  const back = reversePayment(t.ctx, { paymentId: r.paymentId, intent: 'reverse_payment', idempotencyKey: 'a3-rp' });
  assert.equal(back.ok, true, JSON.stringify(back));
  const row = claimRow(t.store, t.workspaceId, claimId);
  assert.equal(row.status, 'approved');
  assert.equal(row.advance_offset_minor, null);
  assert.equal(employeeBalances(t.ctx, { employeeId }).balances[0].openAdvanceMinor, 1000);
  assert.equal(employeeBalances(t.ctx, { employeeId }).balances[0].owedBaseMinor, 3000);
});

test('D240 advance rows are append-only: an advance never edited, never deleted', () => {
  const t = setup();
  setSetting(t, 'spesen.advances', 'on');
  const { employeeId } = addEmployee(t.ctx, {}, 'a4');
  const adv = payAdvance(t.ctx, { employeeId, amountMinor: 1000, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'a4' });
  assert.throws(() => t.store.db.prepare('UPDATE expense_advance SET amount_minor = 1 WHERE id = ?').run(adv.advanceId), /expense_advance_immutable/);
  assert.throws(() => t.store.db.prepare('DELETE FROM expense_advance WHERE id = ?').run(adv.advanceId), /expense_advance_immutable/);
});

// --- balance -------------------------------------------------------------------------------------

test('D240 balance: per person, self-scoped, §H-TENANT (a second workspace sees none of it)', () => {
  const t = setup();
  const a = addEmployee(t.ctx, { firstName: 'Anna', actorRef: 'anna' }, 'b1');
  const b = addEmployee(t.ctx, { firstName: 'Beat', actorRef: 'beat' }, 'b2');
  approved(t, a.employeeId, { amountMinor: 4000 }, 'b1');
  approved(t, b.employeeId, { amountMinor: 2500 }, 'b2');
  const all = employeeBalances(t.ctx, {});
  assert.equal(all.ok, true);
  const by = Object.fromEntries(all.balances.map((x) => [x.employeeId, x.owedBaseMinor]));
  assert.equal(by[a.employeeId], 4000);
  assert.equal(by[b.employeeId], 2500);
  const roster = listEmployees(t.ctx, {});
  assert.equal(roster.employees.find((e) => e.id === a.employeeId).owedBaseMinor, 4000);

  const self = makeContext(t.store, {
    workspaceId: t.workspaceId,
    actor: 'anna',
    clock: t.clock,
    ids: t.ids,
    capabilities: { assert: (c) => (c === 'hr.read' || c === 'spesen.submit' ? { ok: true } : { ok: false, error: 'permission_denied' }) },
  });
  const own = employeeBalances(self, {});
  assert.deepEqual(own.balances.map((x) => x.employeeId), [a.employeeId]);
  assert.deepEqual(employeeBalances(self, { employeeId: b.employeeId }).balances, []);

  const other = secondWorkspace(t);
  assert.deepEqual(employeeBalances(other.ctx ?? other, { employeeId: a.employeeId }).balances ?? [], []);
});
