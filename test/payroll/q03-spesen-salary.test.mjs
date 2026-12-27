// Q03 lo-use-spesen-salary: Spesen paid with the salary. Under `payroll.spesen_with_salary=on` (default off) the
// net-pay run pays each person's approved Spesen claims to the salary IBAN, one transfer per claim in the same
// pain.001, and settles each claim through area 10's own reimbursement (A14 payment, Debit 2260 / Credit bank).
// The money invariants are asserted on ROWS: off changes nothing, a preview writes nothing, a replay pays no claim
// twice, a claim paid elsewhere meanwhile is never paid again, the link rows are append-only, and a second
// workspace sees nothing. A reversed claim payment reopens the claim (area 10's seam) and the next run pays it.
//
// SYNTHETIC BY CONSTRUCTION: invented people, claims, amounts and mod-97 IBANs (`payout-support.mjs`).

import test from 'node:test';
import assert from 'node:assert/strict';

import { world, addEmployee, capCtx, secondWorkspace, must, setSetting, counts, debitBalance, xmlOf, IBAN_A, IBAN_B } from './payout-support.mjs';
import { payrollPayoutProfileSet, payrollAdvancePost, payrollNetPay, listPayrollNetPayRuns } from '../../dist/core/payroll/payout.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { validatePain001 } from '../../dist/core/banking/pain001.js';
import { approveClaim, reimburseClaim, payAdvance } from '../../dist/core/hr/index.js';
import { reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { submittedClaim } from '../hr/support.mjs';

const NOV = '2026-11';
const DEC = '2026-12';

/** Two people with salary IBANs; Lena has an approved claim of CHF 40.00. */
function seeded(opts = {}) {
  const t = world();
  const a = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'sa').employeeId;
  const b = addEmployee(t.ctx, { firstName: 'Noah', lastName: 'Muster', name: 'Noah Muster' }, 'sb').employeeId;
  must(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: IBAN_A, idempotencyKey: 'spa' }), 'profile a');
  must(payrollPayoutProfileSet(t.ctx, { employeeId: b, iban: IBAN_B, idempotencyKey: 'spb' }), 'profile b');
  const { claimId } = submittedClaim(t.ctx, a, { title: 'Reise Bern', amountMinor: 4000 }, 'sc1');
  must(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'sc1-ap' }), 'approve');
  if (opts.on !== false) setSetting(t.ctx, 'payroll.spesen_with_salary', 'on');
  return { t, a, b, claimId };
}

function claimRow(t, id) {
  return t.store.db.prepare('SELECT status, payment_id FROM expense_claim WHERE workspace_id = ? AND id = ?').get(t.workspaceId, id);
}

function rows(t) {
  const one = (sql) => t.store.db.prepare(sql).get(t.workspaceId).n;
  return {
    ...counts(t.store, t.workspaceId),
    payments: one('SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ?'),
    links: one('SELECT COUNT(*) AS n FROM payroll_net_pay_claims WHERE workspace_id = ?'),
  };
}

function run(t, a, b, extra = {}) {
  return { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 500000 }, { employeeId: b, netMinor: 400000 }], ...extra };
}

test('Q03 spesen-salary: off by default, the run pays the wages only and the claim stays approved', () => {
  const { t, a, b, claimId } = seeded({ on: false });
  const res = must(payrollNetPay(t.ctx, run(t, a, b, { confirm: true, idempotencyKey: 'off-1' })), 'run');
  assert.equal(res.run.nbOfTxs, 2);
  assert.equal(res.run.totalSpesenMinor, 0);
  assert.equal(res.run.spesenPayments, undefined);
  assert.equal(claimRow(t, claimId).status, 'approved');
  assert.equal(rows(t).links, 0);
  assert.equal(debitBalance(t.store, t.workspaceId, '1020'), -900000, 'only the wages leave the bank');
});

