// @ts-nocheck
// Lohn L4, R-L89: what settles a claim or an advance is booked on the account the claim or the advance stands on, not on
// today's `payroll.advance_account`. SYNTHETIC BY CONSTRUCTION (`lohn-l1c-support.mjs`).

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAccount } from '../../dist/core/accounts/accounts.js';
import { wageJournalPost } from '../../dist/core/payroll/index.js';
import { listPayrollNetPayRuns } from '../../dist/core/payroll/payout.js';
import { listPayrollNetClaims } from '../../dist/core/payroll/netClaims.js';
import { advance, bal, book27, carry, claimOf, figures, must, pay, paidIn, postEntry, set, setOff, settle, stornoOn, undoSetOff } from './lohn-l4-support.mjs';

/** The advance account moves from 1140 to 1145 (opened once). */
function move(t, to = '1145') {
  if (t.store.db.prepare('SELECT 1 FROM account WHERE workspace_id = ? AND number = ?').get(t.workspaceId, to) === undefined) {
    must(createAccount(t.ctx, { number: to, name: 'Vorschüsse neu', type: 'asset', idempotencyKey: `acc-${to}` }));
  }
  set(t, 'payroll.advance_account', to);
}
const both = (t) => [bal(t, '1140'), bal(t, '1145')];
const LINES = (t, netMinor = 500000) => [{ employeeId: t.P, netMinor }, { employeeId: t.Q, netMinor: 500000 }];
const hand = (t, number, side, amountMinor, date, key) =>
  must(postEntry(t.ctx, {
    date, description: 'Von Hand', source: 'manual', idempotencyKey: key,
    lines: [{ account: t.acc(number), [side]: amountMinor }, { account: t.acc('1020'), [side === 'debit' ? 'credit' : 'debit']: amountMinor }],
  })).entryId;
/** The lines of an entry on the two advance accounts, credits below zero. */
const onAdvance = (t, entryId) =>
  t.store.db.prepare(`SELECT a.number, l.debit_minor - l.credit_minor AS n FROM journal_line l JOIN account a ON a.id = l.account_id
     WHERE l.entry_id = ? AND a.number IN ('1140', '1145') ORDER BY a.number, n`).all(entryId).map((r) => [r.number, r.n]);

test('a run offsets a claim and an advance on the account each was booked on; preview and entry say the same', () => {
  const t = book27({ advances: true });
  set(t, 'payroll.claim_offset', 'by_run');
  must(advance(t, 3000, '2027-01-05', 'a1'));
  carry(t, '2027-01', -8000, 'jan');
  move(t);
  must(advance(t, 2000, '2027-02-01', 'a2'));
  carry(t, '2027-02', -7000, 'feb');
  assert.deepEqual(both(t), [11000, 9000]);
  const preview = must(pay(t, '2027-03', LINES(t), 'look', { confirm: false })).preview;
  const expected = [{ accountNumber: '1140', creditMinor: 11000 }, { accountNumber: '1145', creditMinor: 9000 }];
  assert.deepEqual(preview.posting.filter((l) => /^114/.test(l.accountNumber ?? '')), expected);
  const run = must(pay(t, '2027-03', LINES(t), 'mar'));
  assert.deepEqual(onAdvance(t, run.entryId), [['1140', -11000], ['1145', -9000]]);
  assert.deepEqual(both(t), [0, 0]);
  assert.equal(preview.claimOffsets.every((c) => !('parts' in c)), true);
  // The reversal keeps the accounts of what it reverses, whatever the setting says by then.
  set(t, 'payroll.advance_account', '1140');
  stornoOn(t, run.entryId, '2027-04-01', 'mar-rev');
  assert.deepEqual(both(t), [11000, 9000]);
  must(pay(t, '2027-03', LINES(t), 'mar-2'));
  assert.deepEqual(both(t), [0, 0]);
});

test('a run pays an overpaid claim back from the account the claim stands on', () => {
  const t = book27();
  set(t, 'payroll.claim_overpaid', 'pay_with_next_run');
  const { run, claim } = carry(t, '2027-01', -8000, 'jan');
  paidIn(t, claim.claimId, 8000, '2027-02-10', 'pi');
  stornoOn(t, run.entryId, '2027-02-20', 'jan-rev');
  assert.deepEqual(figures(t, claim.claimId), [8000, 0]);
  move(t);
  const preview = must(pay(t, '2027-03', LINES(t), 'look', { confirm: false })).preview;
  assert.deepEqual(preview.posting.filter((l) => /^114/.test(l.accountNumber ?? '')), [{ accountNumber: '1140', debitMinor: 8000 }]);
  must(pay(t, '2027-03', LINES(t), 'mar'));
  assert.deepEqual([both(t), figures(t, claim.claimId)], [[0, 0], [0, 0]]);
});

