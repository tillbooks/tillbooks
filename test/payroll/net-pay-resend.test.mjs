// US-Q02.21 (lohn-8): the bank sends one wage back. Exactly that transfer is paid again, once, against the entry its
// money came back with; the month stays paid for everybody else. Synthetic people, IBANs and dates only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { world, addEmployee, capCtx, secondWorkspace, must, setSetting, counts, debitBalance, xmlOf, IBAN_A, IBAN_A2, IBAN_B, IBAN_AMT } from './payout-support.mjs';
import { payrollPayoutProfileSet, prevalidateResend, payrollNetPay, payrollAdvancePost, listPayrollNetPayRuns } from '../../dist/core/payroll/payout.js';
import { settledWages } from '../../dist/core/payroll/settledWages.js';
import { createBankAccount } from '../../dist/core/banking/index.js';
import { reverseEntry, postEntry } from '../../dist/core/ledger/index.js';
import { prevalidateReverseEntry } from '../../dist/core/ledger/reverseEntry.js';
import { PostingRuleAbort } from '../../dist/core/ledger/postEntry.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { settingDef } from '../../dist/core/settings/registry.js';

const PAY = ['hr.payroll', 'pay', 'post', 'hr.read'];
const MONTH = '2026-11';
const CLEARING = settingDef('payroll.net_pay_account').default;
let n = 0;
const key = () => `rs-${(n += 1)}`;

/** Lena (5'000.00) and Noah (4'000.00) paid for November. */
function paid(opts = {}, profile = {}) {
  const t = world(opts);
  const a = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel' }, key()).employeeId;
  const b = addEmployee(t.ctx, { firstName: 'Noah', lastName: 'Muster' }, key()).employeeId;
  const iban = (employeeId, more) => must(payrollPayoutProfileSet(t.ctx, { employeeId, idempotencyKey: key(), ...more }), 'profile');
  iban(a, { iban: IBAN_A, ...profile });
  iban(b, { iban: IBAN_B });
  if (opts.advances) must(payrollAdvancePost(t.ctx, { employeeId: a, amountMinor: 100000, date: '2026-11-10', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: key() }), 'advance');
  const base = { runMonth: MONTH, bankAccountId: t.bankAccountId };
  const lines = [{ employeeId: a, netMinor: 500000 }, { employeeId: b, netMinor: 400000 }];
  const run = must(payrollNetPay(t.ctx, { ...base, lines, confirm: true, idempotencyKey: key() }), 'run');
  const runs = () => must(listPayrollNetPayRuns(t.ctx, {}), 'list').runs;
  const transfers = (runId = run.runId) => runs().find((r) => r.runId === runId).transfers;
  /** What the preview shows of the payment, said back with confirm. */
  const stated = (row) => {
    const shown = payrollNetPay(t.ctx, { ...base, resend: [row], executionDate: '2026-12-31', idempotencyKey: key() });
    const x = shown.ok ? shown.preview.transfers[0] : { employeeId: a, amountMinor: 1, creditorIban: IBAN_A };
    return { employeeId: x.employeeId, amountMinor: x.amountMinor, iban: x.creditorIban, ...row };
  };
  return {
    t, a, b, base, lines, run, iban, runs, transfers,
    back: (amountMinor, more = {}) =>
      must(postEntry(t.ctx, { date: '2026-11-30', description: 'Rückzahlung der Bank', source: 'manual', lines: [{ account: t.acc('1020'), debit: amountMinor }, { account: t.acc(CLEARING), credit: amountMinor }], idempotencyKey: key(), ...more }), 'back').entryId,
    call: (resend, more = {}, ctx = t.ctx) => payrollNetPay(ctx, { ...base, resend: more.confirm ? resend.map(stated) : resend, executionDate: '2026-12-02', idempotencyKey: key(), ...more }),
    undo: (entryId, date = '2026-12-10') => reverseEntry(t.ctx, { entryId, date, idempotencyKey: key() }),
    bal: (number) => debitBalance(t.store, t.workspaceId, number),
  };
}

