// US-E02.14 (spesen-1): the private part of a bill the company card paid. The person owes it: it is no cost and carries
// no VAT, it lowers what the claim pays them, and below zero it is a debt that comes back with the next claim or as money.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeContext } from '../../dist/core/context.js';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { approveClaim, claimsForPaymentRun, createClaim, employeeBalances, getClaim, reimburseClaim, reverseClaim, settleDebt, splitLine, submitClaim, upsertLine } from '../../dist/core/hr/index.js';
import { addEmployee, secondWorkspace, setup } from './support.mjs';

let n = 0;
const key = () => `pp-${++n}`;
const ok = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r; };

function world(opts = {}) {
  const t = setup();
  const set = (k, value) => t.store.db.prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)').run(t.workspaceId, k, JSON.stringify(value), '2026-06-01T00:00:00Z', 'test');
  set('spesen.card_paid_by', 'on');
  set('spesen.card_account', '1000');
  set('spesen.eigenbeleg_max_minor', 100000);
  if (opts.debt) set('spesen.person_debt', opts.debt);
  const { employeeId } = addEmployee(t.ctx, {}, key());
  const claimant = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'claimant', clock: t.ctx.clock, ids: t.ctx.ids });
  const line = (claimId, l) => upsertLine(claimant, { claimId, line: { expenseDate: '2026-06-15', category: 'lodging', taxCode: null, ownNote: 'Beleg im Ordner', ...l }, idempotencyKey: key() });
  const claim = (...lines) => {
    const { claimId } = ok(createClaim(claimant, { employeeId, title: 'Hotel Bern', idempotencyKey: key() }));
    for (const l of lines) ok(line(claimId, l));
    return claimId;
  };
  const approve = (claimId, extra = {}) => {
    ok(submitClaim(claimant, { claimId, idempotencyKey: key() }));
    return ok(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: key(), ...extra }));
  };
  const pay = (claimId, extra = {}) => reimburseClaim(t.ctx, { claimId, bankAccountId: t.bank ?? account('1020'), confirm: true, idempotencyKey: key(), ...extra });
  const account = (number) => t.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(t.workspaceId, number).id;
  const saldo = (number) => t.store.db.prepare(`SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND a.number = ?`).get(t.workspaceId, number).n;
  const owed = () => ok(employeeBalances(t.ctx, {})).balances.find((b) => b.employeeId === employeeId);
  return { ...t, set, employeeId, claimant, line, claim, approve, pay, account, saldo, owed };
}
const card = (amountMinor, extra = {}) => ({ amountMinor, paidBy: 'company', ...extra });
const PRIVATE = { private: true };

test('the private part lowers what the person gets, is no cost and carries no VAT', () => {
  const w = world();
  const c = w.claim(card(18500), card(1500, PRIVATE), { amountMinor: 4000 });
  const a = w.approve(c);
  assert.equal(a.debt, undefined);
  assert.deepEqual([w.saldo('6700'), w.saldo('1000'), w.saldo('2260'), w.saldo('1171')], [22500, -20000, -2500, 0]);
  assert.equal(ok(w.pay(c)).ok, true);
  assert.deepEqual([w.saldo('2260'), w.saldo('1020')], [0, -2500]);
});

test('a line can be split into the part of the firm and the private one', () => {
  const w = world();
  const c = w.claim(card(20000));
  const lineId = ok(getClaim(w.ctx, { claimId: c })).claim.lines[0].id;
  ok(splitLine(w.claimant, { claimId: c, lineId, splitAmountMinor: 1500, private: true, idempotencyKey: key() }));
  const lines = ok(getClaim(w.ctx, { claimId: c })).claim.lines;
  assert.deepEqual(lines.map((l) => l.private === true), [false, true]);
  assert.equal(w.approve(c).debt.amountMinor, 1500);
});

test('what makes no sense is refused', () => {
  const w = world();
  const c = w.claim();
  assert.equal(w.line(c, { amountMinor: 1500, private: true }).field, 'private');
  assert.equal(w.line(c, card(-1500, PRIVATE)).field, 'amountMinor');
  assert.equal(w.line(c, card(1500, { ...PRIVATE, taxCode: 'VST-I38' })).field, 'taxCode');
});