test('a settlement by hand names and books the claim\'s own account', () => {
  const t = book27();
  const { run, claim } = carry(t, '2027-01', -20000, 'jan');
  move(t);
  assert.deepEqual(claimOf(t, t.P, '2027-01').accountNumbers, ['1140']);
  // Written off: 5800 to 1140.
  const off = must(settle(t, { claimId: claim.claimId, kind: 'written_off', amountMinor: 1000, reason: 'Kulanz', date: '2027-02-01', idempotencyKey: 'wo' }));
  assert.deepEqual(onAdvance(t, off.entryId), [['1140', -1000]]);
  // Paid in: an entry on the new account does not settle it, one on its own does.
  const wrong = settle(t, { claimId: claim.claimId, kind: 'paid_in', amountMinor: 5000, entryId: hand(t, '1145', 'credit', 5000, '2027-02-02', 'h1'), payerConfirmed: true, reason: 'x', idempotencyKey: 'p1' });
  assert.deepEqual([wrong.error, wrong.account], ['entry_not_claim_credit', '1140']);
  must(settle(t, { claimId: claim.claimId, kind: 'paid_in', amountMinor: 5000, entryId: hand(t, '1140', 'credit', 5000, '2027-02-03', 'h2'), payerConfirmed: true, reason: 'x', idempotencyKey: 'p2' }));
  // The provider carried it: the credit line on 1140 counts, the one on 1145 does not.
  const wj = must(wageJournalPost(t.ctx, {
    lines: [{ accountNumber: '5000', debitMinor: 10000 }, { accountNumber: '1140', creditMinor: 6000 }, { accountNumber: '1145', creditMinor: 4000 }],
    entryDate: '2027-02-04', confirm: true, idempotencyKey: 'wj',
  }));
  const lineOn = (n) => t.store.db.prepare('SELECT id FROM journal_line WHERE entry_id = ? AND account_id = ?').get(wj.postedEntryId, t.acc(n)).id;
  const carried = (n, key) => settle(t, { claimId: claim.claimId, kind: 'provider_carried', amountMinor: 4000, wageJournalPostId: wj.wageJournalPostId, journalLineId: lineOn(n), payerConfirmed: true, reason: 'x', idempotencyKey: key });
  assert.equal(carried('1145', 'c1').error, 'entry_not_claim_credit');
  must(carried('1140', 'c2'));
  assert.deepEqual(figures(t, claim.claimId), [0, 10000]);
  // Refunded: the run is reversed, 9000 of the person's own money is owed back, from 1140.
  stornoOn(t, run.entryId, '2027-02-10', 'jan-rev');
  const refund = (n, key) => settle(t, { claimId: claim.claimId, kind: 'refunded', amountMinor: 9000, entryId: hand(t, n, 'debit', 9000, '2027-02-11', `h-${key}`), payerConfirmed: true, reason: 'x', idempotencyKey: key });
  assert.equal(refund('1145', 'r1').error, 'entry_not_claim_credit');
  must(refund('1140', 'r2'));
  assert.deepEqual(figures(t, claim.claimId), [0, 0]);
  assert.deepEqual(t.store.db.prepare('SELECT DISTINCT a.number FROM payroll_net_claim_moves m JOIN account a ON a.id = m.account_id').all().map((r) => r.number), ['1140']);
});