test('Q03 spesen-salary: the preview shows one Spesen transfer per claim and writes nothing', () => {
  const { t, a, b, claimId } = seeded();
  const before = rows(t);
  const p = must(payrollNetPay(t.ctx, run(t, a, b, { idempotencyKey: 'pv-1' })), 'preview').preview;
  assert.equal(p.totalSpesenMinor, 4000);
  assert.equal(p.fileTotalMinor, 904000);
  assert.equal(p.nbOfTxs, 3);
  const spesen = p.transfers.filter((x) => x.kind === 'spesen');
  assert.equal(spesen.length, 1);
  assert.equal(spesen[0].claimId, claimId);
  assert.equal(spesen[0].creditorIban, IBAN_A, 'the Spesen go to the salary IBAN');
  assert.equal(spesen[0].reference, 'Spesen Reise Bern');
  assert.deepEqual(p.spesenPayments.map((s) => [s.claimId, s.amountMinor]), [[claimId, 4000]]);
  // The run's own entry credits the bank with the wage part only; the claim's payment credits the rest.
  assert.equal(p.posting.at(-1).creditMinor, 900000);
  assert.deepEqual(rows(t), before, 'a preview writes no row');
  assert.equal(claimRow(t, claimId).status, 'approved');
});

test('Q03 spesen-salary: confirm pays the claim in the same pain.001 and settles it through its own reimbursement on 2260', () => {
  const { t, a, b, claimId } = seeded();
  const before = rows(t);
  const res = must(payrollNetPay(t.ctx, run(t, a, b, { confirm: true, idempotencyKey: 'ok-1' })), 'run');
  const xml = xmlOf(res);
  assert.equal(validatePain001(xml).ok, true);
  assert.match(xml, /<NbOfTxs>3<\/NbOfTxs>/);
  assert.match(xml, /<CtrlSum>9040\.00<\/CtrlSum>/);
  assert.match(xml, /<Ustrd>Spesen Reise Bern<\/Ustrd>/);
  const claim = claimRow(t, claimId);
  assert.equal(claim.status, 'reimbursed');
  assert.ok(claim.payment_id, 'the claim names its A14 payment');
  const after = rows(t);
  assert.equal(after.runs, before.runs + 1);
  assert.equal(after.items, before.items + 3);
  assert.equal(after.payments, before.payments + 1, 'one payment per claim');
  assert.equal(after.entries, before.entries + 2, 'the run entry and the claim payment');
  assert.equal(after.links, before.links + 1);
  assert.equal(debitBalance(t.store, t.workspaceId, '1020'), -904000, 'the bank pays wages and Spesen, the file total');
  // 2260 carries the net-pay clearing debit; the claim's 4000 credit (approve) and debit (payment) net to zero.
  assert.equal(debitBalance(t.store, t.workspaceId, '2260'), 900000);
  const listed = must(listPayrollNetPayRuns(t.ctx), 'list').runs[0];
  const sp = listed.transfers.find((x) => x.kind === 'spesen');
  assert.equal(sp.claim.claimId, claimId);
  assert.equal(sp.claim.paymentId, claim.payment_id);
  assert.equal(sp.claim.paymentStatus, 'posted');
});

test('Q03 spesen-salary: a replay under the same key pays no claim twice and writes no row', () => {
  const { t, a, b } = seeded();
  const input = run(t, a, b, { confirm: true, idempotencyKey: 'rp-1' });
  const first = must(payrollNetPay(t.ctx, input), 'first');
  const mid = rows(t);
  const again = must(payrollNetPay(t.ctx, input), 'replay');
  assert.equal(again.runId, first.runId);
  assert.deepEqual(rows(t), mid, 'the replay creates no run, item, payment, entry or link');
});

test('Q03 spesen-salary: a claim reimbursed on its own after the preview is not paid again by the run', () => {
  const { t, a, b, claimId } = seeded();
  const preview = must(payrollNetPay(t.ctx, run(t, a, b, { idempotencyKey: 'race-1' })), 'preview');
  assert.equal(preview.preview.totalSpesenMinor, 4000);
  must(reimburseClaim(t.ctx, { claimId, bankAccountId: t.acc('1020'), confirm: true, idempotencyKey: 'own-rb' }), 'own reimbursement');
  const paymentsBefore = rows(t).payments;
  const res = must(payrollNetPay(t.ctx, run(t, a, b, { confirm: true, idempotencyKey: 'race-1' })), 'confirm');
  assert.equal(res.run.totalSpesenMinor, 0, 'the confirm re-reads the claims: nothing left to pay');
  assert.equal(res.run.nbOfTxs, 2);
  assert.equal(rows(t).payments, paymentsBefore, 'no second payment of the claim');
  assert.equal(rows(t).links, 0);
});