test('lohn-8: one returned wage is paid again; the month stays paid for everybody else', () => {
  const w = paid();
  assert.equal(payrollNetPay(w.t.ctx, { ...w.base, lines: [w.lines[0]], confirm: true, idempotencyKey: key() }).error, 'month_already_paid');
  const twice = payrollNetPay(w.t.ctx, { ...w.base, lines: [w.lines[0]], supplementary: true, overrideReason: 'zurück', confirm: true, idempotencyKey: key() });
  assert.equal(twice.error, 'employee_already_paid');
  assert.match(twice.hint, /resend/);
  const before = { clearing: w.bal(CLEARING), bank: w.bal('1020') };
  const entry = w.back(500000);
  w.iban(w.a, { iban: IBAN_A2 });
  const resend = [{ transferId: w.transfers()[0].transferId, returnedEntryId: entry }];
  const untouched = counts(w.t.store, w.t.workspaceId);
  const preview = must(w.call(resend), 'preview');
  assert.deepEqual(counts(w.t.store, w.t.workspaceId), untouched, 'the preview wrote nothing');
  assert.equal(preview.preview.fileTotalMinor, 500000);
  assert.equal(preview.warnings, undefined);
  const k = key();
  const again = must(w.call(resend, { confirm: true, idempotencyKey: k }), 'again');
  assert.deepEqual({ clearing: w.bal(CLEARING), bank: w.bal('1020') }, before, 'back and out again: nothing moved');
  const xml = xmlOf(again);
  assert.ok(xml.includes(IBAN_A2) && !xml.includes(IBAN_A) && !xml.includes(IBAN_B), 'only Lena, to the new IBAN');
  assert.match(xml, /<NbOfTxs>1<\/NbOfTxs>/);
  assert.match(xml, /5000\.00/);
  const after = counts(w.t.store, w.t.workspaceId);
  assert.deepEqual(must(w.call(resend, { confirm: true, idempotencyKey: k }), 'replay'), again);
  assert.deepEqual(counts(w.t.store, w.t.workspaceId), after, 'a replay writes no row');
  assert.equal(w.transfers()[0].resentByRunId, again.runId);
  assert.equal(w.transfers(again.runId)[0].resendsTransferId, resend[0].transferId);
  assert.equal(w.transfers(again.runId)[0].returnedEntryId, entry);
});

test('once: the same transfer, the same franc of a return, two lines in one call', () => {
  const w = paid();
  const [lena, noah] = w.transfers().map((x) => x.transferId);
  const entry = w.back(500000);
  assert.equal(w.call([{ transferId: lena, returnedEntryId: entry }, { transferId: lena, returnedEntryId: entry }]).error, 'duplicate_line');
  const short = w.call([{ transferId: lena, returnedEntryId: entry }, { transferId: noah, returnedEntryId: entry }]);
  assert.deepEqual([short.error, short.neededMinor, short.leftMinor], ['return_too_small', 900000, 500000]);
  const first = must(w.call([{ transferId: lena, returnedEntryId: entry }], { confirm: true }), 'first');
  assert.equal(w.call([{ transferId: lena, returnedEntryId: w.back(500000) }], { confirm: true }).error, 'already_resent');
  assert.deepEqual([w.call([{ transferId: noah, returnedEntryId: entry }]).error, w.call([{ transferId: noah, returnedEntryId: entry }]).leftMinor], ['return_too_small', 0]);
  // undone by a reversal, the transfer and the return are free again
  must(reverseEntry(w.t.ctx, { entryId: first.entryId, date: '2026-12-03', idempotencyKey: key() }), 'reverse');
  assert.equal(w.transfers()[0].resentByRunId, undefined);
  must(w.call([{ transferId: lena, returnedEntryId: entry }], { confirm: true }), 'after the reversal');
});

test('it comes back a second time: its own transfer is named', () => {
  const w = paid();
  const lena = w.transfers()[0].transferId;
  const second = must(w.call([{ transferId: lena, returnedEntryId: w.back(500000) }], { confirm: true }), 'second');
  const entry = w.back(500000, { date: '2026-12-04' });
  assert.equal(w.call([{ transferId: lena, returnedEntryId: entry }], { executionDate: '2026-12-07' }).error, 'already_resent');
  must(w.call([{ transferId: w.transfers(second.runId)[0].transferId, returnedEntryId: entry }], { executionDate: '2026-12-07', confirm: true }), 'third');
  assert.equal(settledWages(w.t.ctx, { employeeId: w.a }).length, 1, 'one wage, sent three times');
});

