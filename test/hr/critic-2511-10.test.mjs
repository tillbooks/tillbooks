// Critic 25.11.2026, area 10 (Expenses, D240): the regression tests for the six findings. Each probe the
// critic wrote is a test here, asserted on ROWS and on the ledger. Synthetic data only.
//
//  P1  self-approval under allow_with_reason needs a reason a person typed (needs_reason, no default text).
//  P2  the claimant's login is stamped at submit; unlinking or relinking the person cannot open the four-eyes
//      door, and a login change is refused while a submitted claim waits (employee_has_open_claim).
//  P4  a foreign receipt takes no Swiss input-tax code from its category (spesen.foreign_receipt_vat, `none`).
//  P5  a km rate other than the category's needs a reason; a higher one warns over_unit_rate.
//  P6  bulk approval never applies one confirmNotClaimant to an unlinked person's claim (needs_single_confirm).
//  F4  reverse_payment of an advance an open claim offset is refused (advance_offset_in_claim).
//  PD  reimburse takes an optional paymentDate (the Payroll critic): the entry and the period check use it.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { approveClaim, approveMany, upsertEmployee, createClaim, upsertLine, submitClaim, reimburseClaim, reverseClaim, payAdvance, employeeBalances } from '../../dist/core/hr/index.js';
import { reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { lockPeriod } from '../../dist/core/ledger/index.js';
import { recordExchangeRate } from '../../dist/core/fx/index.js';
import { setup, addEmployee, submittedClaim, claimRow, accountBalance, counts, payablesBalance } from './support.mjs';

function setSetting(t, key, value) {
  t.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(t.workspaceId, key, JSON.stringify(value), '2026-06-01T00:00:00Z', 'test');
}
const as = (t, actor) => makeContext(t.store, { workspaceId: t.workspaceId, actor, clock: t.clock, ids: t.ids });

// --- P1 -------------------------------------------------------------------------------------------

test('P1 self-approval under allow_with_reason: a blank reason is refused needs_reason, a typed one is kept', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, { actorRef: 'solo' }, 'p1');
  const { claimId } = submittedClaim(t.ctx, employeeId, { claimant: 'solo' }, 'p1c');
  setSetting(t, 'spesen.self_approval', 'allow_with_reason');
  const before = counts(t.store, t.workspaceId);
  const blank = approveClaim(as(t, 'solo'), { claimId, confirm: true, confirmSelfApproval: true, idempotencyKey: 'p1a' });
  assert.equal(blank.error, 'needs_reason', JSON.stringify(blank));
  const spaces = approveClaim(as(t, 'solo'), { claimId, confirm: true, confirmSelfApproval: true, reason: '   ', idempotencyKey: 'p1b' });
  assert.equal(spaces.error, 'needs_reason');
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'a refused approval writes no row');
  assert.equal(claimRow(t.store, t.workspaceId, claimId).status, 'submitted');
  const done = approveClaim(as(t, 'solo'), { claimId, confirm: true, confirmSelfApproval: true, reason: 'Einzelfirma, niemand sonst', idempotencyKey: 'p1c' });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(claimRow(t.store, t.workspaceId, claimId).approval_reason, 'Einzelfirma, niemand sonst');
});

// --- P2 -------------------------------------------------------------------------------------------