test('Q03 spesen-salary: a reversed claim payment reopens the claim and the next month pays it once more', () => {
  const { t, a, b, claimId } = seeded();
  must(payrollNetPay(t.ctx, run(t, a, b, { confirm: true, idempotencyKey: 'rv-1' })), 'nov');
  const paymentId = claimRow(t, claimId).payment_id;
  must(reversePayment(t.ctx, { paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rv-pay' }), 'reverse payment');
  assert.equal(claimRow(t, claimId).status, 'approved', 'area 10 reopens the claim');
  const nov = must(listPayrollNetPayRuns(t.ctx, { runMonth: NOV }), 'list').runs[0];
  assert.equal(nov.transfers.find((x) => x.kind === 'spesen').claim.paymentStatus, 'reversed');
  const dec = must(payrollNetPay(t.ctx, run(t, a, b, { runMonth: DEC, confirm: true, idempotencyKey: 'rv-2' })), 'dec');
  assert.equal(dec.run.totalSpesenMinor, 4000);
  assert.equal(claimRow(t, claimId).status, 'reimbursed');
  assert.equal(rows(t).links, 2, 'each payment of the claim is its own link row');
});

test('Q03 spesen-salary: without spesen.approve, or without a vendor contact, the claim stays open and the preview says why', () => {
  const { t, a, b, claimId } = seeded();
  const clerk = capCtx(t, 'payroll-clerk', ['hr.payroll', 'hr.read', 'post', 'pay', 'read_master_data']);
  const p = must(payrollNetPay(clerk, run(t, a, b, { idempotencyKey: 'cap-1' })), 'preview');
  assert.equal(p.preview.totalSpesenMinor, 0);
  const w = p.warnings.find((x) => x.code === 'spesen_left_open');
  assert.deepEqual(w.claims, [{ employeeId: a, claimId, reason: 'needs_spesen_approve' }]);

  const c = addEmployee(t.ctx, { firstName: 'Mia', lastName: 'Probe', contactId: null }, 'sn').employeeId;
  must(payrollPayoutProfileSet(t.ctx, { employeeId: c, iban: IBAN_B, idempotencyKey: 'spc' }), 'profile c');
  const ins = t.store.db.prepare('SELECT id FROM expense_claim WHERE workspace_id = ? AND id = ?').get(t.workspaceId, claimId);
  assert.ok(ins);
  // A claim of a person without a vendor contact is listed as left open, never paid to a guessed payee.
  t.store.db
    .prepare("INSERT INTO expense_claim (id, workspace_id, employee_id, title, status, currency, total_base_minor, created_at) VALUES ('clm-nc', ?, ?, 'Kurs', 'approved', 'CHF', 2500, '2026-11-01T00:00:00Z')")
    .run(t.workspaceId, c);
  const p2 = must(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: c, netMinor: 300000 }], idempotencyKey: 'nc-1' }), 'preview nc');
  assert.equal(p2.preview.totalSpesenMinor, 0);
  assert.deepEqual(p2.warnings.find((x) => x.code === 'spesen_left_open').claims, [{ employeeId: c, claimId: 'clm-nc', reason: 'needs_employee_contact' }]);
});

test('Q03 spesen-salary: the link rows are append-only and a second workspace sees none (§H-TENANT)', () => {
  const { t, a, b } = seeded();
  must(payrollNetPay(t.ctx, run(t, a, b, { confirm: true, idempotencyKey: 'tn-1' })), 'run');
  assert.throws(() => t.store.db.prepare('UPDATE payroll_net_pay_claims SET amount_minor = 1 WHERE workspace_id = ?').run(t.workspaceId), /payroll_payout_immutable/);
  assert.throws(() => t.store.db.prepare('DELETE FROM payroll_net_pay_claims WHERE workspace_id = ?').run(t.workspaceId), /payroll_payout_immutable/);
  const other = secondWorkspace(t);
  const n = t.store.db.prepare('SELECT COUNT(*) AS n FROM payroll_net_pay_claims WHERE workspace_id = ?').get(other.workspaceId).n;
  assert.equal(n, 0);
  assert.equal(must(listPayrollNetPayRuns(other.ctx), 'other').runs.length, 0);
});

// --- critic 25.11.2026, area 12 (D242) ---------------------------------------------------------------------