test('a month carried by two runs on two accounts is brought to zero on each', () => {
  const t = book27();
  set(t, 'payroll.claim_offset', 'by_run');
  set(t, 'payroll.net_pay_once_per', 'run');
  carry(t, '2027-01', -6000, 'jan');
  move(t);
  must(pay(t, '2027-01', LINES(t, -4000), 'jan-2', { supplementary: true, overrideReason: 'Nachtrag' }));
  const { claimId } = claimOf(t, t.P, '2027-01');
  assert.deepEqual([both(t), figures(t, claimId)], [[6000, 4000], [0, 10000]]);
  const all = settle(t, { claimId, kind: 'written_off', amountMinor: 10000, reason: 'x', date: '2027-02-01', idempotencyKey: 'w-all' });
  assert.deepEqual([all.error, all.account, all.openMinor], ['settle_exceeds_open', '1140', 6000]);
  must(settle(t, { claimId, kind: 'written_off', amountMinor: 1000, reason: 'x', date: '2027-02-01', idempotencyKey: 'w1' }));
  const run = must(pay(t, '2027-02', LINES(t), 'feb'));
  assert.deepEqual(onAdvance(t, run.entryId), [['1140', -5000], ['1145', -4000]]);
  assert.deepEqual([both(t), figures(t, claimId)], [[0, 0], [0, 0]]);
  assert.deepEqual(claimOf(t, t.P, '2027-01').moves.filter((m) => m.kind === 'offset_by_run').map((m) => m.amountMinor), [5000, 4000]);
  stornoOn(t, run.entryId, '2027-03-01', 'feb-rev');
  assert.deepEqual([both(t), figures(t, claimId)], [[5000, 4000], [0, 9000]]);
});

test('a set-off and its undo stay on the account both claims stand on', () => {
  const t = book27();
  set(t, 'payroll.claim_set_off', 'same_person');
  const a = carry(t, '2027-01', -8000, 'jan');
  paidIn(t, a.claim.claimId, 8000, '2027-02-10', 'pi');
  stornoOn(t, a.run.entryId, '2027-02-20', 'jan-rev');
  const b = carry(t, '2027-02', -5000, 'feb');
  move(t);
  const m = must(setOff(t, b.claim.claimId, a.claim.claimId, 5000, '2027-03-01', 'so'));
  must(undoSetOff(t, b.claim.claimId, m.moveId, 5000, '2027-03-02', 'undo'));
  must(setOff(t, b.claim.claimId, a.claim.claimId, 3000, '2027-03-03', 'so-2'));
  assert.deepEqual([figures(t, a.claim.claimId), figures(t, b.claim.claimId)], [[5000, 0], [0, 2000]]);
  set(t, 'payroll.claim_offset', 'by_run');
  set(t, 'payroll.claim_overpaid', 'pay_with_next_run');
  must(pay(t, '2027-03', LINES(t), 'mar'));
  assert.deepEqual([both(t), figures(t, a.claim.claimId), figures(t, b.claim.claimId)], [[0, 0], [0, 0], [0, 0]]);
});

test('what is owed back never comes from the account that only a write-off credited', () => {
  const t = book27();
  set(t, 'payroll.claim_overpaid', 'pay_with_next_run');
  set(t, 'payroll.net_pay_once_per', 'run');
  const one = carry(t, '2027-01', -6000, 'jan');
  const { claimId } = one.claim;
  must(settle(t, { claimId, kind: 'written_off', amountMinor: 1000, reason: 'x', date: '2027-02-01', idempotencyKey: 'w' }));
  move(t);
  const two = must(pay(t, '2027-01', LINES(t, -4000), 'jan-2', { supplementary: true, overrideReason: 'Nachtrag' }));
  must(settle(t, { claimId, kind: 'paid_in', amountMinor: 4000, entryId: hand(t, '1145', 'credit', 4000, '2027-02-02', 'h'), payerConfirmed: true, reason: 'x', idempotencyKey: 'p' }));
  stornoOn(t, one.run.entryId, '2027-02-10', 'r1');
  stornoOn(t, two.entryId, '2027-02-10', 'r2');
  assert.deepEqual([both(t), figures(t, claimId)], [[-1000, -4000], [4000, 0]]);
  const run = must(pay(t, '2027-03', LINES(t), 'mar'));
  assert.deepEqual([onAdvance(t, run.entryId), both(t)], [[['1145', 4000]], [-1000, 0]], 'the write-off beyond the claim stays, named by its own warning');
});