test('the amount is the returned one: the advance stays deducted, garnishment and second account keep their part', () => {
  const w = paid({ advances: true }, { splitIban: IBAN_A2, splitShareBp: 2500, garnishment: { payeeName: 'Betreibungsamt', iban: IBAN_AMT, amountMinor: 40000 } });
  const mine = w.transfers().filter((x) => x.employeeId === w.a);
  assert.deepEqual(Object.fromEntries(mine.map((x) => [x.kind, x.amountMinor])), { garnish: 40000, net: 270000, split: 90000 });
  const total = w.bal('1140');
  const res = must(w.call(mine.map((x) => ({ transferId: x.transferId, returnedEntryId: null })).map((x, i) => ({ ...x, returnedEntryId: w.back(mine[i].amountMinor) })), { confirm: true }), 'all three');
  assert.equal(res.run.fileTotalMinor, 400000, '5000.00 less the advance of 1000.00');
  assert.equal(w.bal('1140'), total, 'the advance is not deducted again');
  assert.deepEqual(res.warnings.map((x) => [x.code, x.transfers.length]), [['resend_same_iban', 3]]);
  // the second account is gone: that share goes to the salary IBAN; the garnishment ended: nobody to pay it to
  const v = paid({}, { splitIban: IBAN_A2, splitShareBp: 2500, garnishment: { payeeName: 'Betreibungsamt', iban: IBAN_AMT, amountMinor: 40000 } });
  const by = Object.fromEntries(v.transfers().filter((x) => x.employeeId === v.a).map((x) => [x.kind, x]));
  v.iban(v.a, { iban: IBAN_A });
  const split = must(v.call([{ transferId: by.split.transferId, returnedEntryId: v.back(by.split.amountMinor) }]), 'split');
  assert.equal(split.preview.transfers[0].creditorIban, IBAN_A);
  assert.equal(v.call([{ transferId: by.garnish.transferId, returnedEntryId: v.back(40000) }]).error, 'needs_employee_iban');
});

test('the book does not guess: every entry that shows no returned money is refused, and writes nothing', () => {
  const w = paid();
  const lena = w.transfers()[0].transferId;
  const other = (lines, date = '2026-11-30') => must(postEntry(w.t.ctx, { date, description: 'x', source: 'manual', lines, idempotencyKey: key() }), 'other').entryId;
  const c = w.t.acc(CLEARING);
  const stornoed = w.back(500000);
  const storno = must(reverseEntry(w.t.ctx, { entryId: stornoed, date: '2026-11-30', idempotencyKey: key() }), 'storno').reversalId;
  const cases = {
    'no such entry': 'je_none',
    'the entry does not stand': stornoed,
    'the entry is a reversal, no money that came back': storno,
    'the entry is older than the transfer': w.back(500000, { date: '2026-11-02' }),
    'the entry debits no bank account': other([{ account: w.t.acc('5000'), debit: 500000 }, { account: c, credit: 500000 }]),
  };
  const before = counts(w.t.store, w.t.workspaceId);
  for (const [why, entryId] of Object.entries(cases)) {
    const res = w.call([{ transferId: lena, returnedEntryId: entryId }], { confirm: true });
    assert.deepEqual([res.error, res.reason], ['not_a_return', why]);
  }
  assert.equal(w.call([{ transferId: lena, returnedEntryId: other([{ account: w.t.acc('1020'), debit: 500000 }, { account: w.t.acc('5000'), credit: 500000 }]) }]).error, 'return_too_small', 'booked on another account');
  assert.equal(w.call([{ transferId: lena, returnedEntryId: w.back(499000) }]).error, 'return_too_small', 'a bank charge is missing');
  assert.equal(w.call([{ transferId: 'pni_none', returnedEntryId: w.back(500000) }]).error, 'not_found');
  assert.equal(w.call([], { confirm: true }).error, 'invalid_input');
  const entry = w.back(500000);
  assert.equal(w.call([{ transferId: lena, returnedEntryId: entry }], { runMonth: '2026-10' }).error, 'invalid_input');
  assert.equal(w.call([{ transferId: lena, returnedEntryId: entry }], { lines: w.lines }).error, 'invalid_input');
  assert.equal(w.call([{ transferId: lena, returnedEntryId: entry }], { executionDate: '2026-11-27' }).error, 'invalid_input', 'before the money came back');
  assert.equal(counts(w.t.store, w.t.workspaceId).runs, before.runs);
  setSetting(w.t.ctx, 'payroll.net_pay_resend', 'off');
  assert.equal(w.call([{ transferId: lena, returnedEntryId: entry }]).error, 'resend_off');
});