test('P2 the claimant`s login is stamped at submit: relinking the person never lets them approve their own claim', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, { actorRef: 'anna' }, 'p2');
  // Bob drafts Anna's claim, so the creator check alone would not see Anna.
  const { claimId } = submittedClaim(t.ctx, employeeId, { claimant: 'bob' }, 'p2c');
  assert.equal(claimRow(t.store, t.workspaceId, claimId).claimant_actor, 'anna', 'the login is stamped at submit');
  assert.equal(approveClaim(as(t, 'anna'), { claimId, confirm: true, idempotencyKey: 'p2a0' }).error, 'self_approval');

  // Anna (hr.manage) cannot move the login while the claim waits for a decision.
  const relink = upsertEmployee(as(t, 'anna'), { employee: { id: employeeId, actorRef: 'ghost' }, idempotencyKey: 'p2u' });
  assert.equal(relink.error, 'employee_has_open_claim', JSON.stringify(relink));
  assert.deepEqual(relink.claimIds, [claimId]);
  const unlink = upsertEmployee(as(t, 'anna'), { employee: { id: employeeId, actorRef: null }, idempotencyKey: 'p2u2' });
  assert.equal(unlink.error, 'employee_has_open_claim');
  // Any other field still changes, and the same login is no change.
  assert.equal(upsertEmployee(as(t, 'anna'), { employee: { id: employeeId, actorRef: 'anna', employmentPct: 60 }, idempotencyKey: 'p2u3' }).ok, true);

  // Even when the roster row moves under the guard (a book written before it), the stamp still decides.
  t.store.db.prepare("UPDATE employee SET actor_ref = 'ghost' WHERE workspace_id = ? AND id = ?").run(t.workspaceId, employeeId);
  const after = approveClaim(as(t, 'anna'), { claimId, confirm: true, idempotencyKey: 'p2a1' });
  assert.equal(after.error, 'self_approval', JSON.stringify(after));
  t.store.db.prepare('UPDATE employee SET actor_ref = NULL WHERE workspace_id = ? AND id = ?').run(t.workspaceId, employeeId);
  assert.equal(approveClaim(as(t, 'anna'), { claimId, confirm: true, confirmNotClaimant: true, idempotencyKey: 'p2a2' }).error, 'self_approval', 'confirmNotClaimant cannot override the stamp');
  assert.equal(claimRow(t.store, t.workspaceId, claimId).status, 'submitted');
  // A colleague approves; the stamp names the claimant, so no confirmNotClaimant is asked.
  const carla = approveClaim(as(t, 'carla'), { claimId, confirm: true, idempotencyKey: 'p2a3' });
  assert.equal(carla.ok, true, JSON.stringify(carla));
  // Decided: the login may move again.
  assert.equal(upsertEmployee(as(t, 'anna'), { employee: { id: employeeId, actorRef: 'anna2' }, idempotencyKey: 'p2u4' }).ok, true);
});

test('P2 sweep: bulk approval rides the same stamp', () => {
  const t = setup();
  setSetting(t, 'spesen.bulk_approve', 'on');
  const { employeeId } = addEmployee(t.ctx, { actorRef: 'anna' }, 'p2b');
  const { claimId } = submittedClaim(t.ctx, employeeId, { claimant: 'bob' }, 'p2bc');
  t.store.db.prepare('UPDATE employee SET actor_ref = NULL WHERE workspace_id = ? AND id = ?').run(t.workspaceId, employeeId);
  const r = approveMany(as(t, 'anna'), { claimIds: [claimId], confirm: true, confirmNotClaimant: true, idempotencyKey: 'p2b' });
  assert.equal(r.results[0].error, 'self_approval', JSON.stringify(r));
});

// --- P4 -------------------------------------------------------------------------------------------

function eurMeal(t, key) {
  assert.equal(recordExchangeRate(t.ctx, { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-06-15', idempotencyKey: `${key}-r` }).ok, true);
  const { employeeId } = addEmployee(t.ctx, {}, key);
  const cl = as(t, 'claimant');
  const c = hrCreate(cl, employeeId, key);
  const l = upsertLine(cl, { claimId: c, line: { expenseDate: '2026-06-15', category: 'meals', amountMinor: 4000, currency: 'EUR', ownNote: 'Restaurant Berlin' }, idempotencyKey: `${key}-l` });
  assert.equal(l.ok, true, JSON.stringify(l));
  return { claimId: c, line: l, row: t.store.db.prepare('SELECT tax_code, warnings_json FROM expense_line WHERE id = ?').get(l.lineId) };
}
function hrCreate(ctx, employeeId, key) {
  const c = createClaim(ctx, { employeeId, title: 'Berlin', idempotencyKey: `${key}-c` });
  assert.equal(c.ok, true, JSON.stringify(c));
  return c.claimId;
}

test('P4 spesen.foreign_receipt_vat none (default): a EUR receipt takes no Swiss input-tax code from its category', () => {
  const t = setup();
  const { claimId, row } = eurMeal(t, 'p4');
  assert.equal(row.tax_code, null, 'no Vorsteuer on a foreign receipt');
  assert.equal(submitClaim(as(t, 'claimant'), { claimId, idempotencyKey: 'p4s' }).ok, true);
  const a = approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'p4a' });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), 0);
  assert.equal(accountBalance(t.store, t.workspaceId, '1171'), 0);
  assert.equal(payablesBalance(t.store, t.workspaceId), 3800, '2260 owes the whole CHF amount');
});