test('a claim that gave a set-off and lost its money again is open on its own account', () => {
  const t = book27();
  set(t, 'payroll.claim_set_off', 'same_person');
  set(t, 'payroll.claim_offset', 'by_run');
  const a = carry(t, '2027-01', -8000, 'jan');
  const { entryId } = paidIn(t, a.claim.claimId, 8000, '2027-02-10', 'pi');
  stornoOn(t, a.run.entryId, '2027-02-20', 'jan-rev');
  const b = carry(t, '2027-02', -5000, 'feb');
  must(setOff(t, b.claim.claimId, a.claim.claimId, 5000, '2027-03-01', 'so'));
  stornoOn(t, entryId, '2027-03-05', 'pi-rev');
  move(t);
  assert.deepEqual([figures(t, a.claim.claimId), claimOf(t, t.P, '2027-01').accountNumbers], [[0, 5000], ['1140']]);
  must(pay(t, '2027-03', LINES(t), 'mar'));
  assert.deepEqual([both(t), figures(t, a.claim.claimId), figures(t, b.claim.claimId)], [[0, 0], [0, 0], [0, 0]]);
});

test('R-L95: a claim taken on one account and carried again on the other names both; a transfer by hand puts it right, until it is reversed', () => {
  const t = book27();
  set(t, 'payroll.claim_offset', 'by_run');
  const { run, claim } = carry(t, '2027-01', -8000, 'jan');
  must(pay(t, '2027-02', LINES(t), 'feb'));
  stornoOn(t, run.entryId, '2027-03-01', 'jan-rev');
  move(t);
  const again = carry(t, '2027-01', -8000, 'jan-2');
  const said = () => (claimOf(t, t.P, '2027-01').warnings ?? []).filter((w) => w.code === 'claim_accounts_apart');
  assert.deepEqual([both(t), figures(t, claim.claimId)], [[-8000, 8000], [0, 0]], 'settled, and apart');
  const [w] = said();
  assert.deepEqual([w.accounts, w.transfer, w.rfReference], [
    [{ accountNumber: '1140', balanceMinor: -8000 }, { accountNumber: '1145', balanceMinor: 8000 }],
    { debitAccountNumber: '1140', creditAccountNumber: '1145', amountMinor: 8000 },
    claimOf(t, t.P, '2027-01').rfReference,
  ]);
  const entry = (key, ref, lines) => must(postEntry(t.ctx, { date: '2027-03-05', ref, description: 'Umbuchung', source: 'manual', idempotencyKey: key, lines })).entryId;
  const across = [{ account: t.acc('1140'), debit: 8000 }, { account: t.acc('1145'), credit: 8000 }];
  // Without the reference, or with another account in it, an entry says nothing of this claim.
  const plain = entry('no-ref', undefined, across);
  assert.equal(said().length, 1);
  stornoOn(t, plain, '2027-03-05', 'no-ref-rev');
  const bank = entry('bank', w.rfReference, [{ account: t.acc('1140'), debit: 100 }, { account: t.acc('1020'), credit: 100 }]);
  assert.equal(said()[0].transfer.amountMinor, 8000);
  stornoOn(t, bank, '2027-03-05', 'bank-rev');

  const moved = entry('moved', w.rfReference, across);
  assert.deepEqual([both(t), said()], [[0, 0], []]);
  const back = stornoOn(t, moved, '2027-03-06', 'moved-rev');
  assert.equal(said().length, 1, 'reversed: named again');
  stornoOn(t, back, '2027-03-07', 'moved-back');
  assert.deepEqual(said(), []);
  // The claim stands where it was moved to: January falls once more, and the refund leaves 1140 alone.
  set(t, 'payroll.claim_overpaid', 'pay_with_next_run');
  stornoOn(t, again.run.entryId, '2027-03-08', 'jan-2-rev');
  assert.deepEqual([both(t), figures(t, claim.claimId)], [[0, -8000], [8000, 0]]);
  const mar = must(pay(t, '2027-03', LINES(t), 'mar'));
  assert.deepEqual([onAdvance(t, mar.entryId), both(t)], [[['1145', 8000]], [0, 0]]);
});

test('with the setting where it was, no answer names an account and one line carries the offset', () => {
  const t = book27({ advances: true });
  set(t, 'payroll.claim_offset', 'by_run');
  must(advance(t, 3000, '2027-01-05', 'a1'));
  carry(t, '2027-01', -8000, 'jan');
  assert.equal('accountNumbers' in claimOf(t, t.P, '2027-01'), false);
  const run = must(pay(t, '2027-02', LINES(t), 'feb'));
  assert.deepEqual(onAdvance(t, run.entryId), [['1140', -11000]]);
  assert.equal(must(listPayrollNetClaims(t.ctx, {})).claims.some((c) => 'accountNumbers' in c), false);
  assert.equal(must(listPayrollNetPayRuns(t.ctx, {})).advances[0].openMinor, 0);
});