test('Q03 spesen-salary (critic 25.11): the claim payment is dated on the pay day, the same day as the run entry', () => {
  const { t, a, b, claimId } = seeded();
  const res = must(payrollNetPay(t.ctx, run(t, a, b, { runMonth: DEC, confirm: true, idempotencyKey: 'dt-1' })), 'run');
  const exec = res.run.executionDate;
  const runDate = t.store.db.prepare('SELECT date FROM journal_entry WHERE id = ?').get(res.entryId).date;
  assert.equal(runDate, exec, 'the run entry is dated on the pay day');
  assert.notEqual(exec, t.ctx.clock.now().slice(0, 10), 'the fixture pays on a day other than today');
  const pay = t.store.db
    .prepare('SELECT p.date, e.date AS entry_date FROM payment p JOIN journal_entry e ON e.id = p.journal_entry_id WHERE p.workspace_id = ? AND p.id = ?')
    .get(t.workspaceId, claimRow(t, claimId).payment_id);
  assert.equal(pay.date, exec, 'one pain.001 transfer is booked on one date: the pay day');
  assert.equal(pay.entry_date, exec);
});

test('Q03 spesen-salary (critic 25.11): the preview names the payable account the reimbursement clears (spesen.payable_account)', async () => {
  const { createAccount } = await import('../../dist/core/accounts/index.js');
  const t = world();
  must(createAccount(t.ctx, { number: '2261', name: 'Spesen Mitarbeitende', type: 'liability', idempotencyKey: 'acc-2261' }), 'account 2261');
  setSetting(t.ctx, 'spesen.payable_account', '2261');
  const a = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'sa').employeeId;
  must(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: IBAN_A, idempotencyKey: 'spa' }), 'profile a');
  const { claimId } = submittedClaim(t.ctx, a, { title: 'Reise Bern', amountMinor: 4000 }, 'sc1');
  must(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'sc1-ap' }), 'approve');
  setSetting(t.ctx, 'payroll.spesen_with_salary', 'on');
  const p = must(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 500000 }], idempotencyKey: 'pa-1' }), 'preview').preview;
  assert.equal(p.spesenPayments[0].debitAccountNumber, '2261', 'the preview shows the account the inner write debits');
});

// Critic 25.11 RC2 (the Payroll/Expenses seam): under `spesen.advances=on` the reimbursement offsets the
// person's open expense advance and pays only the rest. The run's Spesen transfer must be that rest, the same
// figure `reimburseClaim` books, or the file pays the advance a second time.
function advanced(advanceMinor, claims) {
  const t = world();
  const a = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'sa').employeeId;
  must(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: IBAN_A, idempotencyKey: 'spa' }), 'profile a');
  setSetting(t.ctx, 'spesen.advances', 'on');
  if (advanceMinor > 0) must(payAdvance(t.ctx, { employeeId: a, amountMinor: advanceMinor, bankAccountId: t.acc('1020'), confirm: true, idempotencyKey: 'adv' }), 'advance');
  const ids = claims.map((amountMinor, i) => {
    const { claimId } = submittedClaim(t.ctx, a, { title: `Reise ${i + 1}`, amountMinor }, `sc${i + 1}`);
    must(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: `sc${i + 1}-ap` }), 'approve');
    return claimId;
  });
  setSetting(t.ctx, 'payroll.spesen_with_salary', 'on');
  return { t, a, ids, input: (extra) => ({ runMonth: DEC, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 500000 }], ...extra }) };
}

function linkAmounts(t) {
  return t.store.db.prepare('SELECT claim_id, amount_minor FROM payroll_net_pay_claims WHERE workspace_id = ? ORDER BY created_at, id').all(t.workspaceId).map((r) => [r.claim_id, r.amount_minor]);
}

test('Q03 spesen-salary (critic 25.11 RC2): an open expense advance is offset, the file pays only the rest', () => {
  const { t, ids, input } = advanced(1500, [4000]);
  const bank0 = debitBalance(t.store, t.workspaceId, '1020');
  const p = must(payrollNetPay(t.ctx, input({ idempotencyKey: 'rc2-pv' })), 'preview').preview;
  assert.equal(p.totalSpesenMinor, 2500, 'claim 4000 less the advance 1500');
  assert.equal(p.fileTotalMinor, 502500);
  assert.deepEqual(p.transfers.filter((x) => x.kind === 'spesen').map((x) => x.amountMinor), [2500]);
  assert.deepEqual(p.spesenPayments.map((s) => [s.claimId, s.amountMinor, s.claimTotalMinor, s.advanceOffsetMinor]), [[ids[0], 2500, 4000, 1500]]);
  const res = must(payrollNetPay(t.ctx, input({ confirm: true, idempotencyKey: 'rc2-run' })), 'run');
  assert.match(xmlOf(res), /<CtrlSum>5025\.00<\/CtrlSum>/);
  assert.equal(debitBalance(t.store, t.workspaceId, '1020') - bank0, -502500, 'the books move the bank by the file total');
  assert.deepEqual(linkAmounts(t), [[ids[0], 2500]], 'the link records what the claim payment paid');
  const pay = t.store.db.prepare('SELECT p.amount_minor FROM payment p JOIN expense_claim c ON c.payment_id = p.id WHERE c.workspace_id = ? AND c.id = ?').get(t.workspaceId, ids[0]);
  assert.equal(pay.amount_minor, 2500);
});