test('critic 1, F1 to F4: what a repeat rests on stays, so a wage is undone from its newest payment backwards', () => {
  const w = paid({ advances: true });
  const lena = w.transfers()[0].transferId;
  const e1 = w.back(400000);
  const r2 = must(w.call([{ transferId: lena, returnedEntryId: e1 }], { confirm: true }), 'r2');
  const e2 = w.back(400000, { date: '2026-12-03' });
  const r3 = must(w.call([{ transferId: w.transfers(r2.runId)[0].transferId, returnedEntryId: e2 }], { executionDate: '2026-12-04', confirm: true }), 'r3');
  const before = counts(w.t.store, w.t.workspaceId);
  const blocked = (entryId, by) => {
    const res = w.undo(entryId);
    assert.deepEqual([res.error, res.reverseFirst], ['resend_stands', [by.entryId]]);
    assert.deepEqual(prevalidateReverseEntry(w.t.ctx, { entryId }).error, 'resend_stands', 'nor is it drafted');
  };
  for (const [entryId, by] of [[w.run.entryId, r2], [e1, r2], [r2.entryId, r3], [e2, r3]]) blocked(entryId, by);
  assert.deepEqual(counts(w.t.store, w.t.workspaceId), before);
  assert.deepEqual(settledWages(w.t.ctx, { employeeId: w.a }).map((x) => [x.runId, x.netMinor, x.wiredMinor]), [[w.run.runId, 500000, 400000]]);
  // newest first: r3, then r2 and e2, then the run itself
  const undone3 = must(w.undo(r3.entryId), 'undo r3').reversalId;
  const undone2 = must(w.undo(r2.entryId), 'undo r2').reversalId;
  assert.equal(w.undo(undone3).reason, 'the run of the returned transfer does not stand any more', 'r3 cannot stand again without r2');
  must(w.undo(undone2), 'r2 stands again: its ground stands');
  assert.equal(w.undo(w.run.entryId).error, 'resend_stands', 'and holds the first run again');
  must(w.undo(undone3), 'and so may r3 now');
  assert.equal(w.call([{ transferId: lena, returnedEntryId: e1 }]).error, 'already_resent');
});

test('critic 1, S1: a reversed repeat stands again only on its own ground', () => {
  const w = paid();
  const [lena, noah] = w.transfers().map((x) => x.transferId);
  const reasons = [];
  const e1 = w.back(500000);
  const r2 = must(w.call([{ transferId: lena, returnedEntryId: e1 }], { confirm: true }), 'r2');
  const undone = must(w.undo(r2.entryId), 'undo').reversalId;
  const r3 = must(w.call([{ transferId: lena, returnedEntryId: w.back(500000) }], { confirm: true }), 'paid by another run');
  reasons.push(w.undo(undone).reason);
  must(w.undo(r3.entryId), 'undo the other one');
  // Noah's transfer uses part of the money: 4'000.00 of 5'000.00
  const n2 = must(w.call([{ transferId: noah, returnedEntryId: e1 }], { confirm: true }), 'Noah');
  reasons.push(w.undo(undone).reason);
  must(w.undo(n2.entryId), 'undo Noah');
  const gone = must(w.undo(e1), 'the return is undone').reversalId;
  reasons.push(w.undo(undone).reason);
  must(w.undo(gone), 'the return stands again');
  const first = must(w.undo(w.run.entryId), 'the first run').reversalId;
  reasons.push(w.undo(undone).reason);
  must(w.undo(first), 'the first run stands again');
  must(w.undo(undone), 'everything stands: so may the repeat');
  assert.deepEqual(reasons, [
    'the returned transfer was paid again by another run', 'the money that came back is used by another payment',
    'the entry the money came back with does not stand any more', 'the run of the returned transfer does not stand any more',
  ]);
  const v = paid();
  must(v.undo(v.run.entryId), 'reverse');
  assert.equal(v.call([{ transferId: v.transfers()[0].transferId, returnedEntryId: v.back(500000) }]).error, 'resend_run_reversed');
});