test('P4 a code the user names on a foreign line stays (with the foreign_vat warning); category_code keeps the old rule', () => {
  const t = setup();
  assert.equal(recordExchangeRate(t.ctx, { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-06-15', idempotencyKey: 'p4b-r' }).ok, true);
  const { employeeId } = addEmployee(t.ctx, {}, 'p4b');
  const cl = as(t, 'claimant');
  const c = hrCreate(cl, employeeId, 'p4b');
  const named = upsertLine(cl, { claimId: c, line: { expenseDate: '2026-06-15', category: 'meals', amountMinor: 4000, currency: 'EUR', taxCode: 'VST-I', ownNote: 'Bezugsteuer-Fall' }, idempotencyKey: 'p4b-l' });
  assert.equal(named.ok, true, JSON.stringify(named));
  assert.equal(t.store.db.prepare('SELECT tax_code FROM expense_line WHERE id = ?').get(named.lineId).tax_code, 'VST-I');
  assert.ok(named.warnings.includes('foreign_vat'));

  setSetting(t, 'spesen.foreign_receipt_vat', 'category_code');
  const old = upsertLine(cl, { claimId: c, line: { expenseDate: '2026-06-15', category: 'meals', amountMinor: 3000, currency: 'EUR', ownNote: 'Restaurant' }, idempotencyKey: 'p4b-l2' });
  assert.equal(old.ok, true, JSON.stringify(old));
  assert.notEqual(t.store.db.prepare('SELECT tax_code FROM expense_line WHERE id = ?').get(old.lineId).tax_code, null, 'category_code: the category code applies');
  assert.ok(old.warnings.includes('foreign_vat'), 'and the warning stays');
});

// --- P5 -------------------------------------------------------------------------------------------

test('P5 a km rate above the category`s needs a reason and warns over_unit_rate; the category rate needs none', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'p5');
  const cl = as(t, 'claimant');
  const c = createClaim(cl, { employeeId, title: 'Fahrt', idempotencyKey: 'p5c' });
  const line = { expenseDate: '2026-06-15', category: 'car_km', quantity: 100, unitPriceMinor: 500, description: 'Kunde' };
  const before = counts(t.store, t.workspaceId);
  const refused = upsertLine(cl, { claimId: c.claimId, line, idempotencyKey: 'p5l' });
  assert.equal(refused.error, 'needs_reason', JSON.stringify(refused));
  assert.equal(refused.field, 'unitPriceReason');
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'nothing written');
  const ok = upsertLine(cl, { claimId: c.claimId, line: { ...line, unitPriceReason: 'Transporter, Reglement Art. 4' }, idempotencyKey: 'p5l2' });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.ok(ok.warnings.includes('over_unit_rate'));
  const row = t.store.db.prepare('SELECT amount_minor, unit_price_minor, unit_price_reason, warnings_json FROM expense_line WHERE id = ?').get(ok.lineId);
  assert.equal(row.amount_minor, 50000);
  assert.equal(row.unit_price_reason, 'Transporter, Reglement Art. 4');
  assert.match(row.warnings_json, /over_unit_rate/);
  // The category rate (named or not) needs no reason.
  const plain = upsertLine(cl, { claimId: c.claimId, line: { expenseDate: '2026-06-15', category: 'car_km', quantity: 10, description: 'Kunde' }, idempotencyKey: 'p5l3' });
  assert.equal(plain.ok, true, JSON.stringify(plain));
  assert.ok(!plain.warnings.includes('over_unit_rate'));
  // An edit that keeps the price the line was written with needs no new reason (sp-km-dated).
  const keep = upsertLine(cl, { claimId: c.claimId, line: { ...line, lineId: ok.lineId, quantity: 120 }, idempotencyKey: 'p5l4' });
  assert.equal(keep.ok, true, JSON.stringify(keep));
});

// --- P6 -------------------------------------------------------------------------------------------