test('Q03 spesen-salary (critic 25.11 RC2): a claim the advance covers in full gets no transfer and stays open; the next claim takes the rest', () => {
  const { t, ids, input } = advanced(1500, [1000, 4000]);
  const p = must(payrollNetPay(t.ctx, input({ idempotencyKey: 'full-pv' })), 'preview');
  // The covered claim is left for expense_claim_reimburse (it closes there on the advance, nothing leaves the
  // bank), so the run never settles it and the advance offsets the next claim instead.
  assert.deepEqual(p.preview.transfers.filter((x) => x.kind === 'spesen').map((x) => [x.claimId, x.amountMinor]), [[ids[1], 2500]]);
  const left = p.warnings.find((w) => w.code === 'spesen_left_open').claims;
  assert.deepEqual(left.map((c) => [c.claimId, c.reason]), [[ids[0], 'covered_by_advance']]);
  const res = must(payrollNetPay(t.ctx, input({ confirm: true, idempotencyKey: 'full-run' })), 'run');
  assert.equal(res.run.totalSpesenMinor, 2500);
  assert.deepEqual(linkAmounts(t), [[ids[1], 2500]]);
  assert.equal(claimRow(t, ids[0]).status, 'approved');
  assert.equal(claimRow(t, ids[1]).status, 'reimbursed');
});

test('Q03 spesen-salary (critic 25.11 RC2): a single claim the advance covers in full puts no Spesen line on the file', () => {
  const { t, ids, input } = advanced(5000, [4000]);
  const p = must(payrollNetPay(t.ctx, input({ idempotencyKey: 'cov-pv' })), 'preview').preview;
  assert.equal(p.totalSpesenMinor, 0);
  assert.equal(p.transfers.filter((x) => x.kind === 'spesen').length, 0);
  assert.equal(p.spesenPayments, undefined);
  must(payrollNetPay(t.ctx, input({ confirm: true, idempotencyKey: 'cov-run' })), 'run');
  assert.deepEqual(linkAmounts(t), []);
  assert.equal(claimRow(t, ids[0]).status, 'approved');
});

test('Q03 spesen-salary (critic 25.11 RC2): advances on but none open pays the full claim', () => {
  const { t, ids, input } = advanced(0, [4000]);
  const res = must(payrollNetPay(t.ctx, input({ confirm: true, idempotencyKey: 'none-run' })), 'run');
  assert.equal(res.run.totalSpesenMinor, 4000);
  assert.deepEqual(linkAmounts(t), [[ids[0], 4000]]);
});

test('Lohn L4 (R-L94): the Spesen of a person whose whole wage goes to an advance are wired; the run entry has no bank line', () => {
  const { t, a, claimId } = seeded();
  setSetting(t.ctx, 'payroll.advances', 'on');
  must(createAccount(t.ctx, { number: '1140', name: 'Vorschüsse', type: 'asset', idempotencyKey: 'acc-1140' }), 'account');
  must(payrollAdvancePost(t.ctx, { employeeId: a, amountMinor: 9000, date: '2026-11-02', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'adv' }), 'advance');
  const res = must(payrollNetPay(t.ctx, { runMonth: NOV, bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 5000 }], confirm: true, idempotencyKey: 'only-spesen' }), 'run');
  assert.deepEqual([res.run.nbOfTxs, res.run.fileTotalMinor, res.run.totalOffsetMinor, res.run.posting.length], [1, 4000, 5000, 2]);
  assert.equal(claimRow(t, claimId).status, 'reimbursed');
  assert.equal(debitBalance(t.store, t.workspaceId, '1020'), -13000);
});