test('critic 2, G1: a repeat written by another process between the check and the write lock stops the reversal, both ways', () => {
  const w = paid();
  const row = { transferId: w.transfers()[0].transferId, returnedEntryId: w.back(500000) };
  /** Something another process writes after `postEntry` looked and before it holds the lock. */
  const meanwhile = (act, write) => {
    const real = w.t.store.rememberIdempotent;
    w.t.store.rememberIdempotent = function (...args) {
      if (args[2] !== 'reverse_entry') return real.apply(this, args);
      w.t.store.rememberIdempotent = real;
      write();
      return real.apply(this, args);
    };
    try {
      return act();
    } catch (e) {
      if (e instanceof PostingRuleAbort) return e.result; // as the door answers it
      throw e;
    } finally {
      w.t.store.rememberIdempotent = real;
    }
  };
  let r2;
  const blocked = meanwhile(() => w.undo(w.run.entryId), () => (r2 = must(w.call([row], { confirm: true }), 'repeat')));
  assert.deepEqual([blocked.error, blocked.reverseFirst], ['resend_stands', [r2.entryId]]);
  const undone = must(w.undo(r2.entryId), 'undo').reversalId;
  const other = { ...row, returnedEntryId: w.back(500000) };
  const revived = meanwhile(() => w.undo(undone), () => must(w.call([other], { confirm: true }), 'another repeat'));
  assert.equal(revived.error, 'resend_basis_gone');
  assert.equal(w.runs().filter((r) => r.status === 'standing').length, 2, 'the run of the month and one repeat');
  assert.deepEqual(must(w.undo(w.runs().find((r) => r.status === 'standing' && r.runId !== w.run.runId).entryId), 'undo').ok, true);
  assert.deepEqual(w.call([row]).warnings.map((x) => x.code), ['resend_same_iban', 'resend_file_exists']);
});

test('critic 1, F2: a return booked in euros counts with the francs it brought', () => {
  const w = paid();
  const eur = must(createAccount(w.t.ctx, { number: '1025', name: 'Bank EUR', type: 'asset', idempotencyKey: key() }), 'account').accountId ?? w.t.acc('1025');
  must(createBankAccount(w.t.ctx, { name: 'Euro', iban: IBAN_AMT, currency: 'EUR', ledgerAccountId: eur, idempotencyKey: key() }), 'bank');
  const entry = must(postEntry(w.t.ctx, { date: '2026-11-30', description: 'Rückzahlung', source: 'manual', currency: 'EUR', fxRate: '0.92', lines: [{ account: eur, debit: 500000 }, { account: w.t.acc(CLEARING), credit: 500000 }], idempotencyKey: key() }), 'eur').entryId;
  const res = w.call([{ transferId: w.transfers()[0].transferId, returnedEntryId: entry }], { confirm: true });
  assert.deepEqual([res.error, res.neededMinor, res.leftMinor], ['return_too_small', 500000, 460000]);
});

test('critic 1, S2 to S5: whom, how much and where is said and compared; the paying account and the day are checked', () => {
  const w = paid({}, { garnishment: { payeeName: 'Altes Amt', iban: IBAN_AMT, amountMinor: 40000, reference: 'ALT-1' } });
  const by = Object.fromEntries(w.transfers().filter((x) => x.employeeId === w.a).map((x) => [x.kind, x]));
  const row = { transferId: by.net.transferId, returnedEntryId: w.back(460000) };
  const full = { ...row, employeeId: w.a, amountMinor: 460000, iban: IBAN_A };
  const raw = (resend, more = {}) => payrollNetPay(w.t.ctx, { ...w.base, resend: [resend], executionDate: '2026-12-02', idempotencyKey: key(), ...more });
  const before = counts(w.t.store, w.t.workspaceId);
  for (const field of ['employeeId', 'amountMinor', 'iban']) {
    const { [field]: _gone, ...less } = full;
    assert.deepEqual([raw(less, { confirm: true }).error, raw(less, { confirm: true }).field], ['invalid_input', `resend[0].${field}`]);
    assert.equal(prevalidateResend(w.t.ctx, { ...w.base, resend: [less], executionDate: '2026-12-02', idempotencyKey: key() }).field, `resend[0].${field}`, 'nor is it drafted');
    const wrong = raw({ ...full, [field]: { employeeId: w.b, amountMinor: 500000, iban: IBAN_B }[field] });
    assert.deepEqual([wrong.error, wrong.field], ['resend_differs', `resend[0].${field}`], 'compared in the preview too');
  }
  assert.equal(prevalidateResend(w.t.ctx, { ...w.base, resend: [full], executionDate: '2026-12-02', idempotencyKey: key() }), undefined);
  assert.equal(raw(full, { executionDate: '2026-13-45' }).error, 'invalid_input');
  assert.deepEqual(counts(w.t.store, w.t.workspaceId), before);
  w.iban(w.a, { iban: IBAN_A2, garnishment: { payeeName: 'Neues Amt', iban: IBAN_AMT, amountMinor: 40000, reference: 'NEU-2' } });
  assert.equal(raw(full, { confirm: true }).error, 'resend_differs', 'a changed IBAN is not paid unseen');
  const spaced = { ...full, iban: `${IBAN_A2.slice(0, 4)} ${IBAN_A2.slice(4)}` };
  must(raw(spaced), 'spaces in an IBAN do not matter');
  const garnish = must(raw({ transferId: by.garnish.transferId, returnedEntryId: w.back(40000) }), 'garnish').preview.transfers[0];
  assert.deepEqual([garnish.creditorName, garnish.reference], ['Neues Amt', 'NEU-2']);
  w.iban(w.a, { iban: IBAN_A2, garnishment: { payeeName: 'Drittes Amt', iban: IBAN_AMT, amountMinor: 40000, until: '2026-11-30' } });
  const third = must(raw({ transferId: by.garnish.transferId, returnedEntryId: w.back(40000) }), 'no reference, ended');
  assert.equal(third.preview.transfers[0].reference, 'Lohnpfändung Lena Beispiel 2026-11', "never the old office's");
  assert.ok(third.warnings.some((x) => x.code === 'resend_garnish_ended'));
  // the paying account is linked to another ledger account between the plan and the write
  const real = w.t.store.rememberIdempotent.bind(w.t.store);
  w.t.store.rememberIdempotent = (...args) => {
    w.t.store.rememberIdempotent = real;
    w.t.store.db.prepare('UPDATE bank_account SET ledger_account_id = ? WHERE workspace_id = ? AND id = ?').run(w.t.acc('1020') === undefined ? null : w.t.acc('1000'), w.t.workspaceId, w.t.bankAccountId);
    return real(...args);
  };
  assert.equal(raw(spaced, { confirm: true }).reason, 'link_changed');
});