test('below zero the person owes it: the next reimbursement keeps it back, oldest first, and a reversal opens it again', () => {
  const w = world();
  const hotel = w.claim(card(18500), card(1500, PRIVATE));
  const a = w.approve(hotel);
  assert.deepEqual([a.debt.amountMinor, a.debt.way], [1500, 'next_claim']);
  assert.equal(w.saldo('2260'), 1500);
  assert.equal(w.pay(hotel).error, 'nothing_to_reimburse');
  assert.deepEqual([w.owed().owedBaseMinor, w.owed().openDebtMinor, w.owed().openClaims], [-1500, 1500, 0]);

  const small = w.claim({ amountMinor: 1000 });
  w.approve(small);
  const covered = ok(w.pay(small));
  assert.deepEqual([covered.paymentId, covered.debtOffsetMinor], [null, 1000]);
  const next = w.claim({ amountMinor: 4000 });
  w.approve(next);
  w.set('spesen.payment_run', 'with_bills');
  assert.deepEqual(claimsForPaymentRun(w.ctx).map((r) => [r.claimId, r.amountMinor]), [[next, 3500]]);
  const preview = ok(w.pay(next, { confirm: false }));
  assert.deepEqual([preview.preview.amountMinor, preview.preview.debtOffsetMinor], [3500, 500]);
  ok(w.pay(next));
  assert.deepEqual([w.saldo('2260'), w.saldo('1020'), w.owed().owedBaseMinor, w.owed().openDebtMinor], [0, -3500, 0, undefined]);

  const refused = reverseClaim(w.ctx, { claimId: hotel, idempotencyKey: key() });
  assert.equal(refused.error, 'debt_settled');
  assert.deepEqual([...refused.claimIds].sort(), [next, small].sort());
  ok(reverseClaim(w.ctx, { claimId: small, idempotencyKey: key() }));
  assert.equal(w.owed().openDebtMinor, 1000);
});

test('paid back: only the money books, in parts, never more than is owed, and undoing the entry opens the debt', () => {
  const w = world({ debt: 'paid_in' });
  const c = w.claim(card(1500, PRIVATE));
  assert.equal(w.approve(c).debt.way, 'paid_in');
  const other = w.claim({ amountMinor: 4000 });
  w.approve(other);
  assert.equal(ok(w.pay(other)).advanceOffsetMinor, undefined, 'a debt to be paid in is not kept back');

  const settle = (extra, k = key()) => settleDebt(w.ctx, { claimId: c, way: 'paid_in', bankAccountId: w.account('1000'), amountMinor: 500, confirm: true, idempotencyKey: k, ...extra });
  const entries = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n;
  const before = entries();
  assert.equal(ok(settle({ confirm: false, amountMinor: 1500 })).preview.amountMinor, 1500);
  assert.equal(entries(), before, 'a preview books nothing');
  assert.equal(settle({ amountMinor: 1501 }).error, 'more_than_owed');
  const open = settle({ amountMinor: undefined });
  assert.deepEqual([open.error, open.openMinor], ['needs_amount', 1500]);
  const k = key();
  const part = ok(settle({ amountMinor: 1000 }, k));
  assert.deepEqual(settle({ amountMinor: 1000 }, k), part, 'the same key books once');
  assert.equal(entries(), before + 1);
  assert.equal(part.debt.openMinor, 500);
  ok(settle({}));
  assert.equal(settle({}).error, 'debt_settled');
  assert.equal(w.saldo('2260'), 0);
  assert.equal(reverseClaim(w.ctx, { claimId: c, idempotencyKey: key() }).error, 'debt_settled');
  ok(reverseEntry(w.ctx, { entryId: part.entryId, idempotencyKey: key() }));
  assert.equal(w.owed().openDebtMinor, 1000);
});

test('the way can be chosen for one claim, at the approval and later', () => {
  const w = world();
  const c = w.claim(card(1500, PRIVATE));
  assert.equal(w.approve(c, { debtWay: 'paid_in' }).debt.way, 'paid_in');
  assert.equal(ok(settleDebt(w.ctx, { claimId: c, way: 'next_claim', idempotencyKey: key() })).debt.way, 'next_claim');
  const next = w.claim({ amountMinor: 4000 });
  w.approve(next);
  assert.equal(ok(w.pay(next)).debtOffsetMinor, 1500);
  assert.equal(settleDebt(w.ctx, { claimId: next, way: 'next_claim', idempotencyKey: key() }).error, 'no_debt');
});

test('a company that refuses debts keeps the old rule', () => {
  const w = world({ debt: 'refuse' });
  const c = w.claim(card(1500, PRIVATE));
  assert.equal(submitClaim(w.claimant, { claimId: c, idempotencyKey: key() }).error, 'negative_claim');
});

test('a debt reversed with its claim is gone', () => {
  const w = world();
  const c = w.claim(card(1500, PRIVATE));
  w.approve(c);
  ok(reverseClaim(w.ctx, { claimId: c, idempotencyKey: key() }));
  assert.deepEqual([w.saldo('2260'), w.owed().openDebtMinor], [0, undefined]);
  const next = w.claim({ amountMinor: 4000 });
  w.approve(next);
  assert.equal(ok(w.pay(next)).advanceOffsetMinor, undefined);
});