test('P6 bulk approval skips an unlinked person`s claim (needs_single_confirm) and approves the linked one', () => {
  const t = setup();
  setSetting(t, 'spesen.bulk_approve', 'on');
  const e1 = addEmployee(t.ctx, { actorRef: null, name: 'A' }, 'p6a');
  const e2 = addEmployee(t.ctx, { actorRef: null, name: 'B' }, 'p6b');
  const e3 = addEmployee(t.ctx, { actorRef: 'dora', name: 'D' }, 'p6d');
  const c1 = submittedClaim(t.ctx, e1.employeeId, { claimant: 'bk' }, 'p6c1');
  const c2 = submittedClaim(t.ctx, e2.employeeId, { claimant: 'bk' }, 'p6c2');
  const c3 = submittedClaim(t.ctx, e3.employeeId, { claimant: 'bk' }, 'p6c3');
  const r = approveMany(as(t, 'carla'), { claimIds: [c1.claimId, c2.claimId, c3.claimId], confirm: true, confirmNotClaimant: true, idempotencyKey: 'p6' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.approved, 1);
  assert.equal(r.results.find((x) => x.claimId === c1.claimId).error, 'needs_single_confirm');
  assert.equal(r.results.find((x) => x.claimId === c2.claimId).error, 'needs_single_confirm');
  assert.equal(claimRow(t.store, t.workspaceId, c1.claimId).status, 'submitted');
  assert.equal(claimRow(t.store, t.workspaceId, c3.claimId).status, 'approved');
  // One at a time, the confirmation still works.
  assert.equal(approveClaim(as(t, 'carla'), { claimId: c1.claimId, confirm: true, confirmNotClaimant: true, idempotencyKey: 'p6s' }).ok, true);
});

// --- F4 -------------------------------------------------------------------------------------------

test('F4 reverse_payment of an advance a claim offset is refused advance_offset_in_claim; reversing the claim first frees it', () => {
  const t = setup();
  setSetting(t, 'spesen.advances', 'on');
  const { employeeId } = addEmployee(t.ctx, {}, 'f4');
  const adv = payAdvance(t.ctx, { employeeId, amountMinor: 10000, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'f4-adv' });
  assert.equal(adv.ok, true, JSON.stringify(adv));
  const { claimId } = submittedClaim(t.ctx, employeeId, { amountMinor: 4000 }, 'f4c');
  assert.equal(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'f4-ap' }).ok, true);
  const r = reimburseClaim(t.ctx, { claimId, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'f4-r' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(claimRow(t.store, t.workspaceId, claimId).status, 'reimbursed');

  const before = counts(t.store, t.workspaceId);
  const refused = reversePayment(t.ctx, { paymentId: adv.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'f4-rp' });
  assert.equal(refused.error, 'advance_offset_in_claim', JSON.stringify(refused));
  assert.deepEqual(refused.claimIds, [claimId]);
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'nothing written');
  assert.equal(claimRow(t.store, t.workspaceId, claimId).status, 'reimbursed');

  // The way out: reverse the claim (it releases the offset), then the advance payment.
  assert.equal(reverseClaim(t.ctx, { claimId, idempotencyKey: 'f4-v' }).ok, true);
  const back = reversePayment(t.ctx, { paymentId: adv.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'f4-rp2' });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(employeeBalances(t.ctx, { employeeId }).balances[0].openAdvanceMinor, 0);
  assert.equal(payablesBalance(t.store, t.workspaceId), 0, '2260 nets to zero');
});

// --- PD (the Payroll critic) ------------------------------------------------------------------------

test('PD reimburse paymentDate: the payment entry is dated on it, a locked period on it is refused, default today', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'pd');
  const approve = (key) => {
    const { claimId } = submittedClaim(t.ctx, employeeId, { amountMinor: 4000 }, key);
    assert.equal(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: `${key}-ap` }).ok, true);
    return claimId;
  };
  const entryDate = (paymentId) => t.store.db
    .prepare('SELECT e.date AS date FROM payment p JOIN journal_entry e ON e.id = p.journal_entry_id WHERE p.workspace_id = ? AND p.id = ?')
    .get(t.workspaceId, paymentId).date;
  const today = t.ctx.clock.now().slice(0, 10);

  const c1 = approve('pd1');
  const dated = reimburseClaim(t.ctx, { claimId: c1, bankAccountId: t.bankId, paymentDate: '2026-04-30', confirm: true, idempotencyKey: 'pd1-r' });
  assert.equal(dated.ok, true, JSON.stringify(dated));
  assert.equal(entryDate(dated.paymentId), '2026-04-30');

  const c2 = approve('pd2');
  const plain = reimburseClaim(t.ctx, { claimId: c2, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'pd2-r' });
  assert.equal(plain.ok, true, JSON.stringify(plain));
  assert.equal(entryDate(plain.paymentId), today, 'default: today');

  const c3 = approve('pd3');
  assert.equal(reimburseClaim(t.ctx, { claimId: c3, bankAccountId: t.bankId, paymentDate: '30.04.2026', confirm: true, idempotencyKey: 'pd3-x' }).error, 'invalid_input');
  assert.equal(lockPeriod(t.ctx, { period: '2026-03', kind: 'hard', idempotencyKey: 'pd-lock' }).ok, true);
  const before = counts(t.store, t.workspaceId);
  const locked = reimburseClaim(t.ctx, { claimId: c3, bankAccountId: t.bankId, paymentDate: '2026-03-31', confirm: true, idempotencyKey: 'pd3-r' });
  assert.equal(locked.error, 'period_locked', JSON.stringify(locked));
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'nothing written');
  assert.equal(claimRow(t.store, t.workspaceId, c3).status, 'approved');
});