test('released by another person, with the day it was shown with; two prepared ones pay once', () => {
  const w = paid();
  setSetting(w.t.ctx, 'payroll.run_release_by_other', 'on');
  const tim = capCtx(w.t, 'tim', PAY);
  const eva = capCtx(w.t, 'eva', PAY);
  const resend = [{ transferId: w.transfers()[0].transferId, returnedEntryId: w.back(500000) }];
  const [p1, p2] = [1, 2].map(() => must(w.call(resend, { confirm: true }, tim), 'prepare'));
  assert.equal(p1.awaitingRelease, true);
  const release = (p, ctx) => payrollNetPay(ctx, { ...w.base, releaseRequestId: p.releaseRequestId, confirm: true, idempotencyKey: key() });
  assert.equal(release(p1, tim).error, 'release_by_creator');
  const done = must(release(p1, eva), 'release');
  assert.equal(done.run.executionDate, '2026-12-02');
  assert.equal(release(p2, eva).error, 'already_resent');
});

test('§H-TENANT and permission: another book sees neither the transfer nor the entry', () => {
  const w = paid();
  const mine = w.transfers()[0].transferId;
  const entry = w.back(500000);
  const octx = secondWorkspace(w.t).ctx;
  const id = (number) => octx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(octx.workspaceId, number).id;
  const bank = must(createBankAccount(octx, { name: 'Konto', iban: IBAN_AMT, ledgerAccountId: id('1020'), idempotencyKey: key() }), 'their bank').bankAccountId;
  setSetting(octx, 'payroll.pay_net', 'on');
  const res = payrollNetPay(octx, { runMonth: MONTH, bankAccountId: bank, executionDate: '2026-12-02', resend: [{ transferId: mine, returnedEntryId: entry }], confirm: true, idempotencyKey: key() });
  assert.equal(res.error, 'not_found');
  const theirs = must(postEntry(octx, { date: '2026-11-30', description: 'Rückzahlung', source: 'manual', lines: [{ account: id('1020'), debit: 500000 }, { account: id(CLEARING), credit: 500000 }], idempotencyKey: key() }), 'their entry').entryId;
  assert.equal(w.call([{ transferId: mine, returnedEntryId: theirs }], { confirm: true }).reason, 'no such entry');
  assert.equal(payrollNetPay(capCtx(w.t, 'lea', ['hr.read']), { ...w.base, resend: [{ transferId: mine, returnedEntryId: entry }], confirm: true, idempotencyKey: key() }).ok, false);
  assert.equal(w.runs().length, 1);
});