test('a debt of another company is not seen, chosen or kept back', () => {
  const w = world();
  const c = w.claim(card(1500, PRIVATE));
  w.approve(c);
  const b = secondWorkspace(w);
  const ctxB = b.ctx ?? b;
  assert.equal(settleDebt(ctxB, { claimId: c, way: 'next_claim', idempotencyKey: key() }).error, 'not_found');
  // The other company's rows are stored first and name this claim: they settle nothing here.
  w.store.db.exec('PRAGMA foreign_keys = OFF');
  w.store.db.prepare("INSERT INTO expense_debt_settlement (id, workspace_id, debt_claim_id, kind, claim_id, entry_id, amount_minor, created_by, created_at) VALUES ('a0', ?, ?, 'claim', ?, NULL, 1500, 'x', '2026-01-01')").run(ctxB.workspaceId, c, c);
  assert.equal(w.owed().openDebtMinor, 1500);
});

test('money taken back is recorded anew, never revived: 2260 and the balance of the person stay equal', () => {
  const w = world({ debt: 'paid_in' });
  const c = w.claim(card(1500, PRIVATE));
  w.approve(c);
  const paid = ok(settleDebt(w.ctx, { claimId: c, way: 'paid_in', bankAccountId: w.account('1020'), amountMinor: 1500, confirm: true, idempotencyKey: key() }));
  const back = ok(reverseEntry(w.ctx, { entryId: paid.entryId, idempotencyKey: key() }));
  const revived = reverseEntry(w.ctx, { entryId: back.reversalId, idempotencyKey: key() });
  assert.deepEqual([revived.error, revived.verb], ['owned_by', 'expense_debt_settle']);
  ok(reverseClaim(w.ctx, { claimId: c, idempotencyKey: key() }));
  assert.equal(reverseEntry(w.ctx, { entryId: back.reversalId, idempotencyKey: key() }).error, 'owned_by');
  assert.deepEqual([w.saldo('2260'), w.saldo('1020'), w.owed().owedBaseMinor], [0, 0, 0]);
});

test('the money clears the account the debt stands on, whatever the lines before it and the setting since', () => {
  const w = world();
  w.set('spesen.negative_lines', 'on');
  w.set('spesen.card_account', '2100');
  const c = w.claim(card(-500), card(2000, PRIVATE));
  w.approve(c);
  w.set('spesen.payable_account', '2000');
  ok(settleDebt(w.ctx, { claimId: c, way: 'paid_in', bankAccountId: w.account('1020'), amountMinor: 2000, confirm: true, idempotencyKey: key() }));
  assert.deepEqual([w.saldo('2260'), w.saldo('2100'), w.saldo('2000')], [0, -1500, 0]);
});

test('a claim credited to the owner keeps the debt back too, in part or in full, and its reversal opens it', () => {
  const w = world();
  w.set('spesen.owner_account', '2850');
  w.approve(w.claim(card(1500, PRIVATE)));
  const small = w.claim({ amountMinor: 1000 });
  w.approve(small);
  const credit = (claimId, extra = {}) => reimburseClaim(w.ctx, { claimId, payoutMode: 'owner_account', reason: 'Kontokorrent', confirm: true, idempotencyKey: key(), ...extra });
  const full = ok(credit(small));
  assert.deepEqual([full.settlementEntryId, full.debtOffsetMinor], [null, 1000]);
  const next = w.claim({ amountMinor: 4000 });
  w.approve(next);
  const preview = ok(credit(next, { confirm: false })).preview;
  assert.deepEqual([preview.amountMinor, preview.debtOffsetMinor], [3500, 500]);
  ok(credit(next));
  assert.deepEqual([w.saldo('2260'), w.saldo('2850'), w.owed().openDebtMinor], [0, -3500, undefined]);
  ok(reverseClaim(w.ctx, { claimId: next, idempotencyKey: key() }));
  assert.deepEqual([w.saldo('2260'), w.saldo('2850'), w.owed().openDebtMinor], [500, 0, 500]);
  ok(reverseClaim(w.ctx, { claimId: small, idempotencyKey: key() }));
  assert.deepEqual([w.saldo('2260'), w.owed().openDebtMinor], [1500, 1500]);
});

test('a private line cut in two can give one part back to the firm', () => {
  const w = world();
  const c = w.claim(card(2000, PRIVATE));
  const lineId = ok(getClaim(w.ctx, { claimId: c })).claim.lines[0].id;
  ok(splitLine(w.claimant, { claimId: c, lineId, splitAmountMinor: 500, private: false, idempotencyKey: key() }));
  assert.deepEqual(ok(getClaim(w.ctx, { claimId: c })).claim.lines.map((l) => [l.amountMinor, l.private === true]), [[1500, true], [500, false]]);
});
