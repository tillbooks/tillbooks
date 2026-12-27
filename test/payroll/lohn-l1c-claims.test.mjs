// Lohn slice L1c (US-Q02.9, D282 points 13 and 14; rulings R-L13, R-L18 to R-L28): THE HAND-OFF NET-PAY CLAIM.
//
// Each test is one attack of the L1c row in Q00 ("Money-path rows"), named after it; where the row says so, the 1140,
// 2260 and 5800 balances are asserted after every step, and on a fixture where nothing else is booked on 1140 the
// account invariant (1140 = sum of open - owed - excess write-off + the open advances) after every step too.
//
// SYNTHETIC BY CONSTRUCTION (lohn-l1c-support.mjs): invented people, IBANs, references, dates and amounts.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  book, pay, bal, balances, claimOf, settle, storno, handRepayment, handRefund, inboxRepayment, importLine, wageJournal, assert1140, claimRows,
  set, must, IBAN_A, IBAN_B, camtIn,
} from './lohn-l1c-support.mjs';
import { capCtx, secondWorkspace, setSetting, makeIban } from './payout-support.mjs';
import { wageJournalPost } from '../../dist/core/payroll/index.js';
import { createBankAccount, importCamt } from '../../dist/core/banking/index.js';
import { bookBankLine, reopenBankLine } from '../../dist/core/banking/bankBooking.js';
import { payrollNetPay, listPayrollNetPayRuns, payrollAdvancePost } from '../../dist/core/payroll/payout.js';
import { listPayrollNetClaims, payrollClaimSettle, claimReference, claimOnePersonEntry, claimFigures } from '../../dist/core/payroll/netClaims.js';
import { upsertEmployee } from '../../dist/core/hr/index.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';

const M = '2026-03';
const A = '2026-04';

/** Lines of a March list: Q paid 5'000.00, P carried at `pNet`. */
const march = (t, pNet = -8000, qNet = 500000) => [
  { employeeId: t.Q, netMinor: qNet },
  { employeeId: t.P, netMinor: pNet },
];

// --- The defaults: today's behaviour, byte for byte (US-Q00.G1, R-L24) -------------------------------------------

test('L1c defaults: the claim keys keep today (refuse, refuse, 5800); a default preview carries no claims key and lists no kind', () => {
  assert.equal(settingDef('payroll.negative_net')?.default, 'refuse');
  assert.equal(settingDef('payroll.claim_only_list')?.default, 'refuse');
  assert.deepEqual(settingDef('payroll.claim_only_list')?.schema.values, ['refuse', 'post']);
  assert.equal(settingDef('payroll.claim_only_list')?.humanOnly, true, 'it posts: a person sets it');
  assert.equal(settingDef('payroll.claim_writeoff_account')?.default, '5800');
  const t = book({ carry: false });
  const refused = pay(t, M, march(t), 'd-1');
  assert.equal(refused.error, 'negative_net', 'refuse (default) still stops the whole list');
  const pv = must(payrollNetPay(t.ctx, { runMonth: M, bankAccountId: t.bankAccountId, lines: [{ employeeId: t.Q, netMinor: 500000 }], idempotencyKey: 'd-2' }), 'preview');
  assert.equal('claims' in pv.preview, false, 'R-L24: the claims key is omitted when empty (the plan hash of an old request stays the same)');
  assert.equal('openClaims' in pv, false);
  must(pay(t, M, [{ employeeId: t.Q, netMinor: 500000 }], 'd-3'), 'run');
  const listed = must(listPayrollNetPayRuns(t.ctx, {}), 'list');
  assert.equal('kind' in listed.runs[0], false, 'R-L28: a net-pay row has no kind key');
  assert.equal('warnings' in listed, false);
  assert.deepEqual(claimRows(t).heads + claimRows(t).lines + claimRows(t).claimRuns, 0, 'the default writes no claim row');
});

// --- carry_forward inside the run's own entry ---------------------------------------------------------------------

test('L1c: under carry_forward the March entry carries 1140 debit 80.00 / 2260 credit 80.00 beside today\'s lines, one entry, and April offsets nothing', () => {
  const t = book();
  const before = claimRows(t).entries;
  const n1 = must(pay(t, M, march(t), 'n1'), 'N1');
  assert.equal(claimRows(t).entries, before + 1, 'ONE entry, no second claim entry');
  const lines = t.store.db
    .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid')
    .all(n1.entryId)
    .map((r) => [r.number, r.d, r.c]);
  assert.deepEqual(lines, [['2260', 500000, 0], ['1140', 8000, 0], ['2260', 0, 8000], ['1020', 0, 500000]]);
  const entry = t.store.db.prepare('SELECT description FROM journal_entry WHERE id = ?').get(n1.entryId);
  assert.equal(entry.description, 'Nettolöhne 2026-03');
  assert.deepEqual(n1.run.claims, [{ employeeId: t.P, netMinor: -8000 }]);
  assert.ok(n1.warnings.some((w) => w.code === 'negative_net_carried'));
  assert.equal(bal(t, '1140'), 8000);
  assert1140(t, 'after N1');
  // April: P is paid 3'000.00 in full; no run offsets a claim in L1c.
  const april = must(pay(t, A, [{ employeeId: t.P, netMinor: 300000 }], 'apr'), 'April');
  assert.equal(april.run.fileTotalMinor, 300000, 'the April run docks nothing');
  assert.equal(april.run.totalOffsetMinor, 0);
  assert.equal(claimOf(t, t.P, M).openMinor, 8000, 'the 80.00 claim stays open beside an April net of 3\'000.00');
  assert1140(t, 'after April');
});

test('L1c: paid_in 80.00 on the bank inbox\'s entry carrying the RF reference leaves 0.00 open; above the open amount is refused; a reversed settlement re-opens, a double storno closes again', () => {
  const t = book();
  must(pay(t, M, march(t), 'n1'), 'N1');
  const c = claimOf(t, t.P, M);
  const e = inboxRepayment(t, { amountMinor: 8000, date: '2026-04-10', rf: c.rfReference, key: 'e' });
  assert.equal(bal(t, '1140'), 0);
  const over = settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 8001, entryId: e.entryId, idempotencyKey: 'over' });
  assert.equal(over.error, 'settle_exceeds_open');
  const pv = must(payrollClaimSettle(t.ctx, { claimId: c.claimId, kind: 'paid_in', amountMinor: 8000, entryId: e.entryId, idempotencyKey: 's1' }), 'preview');
  assert.equal(pv.preview.openAfterMinor, 0);
  assert.equal(claimRows(t).moves, 0, 'a preview writes nothing (P8)');
  // A payment is judged on the figure the person saw too, not only a write-off.
  const seen = settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 8000, entryId: e.entryId, expectOpenMinor: 9000, idempotencyKey: 's0' });
  assert.deepEqual([seen.error, seen.openMinor], ['claim_open_changed', 8000]);
  const s1 = must(settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 8000, entryId: e.entryId, idempotencyKey: 's1' }), 'paid_in');
  assert.equal(s1.openAfterMinor, 0);
  assert.equal('warnings' in s1, false, 'tied by the RF reference: no payer confirmation, no claim_reference_missing');
  assert.equal(claimOf(t, t.P, M).openMinor, 0);
  assert1140(t, 'after paid_in');
  assert.equal(settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 1, entryId: e.entryId, idempotencyKey: 's2' }).error, 'claim_settled');
  // The bank booking is taken back (the inbox reopens the line, reversing its entry): the settlement falls with it.
  must(reopenBankLine(t.ctx, { bankTxnId: e.bankTxnId, idempotencyKey: 'e-reopen' }), 'reopen');
  assert.equal(claimOf(t, t.P, M).openMinor, 8000, 'a reversed settlement entry re-opens its amount');
  assert.equal(bal(t, '1140'), 8000);
  assert1140(t, 'after E reversed');
  // A hand-booked repayment (no RF line: a person confirms the payer), reversed and the reversal reversed.
  const h = handRepayment(t, 8000, '2026-04-12', 'h');
  const asked = settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 8000, entryId: h, idempotencyKey: 'h-no' });
  assert.equal(asked.error, 'claim_payer_unconfirmed');
  assert.deepEqual([asked.entryCreditMinor, asked.entryLeftMinor], [8000, 8000], 'the question says what the entry still has, as provider_carried does');
  const sh = must(settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 8000, entryId: h, payerConfirmed: true, reason: 'Bareinzahlung am Schalter', idempotencyKey: 'h-1' }), 'paid_in by hand');
  assert.ok(sh.warnings.some((w) => w.code === 'claim_reference_missing'));
  assert.equal(claimOf(t, t.P, M).openMinor, 0);
  assert1140(t, 'after H');
  const hPrime = storno(t, h, 'h-rev');
  assert.equal(claimOf(t, t.P, M).openMinor, 8000, 'the reversed repayment re-opens the claim');
  assert1140(t, "after H'");
  storno(t, hPrime, 'h-rev-rev');
  assert.equal(claimOf(t, t.P, M).openMinor, 0, 'a double storno revives the settlement (isLiveNow)');
  assert.equal(bal(t, '1140'), 0);
  assert1140(t, 'after the double storno');
});

// --- r6 M4 / r5 N4: the run reversed after a repayment (owed to the person, R-L18, R-L20) ----------------------------

test('L1c r6 M4: N1 reversed after a 50.00 repayment and R2 carrying P at -50.00 reads open 0.00 and pays Q', () => {
  const t = book();
  const n1 = must(pay(t, M, march(t), 'n1'), 'N1');
  const c = claimOf(t, t.P, M);
  const e = handRepayment(t, 5000, '2026-04-10', 'e');
  must(settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 5000, entryId: e, payerConfirmed: true, reason: 'Teilrückzahlung', idempotencyKey: 'p50' }), 'paid_in 50');
  assert.equal(claimOf(t, t.P, M).openMinor, 3000);
  assert1140(t, 'after 50.00 paid in');
  storno(t, n1.entryId, 'n1-rev');
  const r2 = must(pay(t, M, march(t, -5000), 'r2'), 'R2');
  assert.equal(r2.run.fileTotalMinor, 500000, 'Q\'s March wage is paid by R2');
  const after = claimOf(t, t.P, M);
  assert.deepEqual([after.claimedMinor, after.moneyMinor, after.openMinor, after.owedMinor], [5000, 5000, 0, 0]);
  assert.equal(bal(t, '1140'), 0);
  assert1140(t, 'after R2');
});

test('L1c r6 M4: R2 carrying P at +20.00 reads owed 50.00 with claim_overpaid, pays Q, and refunded 50.00 on the payment\'s entry closes it', () => {
  const t = book();
  const n1 = must(pay(t, M, march(t), 'n1'), 'N1');
  const c = claimOf(t, t.P, M);
  const e = handRepayment(t, 5000, '2026-04-10', 'e');
  must(settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 5000, entryId: e, payerConfirmed: true, reason: 'Teilrückzahlung', idempotencyKey: 'p50' }), 'paid_in 50');
  storno(t, n1.entryId, 'n1-rev');
  const r2 = must(pay(t, M, march(t, 2000), 'r2'), 'R2');
  assert.equal(r2.run.fileTotalMinor, 502000, 'nobody\'s run is held: Q and P are paid');
  const owed = claimOf(t, t.P, M);
  assert.deepEqual([owed.claimedMinor, owed.moneyMinor, owed.owedMinor, owed.openMinor], [0, 5000, 5000, 0]);
  assert.deepEqual(owed.warnings.find((w) => w.code === 'claim_overpaid')?.owedMinor, 5000);
  assert.equal(bal(t, '1140'), -5000, '1140 50.00 credit');
  assert1140(t, 'owed 50.00');
  const pmt = handRefund(t, 6000, '2026-05-05', 'refund');
  const tooMuch = settle(t, { claimId: c.claimId, kind: 'refunded', amountMinor: 5001, entryId: pmt, payerConfirmed: true, reason: 'Guthaben ausbezahlt', idempotencyKey: 'rf-over' });
  assert.equal(tooMuch.error, 'refund_exceeds_owed');
  assert.equal(tooMuch.owedMinor, 5000);
  assert.equal(settle(t, { claimId: c.claimId, kind: 'refunded', amountMinor: 5000, entryId: pmt, idempotencyKey: 'rf-no' }).error, 'claim_payer_unconfirmed');
  const done = must(settle(t, { claimId: c.claimId, kind: 'refunded', amountMinor: 5000, entryId: pmt, payerConfirmed: true, reason: 'Guthaben ausbezahlt', idempotencyKey: 'rf-1' }), 'refunded');
  assert.equal(done.owedAfterMinor, 0);
  const closed = claimOf(t, t.P, M);
  assert.deepEqual([closed.moneyMinor, closed.owedMinor, closed.openMinor], [0, 0, 0]);
  assert.equal((closed.warnings ?? []).some((w) => w.code === 'claim_overpaid'), false);
});

// --- r7 M1: the three write-off sequences (R-L20), 1140 and 5800 after each step -----------------------------------

test('L1c r7 M1 sequence 1: written off, then the claim falls away: excess 80.00, never owed, refunded refused, W reversed ends 0/0', () => {
  const t = book();
  const n1 = must(pay(t, M, march(t), 'n1'), 'N1');
  const c = claimOf(t, t.P, M);
  assert.deepEqual([balances(t).a1140, balances(t).a5800], [8000, 0]);
  assert1140(t, 'N1');
  const w = must(settle(t, { claimId: c.claimId, kind: 'written_off', amountMinor: 8000, reason: 'Austritt ohne Rückzahlung', date: '2026-07-15', idempotencyKey: 'w' }), 'W');
  assert.deepEqual(w.posting, [{ accountNumber: '5800', debitMinor: 8000 }, { accountNumber: '1140', creditMinor: 8000 }]);
  assert.equal(t.store.db.prepare('SELECT description FROM journal_entry WHERE id = ?').get(w.entryId).description, 'Lohnforderung abgeschrieben 03/2026', 'the reason never reaches the entry text');
  let s = claimOf(t, t.P, M);
  assert.deepEqual([s.writtenOffMinor, s.openMinor], [8000, 0]);
  assert.deepEqual([balances(t).a1140, balances(t).a5800], [0, 8000]);
  assert1140(t, 'W');
  storno(t, n1.entryId, 'n1-rev');
  s = claimOf(t, t.P, M);
  assert.deepEqual([s.claimedMinor, s.moneyMinor, s.owedMinor, s.excessWriteoffMinor, s.openMinor], [0, 0, 0, 8000, 0]);
  const excess = s.warnings.find((x) => x.code === 'claim_writeoff_excess');
  assert.deepEqual(excess.writeoffEntryIds, [w.entryId], 'the warning names W');
  assert.equal((s.warnings ?? []).some((x) => x.code === 'claim_overpaid'), false, 'a write-off is never owed');
  assert.deepEqual([balances(t).a1140, balances(t).a5800], [-8000, 8000]);
  assert1140(t, "N1'");
  must(pay(t, M, [{ employeeId: t.Q, netMinor: 500000 }], 'n2'), 'N2 (Q only)');
  assert.deepEqual([balances(t).a1140, balances(t).a5800], [-8000, 8000], 'nothing on the claim changes');
  assert1140(t, 'N2');
  // Mutant killed: owed counting write-offs would owe P 80.00 here and accept the refund.
  const refused = settle(t, { claimId: c.claimId, kind: 'refunded', amountMinor: 8000, entryId: 'entry_never', payerConfirmed: true, reason: 'Auszahlung', idempotencyKey: 'rf' });
  assert.equal(refused.error, 'refund_exceeds_owed');
  assert.equal(refused.owedMinor, 0);
  storno(t, w.entryId, 'w-rev');
  s = claimOf(t, t.P, M);
  assert.deepEqual([s.writtenOffMinor, s.excessWriteoffMinor, s.openMinor, s.owedMinor], [0, 0, 0, 0]);
  assert.deepEqual([balances(t).a1140, balances(t).a5800], [0, 0], 'nobody owes anybody');
  assert1140(t, "W'");
});

test('L1c r7 M1 sequence 2: partly repaid, partly written off, then re-run smaller: owed 0.00 and excess 30.00, never owed 30.00', () => {
  const t = book();
  const n1 = must(pay(t, M, march(t), 'n1'), 'N1');
  const c = claimOf(t, t.P, M);
  const e = handRepayment(t, 5000, '2026-04-10', 'e');
  must(settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 5000, entryId: e, payerConfirmed: true, reason: 'Teilrückzahlung', idempotencyKey: 'p' }), 'paid_in');
  assert.deepEqual([balances(t).a1140, balances(t).a5800, claimOf(t, t.P, M).openMinor], [3000, 0, 3000]);
  assert1140(t, 'E');
  const w = must(settle(t, { claimId: c.claimId, kind: 'written_off', amountMinor: 3000, reason: 'Rest uneinbringlich', date: '2026-07-15', idempotencyKey: 'w' }), 'W');
  assert.deepEqual([balances(t).a1140, balances(t).a5800, claimOf(t, t.P, M).openMinor], [0, 3000, 0]);
  assert1140(t, 'W');
  storno(t, n1.entryId, 'n1-rev');
  let s = claimOf(t, t.P, M);
  assert.deepEqual([s.claimedMinor, s.moneyMinor, s.owedMinor, s.excessWriteoffMinor], [0, 5000, 5000, 3000]);
  assert.ok(s.warnings.some((x) => x.code === 'claim_overpaid'));
  assert.ok(s.warnings.some((x) => x.code === 'claim_writeoff_excess'));
  assert.deepEqual([balances(t).a1140, balances(t).a5800], [-8000, 3000]);
  assert1140(t, "N1'");
  must(pay(t, M, march(t, -5000), 'n2'), 'N2');
  s = claimOf(t, t.P, M);
  assert.deepEqual([s.claimedMinor, s.owedMinor, s.openMinor, s.excessWriteoffMinor], [5000, 0, 0, 3000], 'r7 counted the 30.00 as owed; it is excess');
  assert.deepEqual([balances(t).a1140, balances(t).a5800], [-3000, 3000]);
  assert1140(t, 'N2');
  storno(t, w.entryId, 'w-rev');
  s = claimOf(t, t.P, M);
  assert.deepEqual([s.excessWriteoffMinor, s.owedMinor, s.openMinor], [0, 0, 0]);
  assert.deepEqual([balances(t).a1140, balances(t).a5800], [0, 0]);
  assert1140(t, "W'");
});

test('L1c r7 M1 sequence 3: a repayment after a write-off answers claim_settled with the hint; after W\' the paid_in closes the claim', () => {
  const t = book();
  must(pay(t, M, march(t), 'n1'), 'N1');
  const c = claimOf(t, t.P, M);
  const w = must(settle(t, { claimId: c.claimId, kind: 'written_off', amountMinor: 8000, reason: 'Austritt', date: '2026-07-15', idempotencyKey: 'w' }), 'W');
  assert.deepEqual([balances(t).a1140, balances(t).a5800], [0, 8000]);
  const e3 = handRepayment(t, 8000, '2026-07-18', 'e3');
  assert.equal(bal(t, '1140'), -8000, '1140 80.00 credit until the repayment is recorded');
  const refused = settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 8000, entryId: e3, payerConfirmed: true, reason: 'Nachzahlung', idempotencyKey: 'p-early' });
  assert.equal(refused.error, 'claim_settled');
  assert.deepEqual(refused.writeoffEntryIds, [w.entryId]);
  assert.match(refused.hint, /reverse it with reverse_entry/);
  storno(t, w.entryId, 'w-rev');
  assert.equal(claimOf(t, t.P, M).openMinor, 8000);
  assert.deepEqual([balances(t).a1140, balances(t).a5800], [0, 0]);
  must(settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 8000, entryId: e3, payerConfirmed: true, reason: 'Nachzahlung', idempotencyKey: 'p' }), 'paid_in');
  assert.equal(claimOf(t, t.P, M).openMinor, 0);
  assert.deepEqual([balances(t).a1140, balances(t).a5800], [0, 0]);
  assert1140(t, 'closed');
});

test('L1c r8 LOW b: provider_carried after a write-off answers claim_settled with the same hint; a write-off of 80.00 on a claim re-run at 30.00 warns 50.00 excess and 30.00 to write off again', () => {
  const t = book();
  const n1 = must(pay(t, M, march(t), 'n1'), 'N1');
  const c = claimOf(t, t.P, M);
  const w = must(settle(t, { claimId: c.claimId, kind: 'written_off', amountMinor: 8000, reason: 'Austritt', date: '2026-07-15', idempotencyKey: 'w' }), 'W');
  const apr = wageJournal(t, { date: '2026-04-30', grossMinor: 300000, credit1140: 8000, key: 'wj-apr' });
  const refused = settle(t, { claimId: c.claimId, kind: 'provider_carried', amountMinor: 8000, wageJournalPostId: apr.wageJournalPostId, journalLineId: apr.lineId, payerConfirmed: true, reason: 'Lohnprogramm verrechnet', idempotencyKey: 'pc' });
  assert.equal(refused.error, 'claim_settled');
  assert.deepEqual(refused.writeoffEntryIds, [w.entryId]);
  assert.match(refused.hint, /reverse it with reverse_entry .* then record provider_carried/);
  // The partly-excess write-off: N1 reversed, March re-run carrying P at -30.00.
  const t2 = book();
  const m1 = must(pay(t2, M, march(t2), 'n1'), 'N1');
  const c2 = claimOf(t2, t2.P, M);
  must(settle(t2, { claimId: c2.claimId, kind: 'written_off', amountMinor: 8000, reason: 'Austritt', date: '2026-07-15', idempotencyKey: 'w' }), 'W');
  storno(t2, m1.entryId, 'n1-rev');
  must(pay(t2, M, march(t2, -3000), 'n2'), 'N2 at -30.00');
  const s = claimOf(t2, t2.P, M);
  const ex = s.warnings.find((x) => x.code === 'claim_writeoff_excess');
  assert.deepEqual([ex.excessWriteoffMinor, ex.writeOffAgainMinor], [5000, 3000]);
  assert.match(ex.hint, /write off again the 3000 Rappen/);
  assert1140(t2, 'partly excess');
  assert.ok(n1.entryId);
});

test('L1c R-L20: the state of a claim is the pure figures of claimed, money and written off (the mutants of r7 M1 turn red here)', () => {
  // Sequence 1 after N1': owed 0 and excess 80 (mutant: owed counts write-offs -> owed 80).
  assert.deepEqual(claimFigures(0, 0, 8000), { claimedMinor: 0, moneyMinor: 0, writtenOffMinor: 8000, owedMinor: 0, openMinor: 0, excessWriteoffMinor: 8000 });
  // Sequence 2 after N2: claimed 50, money 50, written off 30: owed 0, excess 30 (r7 said owed 30).
  assert.deepEqual(claimFigures(5000, 5000, 3000), { claimedMinor: 5000, moneyMinor: 5000, writtenOffMinor: 3000, owedMinor: 0, openMinor: 0, excessWriteoffMinor: 3000 });
  // A write-off absorbs only what the money left: claimed 80, money 50, written off 30 -> open 0, excess 0.
  assert.deepEqual(claimFigures(8000, 5000, 3000).openMinor, 0);
  assert.deepEqual(claimFigures(8000, 5000, 3000).excessWriteoffMinor, 0);
  // Owed when the money exceeds the claim, whatever is written off.
  assert.deepEqual([claimFigures(0, 5000, 3000).owedMinor, claimFigures(0, 5000, 3000).excessWriteoffMinor], [5000, 3000]);
  // The identity the 1140 invariant rests on: claimed - money - written off = open - owed - excess, everywhere.
  for (const cl of [0, 3000, 8000]) for (const mo of [0, 2000, 5000, 9000]) for (const wo of [0, 1000, 3000, 8000]) {
    const f = claimFigures(cl, mo, wo);
    assert.equal(cl - mo - wo, f.openMinor - f.owedMinor - f.excessWriteoffMinor, `${cl}/${mo}/${wo}`);
  }
});

// --- r7 M2: case 3, the one-person GmbH (R-L21, R-L25), 1140 and 2260 after each step -------------------------------

const PAY = ['hr.payroll', 'pay', 'post', 'hr.read'];
const pOnly = (t, net = -8000) => [{ employeeId: t.P, netMinor: net }];
/** March's provider journal of the one-person GmbH: it leaves 2260 at 80.00 debit. */
const marchJournal = (t) => wageJournal(t, { date: '2026-03-31', grossMinor: 100000, debit2260: 8000, key: 'wj-mar' });
const claimRunRow = (t, id) => t.store.db.prepare('SELECT * FROM payroll_net_claim_runs WHERE workspace_id = ? AND id = ?').get(t.workspaceId, id);
const b1140and2260 = (t) => [bal(t, '1140'), bal(t, '2260')];
/** April's net on 2260 from April's journal (gross 1'000.00 less the 80.00 the provider deducts). */
const APRIL_NET = 92000;

test('L1c r7 M2 case 3 under refuse (default): nothing_to_pay with claim_not_recorded naming -80.00, nothing written', () => {
  const t = book();
  marchJournal(t);
  assert.deepEqual(b1140and2260(t), [0, 8000]);
  const before = claimRows(t);
  const res = pay(t, M, pOnly(t), 'k3');
  assert.equal(res.error, 'nothing_to_pay');
  const info = res.info.find((i) => i.code === 'claim_not_recorded');
  assert.deepEqual(info.employees, [{ employeeId: t.P, netMinor: -8000 }]);
  assert.equal(info.setting, 'payroll.claim_only_list');
  assert.deepEqual(claimRows(t), before, 'nothing written: no entry, no run, no claim row');
  assert.deepEqual(b1140and2260(t), [0, 8000]);
  // Under skip (not carry_forward) nothing is carried, so there is no claim to name.
  set(t, 'payroll.negative_net', 'skip');
  assert.equal(pay(t, M, pOnly(t), 'k3-skip').info, undefined);
});

test('L1c r7 M2 case 3 under post: claim-only run K3 (regular, hand-off only), 1140 80.00 / 2260 0.00; provider_carried on April\'s line closes it', () => {
  const t = book({ claimOnly: 'post' });
  marchJournal(t);
  const pv = must(payrollNetPay(t.ctx, { runMonth: M, bankAccountId: t.bankAccountId, lines: pOnly(t), idempotencyKey: 'k3' }), 'preview');
  assert.equal(pv.preview.kind, 'claim_only');
  assert.deepEqual(pv.preview.posting, [{ accountNumber: '1140', debitMinor: 8000 }, { accountNumber: '2260', creditMinor: 8000 }]);
  assert.ok(pv.warnings.some((w) => w.code === 'negative_net_carried'));
  assert.equal(claimRows(t).claimRuns, 0, 'the preview writes nothing');
  const k3 = must(pay(t, M, pOnly(t), 'k3'), 'K3');
  assert.equal(k3.transmitted, false);
  assert.equal(k3.xmlBase64, undefined, 'no payment file');
  const row = claimRunRow(t, k3.claimRunId);
  assert.deepEqual([row.run_kind, row.supplementary_reason, row.request_id, row.entry_id], ['regular', null, null, k3.entryId]);
  assert.equal('source' in row || 'inhouse_run_id' in row, false, 'R-L38: hand-off only, no source and no in-house link');
  assert.equal(t.store.db.prepare('SELECT description FROM journal_entry WHERE id = ?').get(k3.entryId).description, 'Nettolöhne 2026-03');
  assert.deepEqual(b1140and2260(t), [8000, 0]);
  assert.equal(claimOf(t, t.P, M).openMinor, 8000);
  assert1140(t, 'K3');
  const apr = wageJournal(t, { date: '2026-04-30', grossMinor: 100000, credit1140: 8000, key: 'wj-apr' });
  // April's journal credits 2260 with April's own net (920.00), which April's net-pay run pays: read it apart.
  assert.deepEqual(b1140and2260(t), [0, -APRIL_NET]);
  const unconfirmed = settle(t, { claimId: claimOf(t, t.P, M).claimId, kind: 'provider_carried', amountMinor: 8000, wageJournalPostId: apr.wageJournalPostId, journalLineId: apr.lineId, idempotencyKey: 'pc-no' });
  assert.equal(unconfirmed.error, 'claim_payer_unconfirmed');
  assert.equal(unconfirmed.wageJournal.lineCreditMinor, 8000, 'the refusal shows the line');
  assert.deepEqual(unconfirmed.advancesOfPerson, [], 'and the person\'s advances');
  must(settle(t, { claimId: claimOf(t, t.P, M).claimId, kind: 'provider_carried', amountMinor: 8000, wageJournalPostId: apr.wageJournalPostId, journalLineId: apr.lineId, payerConfirmed: true, reason: 'April-Abrechnung zieht 80.00 ab', idempotencyKey: 'pc' }), 'provider_carried');
  assert.equal(claimOf(t, t.P, M).openMinor, 0);
  assert.deepEqual(b1140and2260(t), [0, -APRIL_NET]);
  assert1140(t, 'provider_carried');
  // The same line never serves twice: a second claim on the same 80.00 finds nothing left.
  must(pay(t, A, pOnly(t, -3000), 'k4'), 'April claim-only run');
  const twice = settle(t, { claimId: claimOf(t, t.P, A).claimId, kind: 'provider_carried', amountMinor: 3000, wageJournalPostId: apr.wageJournalPostId, journalLineId: apr.lineId, payerConfirmed: true, reason: 'nochmals', idempotencyKey: 'pc-2' });
  assert.equal(twice.error, 'entry_not_claim_credit');
  assert.equal(twice.leftMinor, 0);
  // With no claim head there is nothing to name.
  assert.equal(settle(t, { claimId: 'pcl_none', kind: 'provider_carried', amountMinor: 100, wageJournalPostId: apr.wageJournalPostId, journalLineId: apr.lineId, payerConfirmed: true, reason: 'x', idempotencyKey: 'pc-3' }).error, 'claim_unknown');
});

test('L1c r7 M2 case 3, stayed on refuse past April: 1140 80.00 credit with nothing to match; then post and the same list post K3 and provider_carried closes it', () => {
  const t = book();
  marchJournal(t);
  assert.equal(pay(t, M, pOnly(t), 'k3-refused').error, 'nothing_to_pay');
  const apr = wageJournal(t, { date: '2026-04-30', grossMinor: 100000, credit1140: 8000, key: 'wj-apr' });
  assert.deepEqual(b1140and2260(t), [-8000, 8000 - APRIL_NET], '1140 80.00 credit with nothing to match');
  set(t, 'payroll.claim_only_list', 'post');
  must(pay(t, M, pOnly(t), 'k3'), 'K3 (the month is still free)');
  assert.deepEqual(b1140and2260(t), [0, -APRIL_NET]);
  assert.equal(claimOf(t, t.P, M).openMinor, 8000);
  must(settle(t, { claimId: claimOf(t, t.P, M).claimId, kind: 'provider_carried', amountMinor: 8000, wageJournalPostId: apr.wageJournalPostId, journalLineId: apr.lineId, payerConfirmed: true, reason: 'April-Abrechnung', idempotencyKey: 'pc' }), 'provider_carried');
  assert.equal(claimOf(t, t.P, M).openMinor, 0);
});

test('L1c r7 M2: K3 counts as a run of March (month_already_paid, employee_already_paid naming P), replays its key, and its reversal frees March', () => {
  const t = book({ claimOnly: 'post' });
  const k3 = must(pay(t, M, pOnly(t), 'k3'), 'K3');
  const rows = claimRows(t);
  assert.deepEqual(must(pay(t, M, pOnly(t), 'k3'), 'replay'), k3, 'the same key replays the answer');
  assert.deepEqual(claimRows(t), rows, 'and writes no row');
  const second = pay(t, M, [{ employeeId: t.Q, netMinor: 500000 }], 'second');
  assert.equal(second.error, 'month_already_paid');
  assert.deepEqual(second.runIds, [k3.claimRunId]);
  const sup = pay(t, M, pOnly(t, -3000), 'sup-p', { supplementary: true, overrideReason: 'Korrektur März' });
  assert.equal(sup.error, 'employee_already_paid');
  assert.deepEqual(sup.employees.map((e) => [e.employeeId, e.runId]), [[t.P, k3.claimRunId]]);
  const supNet = pay(t, M, [{ employeeId: t.P, netMinor: 10000 }], 'sup-p-net', { supplementary: true, overrideReason: 'Korrektur März' });
  assert.equal(supNet.error, 'employee_already_paid', 'a supplementary net-pay run naming P is refused too');
  // A supplementary claim-only run is stored supplementary and counted the same way.
  const kq = must(pay(t, M, [{ employeeId: t.Q, netMinor: -3000 }], 'sup-q', { supplementary: true, overrideReason: 'Q nachgetragen' }), 'supplementary claim-only');
  const rq = claimRunRow(t, kq.claimRunId);
  assert.deepEqual([rq.run_kind, rq.supplementary_reason], ['supplementary', 'Q nachgetragen']);
  assert.equal(t.store.db.prepare('SELECT description FROM journal_entry WHERE id = ?').get(kq.entryId).description, 'Nettolöhne 2026-03, Nachzahlung');
  const supQ = pay(t, M, [{ employeeId: t.Q, netMinor: 500000 }], 'sup-q-2', { supplementary: true, overrideReason: 'nochmals' });
  assert.equal(supQ.error, 'employee_already_paid');
  assert.deepEqual(supQ.employees.map((e) => [e.employeeId, e.runId]), [[t.Q, kq.claimRunId]]);
  // Reversals free March, and the claim reads claimed 0.00.
  storno(t, kq.entryId, 'kq-rev');
  storno(t, k3.entryId, 'k3-rev');
  assert.deepEqual([claimOf(t, t.P, M).claimedMinor, claimOf(t, t.P, M).openMinor], [0, 0]);
  assert.equal(bal(t, '1140'), 0);
  assert1140(t, 'K3 reversed');
  must(pay(t, M, march(t), 'n1'), 'March is free again');
});

test('L1c r8 M1 four eyes: Anna prepares the claim-only March list (Q1), Beat releases it (K3 with request_id Q1, release row run_id NULL), a second release and a withdrawal answer already_released with claimRunId', () => {
  const t = book({ claimOnly: 'post' });
  marchJournal(t);
  set(t, 'payroll.run_release_by_other', 'on');
  const anna = capCtx(t, 'anna', PAY);
  const beat = capCtx(t, 'beat', PAY);
  const base = { runMonth: M, bankAccountId: t.bankAccountId };
  const before = claimRows(t);
  const q1 = must(payrollNetPay(anna, { ...base, lines: pOnly(t), confirm: true, idempotencyKey: 'q1' }), 'prepare');
  assert.equal(q1.awaitingRelease, true);
  const request = t.store.db.prepare('SELECT * FROM payroll_net_pay_requests WHERE id = ?').get(q1.releaseRequestId);
  assert.deepEqual([request.total_net_minor, request.file_total_minor], [0, 0]);
  assert.deepEqual({ ...claimRows(t), requests: before.requests }, before, 'nothing posted, only the request');
  assert.deepEqual(b1140and2260(t), [0, 8000]);
  assert.deepEqual(must(listPayrollNetPayRuns(t.ctx, {}), 'list').awaitingRelease.map((q) => q.releaseRequestId), [q1.releaseRequestId]);
  const release = { ...base, releaseRequestId: q1.releaseRequestId };
  assert.equal(payrollNetPay(anna, { ...release, confirm: true, idempotencyKey: 'r-self' }).error, 'release_by_creator');
  const k3 = must(payrollNetPay(beat, { ...release, confirm: true, idempotencyKey: 'r1' }), 'release');
  const row = claimRunRow(t, k3.claimRunId);
  assert.equal(row.request_id, q1.releaseRequestId);
  const rel = t.store.db.prepare('SELECT * FROM payroll_net_pay_releases WHERE workspace_id = ? AND request_id = ?').all(t.workspaceId, q1.releaseRequestId);
  assert.deepEqual(rel.map((r) => [r.run_id, r.kind, r.actor]), [[null, 'release', 'beat']]);
  assert.deepEqual(b1140and2260(t), [8000, 0]);
  const after = claimRows(t);
  const again = payrollNetPay(beat, { ...release, confirm: true, idempotencyKey: 'r2' });
  assert.equal(again.error, 'already_released');
  assert.deepEqual([again.runId, again.claimRunId], [null, k3.claimRunId]);
  const withdraw = payrollNetPay(anna, { ...release, withdraw: true, confirm: true, idempotencyKey: 'w' });
  assert.equal(withdraw.error, 'already_released');
  assert.equal(withdraw.claimRunId, k3.claimRunId);
  assert.deepEqual(claimRows(t), after, 'nothing written');
  assert.deepEqual(b1140and2260(t), [8000, 0]);
  const listed = must(listPayrollNetPayRuns(t.ctx, {}), 'list');
  assert.deepEqual(listed.awaitingRelease, []);
  const k3Row = listed.runs.find((r) => r.runId === k3.claimRunId);
  assert.deepEqual(
    [k3Row.kind, k3Row.nbOfTxs, k3Row.transfers, k3Row.status, k3Row.requestId, k3Row.runKind, k3Row.totalClaimMinor],
    ['claim_only', 0, [], 'standing', q1.releaseRequestId, 'regular', 8000],
  );
  // Mutant killed: the release writes K3's id into run_id. The foreign key to payroll_net_pay_runs refuses it.
  const q2 = must(payrollNetPay(anna, { runMonth: A, bankAccountId: t.bankAccountId, lines: pOnly(t), confirm: true, idempotencyKey: 'q2' }), 'prepare April');
  assert.throws(
    () => t.store.db.prepare("INSERT INTO payroll_net_pay_releases (id, workspace_id, request_id, run_id, actor, kind, created_at) VALUES ('prl_m', ?, ?, ?, 'beat', 'release', '2026-04-30T10:00:00Z')").run(t.workspaceId, q2.releaseRequestId, k3.claimRunId),
    /FOREIGN KEY/,
  );
  storno(t, k3.entryId, 'k3-rev');
  assert.equal(must(listPayrollNetPayRuns(t.ctx, {}), 'list').runs.find((r) => r.runId === k3.claimRunId).status, 'reversed', 'its status by isLiveNow');
});

test('L1c r6 LOW e: under run_release_by_other the prepared plan hash covers the claim lines (a switched negative_net refuses the release)', () => {
  const t = book();
  set(t, 'payroll.run_release_by_other', 'on');
  const anna = capCtx(t, 'anna', PAY);
  const beat = capCtx(t, 'beat', PAY);
  const q1 = must(payrollNetPay(anna, { runMonth: M, bankAccountId: t.bankAccountId, lines: march(t), confirm: true, idempotencyKey: 'q1' }), 'prepare');
  set(t, 'payroll.negative_net', 'skip');
  const before = claimRows(t);
  const res = payrollNetPay(beat, { runMonth: M, bankAccountId: t.bankAccountId, releaseRequestId: q1.releaseRequestId, confirm: true, idempotencyKey: 'r' });
  assert.equal(res.error, 'release_plan_changed', 'the same transfers, a different claim: the hash differs');
  assert.deepEqual(claimRows(t), before);
});

test('L1c R-L27: the in-house flag is not an input of the MCP verb: a call or a line carrying it is invalid_input, nothing written', () => {
  const t = book({ claimOnly: 'post' });
  const before = claimRows(t);
  for (const k of ['inhouse', 'inhouseClaim', 'inhouseRunId']) {
    const top = pay(t, M, march(t), `top-${k}`, { [k]: true });
    assert.equal(top.error, 'invalid_input', `top-level ${k}`);
    assert.equal(top.field, k);
    const lines = march(t);
    lines[1] = { ...lines[1], [k]: k === 'inhouseRunId' ? 'run_x' : true };
    const inLine = pay(t, M, lines, `line-${k}`);
    assert.equal(inLine.error, 'invalid_input', `line ${k}`);
  }
  assert.deepEqual(claimRows(t), before);
});

test('L1c r7 LOW j, as re-cut by R-L94: P -80.00 and Q offset in full by an advance is a net-pay run without a file, whatever payroll.claim_only_list says', () => {
  for (const claimOnly of ['refuse', 'post']) {
    const t = book({ advances: true, claimOnly });
    must(payrollAdvancePost(t.ctx, { employeeId: t.Q, amountMinor: 500000, date: '2026-03-10', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'adv-q' }), 'advance Q');
    const run = must(pay(t, M, march(t), 'j'), 'run');
    assert.deepEqual([run.claimRunId, run.painFileId, run.xmlBase64, run.run.totalOffsetMinor], [undefined, null, undefined, 500000]);
    assert.equal(claimOf(t, t.P, M).openMinor, 8000);
    assert.equal(must(listPayrollNetPayRuns(t.ctx, {}), 'list').advances[0].openMinor, 0, 'the advance is settled');
    assert1140(t, 'claim beside an offset, nothing wired');
  }
});

// --- Runs reversed, revived and sent twice (R-L13, R-L23, r6 M3, r6 M5, r7 LOW b, r7 LOW c) ---------------------------

test('L1c r7 LOW b, r6 M3: under run the list sent twice and R2 reversed reads claimed 80.00, with the 1140 invariant after every step', () => {
  const t = book();
  set(t, 'payroll.net_pay_once_per', 'run');
  must(pay(t, M, march(t), 'r1'), 'R1');
  assert1140(t, 'R1');
  const r2 = must(pay(t, M, march(t), 'r2'), 'R2 (same list, fresh key)');
  assert.equal(claimOf(t, t.P, M).claimedMinor, 16000, 'both runs stand: two lines on ONE head');
  assert1140(t, 'R2');
  storno(t, r2.entryId, 'r2-rev');
  const c = claimOf(t, t.P, M);
  assert.deepEqual([c.claimedMinor, c.openMinor], [8000, 8000]);
  assert.equal(bal(t, '1140'), 8000);
  assert1140(t, "R2'");
});

test('L1c r6 M5: a double storno of N1 reads claimed 80.00 once', () => {
  const t = book();
  const n1 = must(pay(t, M, march(t), 'n1'), 'N1');
  const rev = storno(t, n1.entryId, 'n1-rev');
  assert.equal(claimOf(t, t.P, M).claimedMinor, 0);
  assert1140(t, "N1'");
  storno(t, rev, 'n1-rev-rev');
  const c = claimOf(t, t.P, M);
  assert.deepEqual([c.claimedMinor, c.openMinor, c.lines.length], [8000, 8000, 1], 'revived: claimed once, the same line');
  assert.equal(bal(t, '1140'), 8000);
  assert1140(t, "N1''");
});

test('L1c r7 LOW c: a double storno of a run that offset Q\'s advance revives the offset (open 0.00), April docks nothing, statuses standing, and run_revived names the revived run beside a second standing run', () => {
  const t = book({ advances: true });
  must(payrollAdvancePost(t.ctx, { employeeId: t.Q, amountMinor: 100000, date: '2026-03-05', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'adv-q' }), 'advance Q');
  const n1 = must(pay(t, M, march(t), 'n1'), 'N1 offsets the advance');
  assert.equal(must(listPayrollNetPayRuns(t.ctx, {}), 'list').advances[0].openMinor, 0);
  assert1140(t, 'N1');
  const rev = storno(t, n1.entryId, 'n1-rev');
  assert.equal(must(listPayrollNetPayRuns(t.ctx, {}), 'list').advances[0].openMinor, 100000, 'the offset fell with its run');
  assert1140(t, "N1'");
  // March is free: a second March run N2 pays Q only (it offsets the re-opened advance).
  const n2 = must(pay(t, M, [{ employeeId: t.Q, netMinor: 500000 }], 'n2'), 'N2');
  storno(t, rev, 'n1-rev-rev');
  const listed = must(listPayrollNetPayRuns(t.ctx, {}), 'list');
  assert.deepEqual(listed.runs.filter((r) => r.runMonth === M).map((r) => [r.runId, r.status]).sort(), [[n1.runId, 'standing'], [n2.runId, 'standing']].sort());
  assert.equal(listed.advances[0].status, 'standing');
  const revived = listed.warnings.find((w) => w.code === 'run_revived');
  assert.deepEqual([revived.runMonth, revived.revivedRunIds], [M, [n1.runId]]);
  assert.deepEqual([...revived.runIds].sort(), [n1.runId, n2.runId].sort());
  // The preview of a further March list names it too.
  const pv = must(payrollNetPay(t.ctx, { runMonth: M, bankAccountId: t.bankAccountId, lines: [{ employeeId: t.Q, netMinor: 500000 }], idempotencyKey: 'n3' }), 'preview');
  assert.ok(pv.warnings.some((w) => w.code === 'run_revived' && w.revivedRunIds.includes(n1.runId)));
  // April docks nothing more from Q: the advance was offset (twice now, by N1 revived and N2; never a third time).
  const apr = must(pay(t, A, [{ employeeId: t.Q, netMinor: 500000 }], 'apr'), 'April');
  assert.equal(apr.run.fileTotalMinor, 500000, 'April pays Q in full');
});

test('L1c R-L23: a revived claim-only run K3 beside a second standing March run warns run_revived in the list', () => {
  const t = book({ claimOnly: 'post' });
  const k3 = must(pay(t, M, pOnly(t), 'k3'), 'K3');
  const rev = storno(t, k3.entryId, 'k3-rev');
  const n2 = must(pay(t, M, [{ employeeId: t.Q, netMinor: 500000 }], 'n2'), 'N2');
  storno(t, rev, 'k3-rev-rev');
  const listed = must(listPayrollNetPayRuns(t.ctx, {}), 'list');
  assert.equal(listed.runs.find((r) => r.runId === k3.claimRunId).status, 'standing');
  const w = listed.warnings.find((x) => x.code === 'run_revived');
  assert.deepEqual(w.revivedRunIds, [k3.claimRunId]);
  assert.ok(w.runIds.includes(n2.runId));
  assert.equal(claimOf(t, t.P, M).claimedMinor, 8000);
});

test('L1c r6 M6: an exit date entered after the March run turns the same head into exit_claim and keeps its repayment', () => {
  const t = book();
  must(pay(t, M, march(t), 'n1'), 'N1');
  const before = claimOf(t, t.P, M);
  assert.equal(before.kind, 'carry_forward');
  const e = handRepayment(t, 3000, '2026-04-10', 'e');
  must(settle(t, { claimId: before.claimId, kind: 'paid_in', amountMinor: 3000, entryId: e, payerConfirmed: true, reason: 'Teilzahlung', idempotencyKey: 'p' }), 'paid_in');
  must(upsertEmployee(t.ctx, { employee: { id: t.P, endsOn: '2026-03-31' }, idempotencyKey: 'exit-p' }), 'exit date');
  const after = claimOf(t, t.P, M);
  assert.equal(after.claimId, before.claimId, 'the same head');
  assert.equal(after.kind, 'exit_claim');
  assert.deepEqual([after.moneyMinor, after.openMinor], [3000, 5000], 'its repayment stays on it');
});

// --- Settlements: payer, entry credit, the RF line under summary (recut M2, r5 N3, r5 LOW e) ---------------------------

test('L1c M2 (c): a paid_in naming Q\'s advance repayment without the RF reference is claim_payer_unconfirmed; above the entry\'s left credit is entry_not_claim_credit', () => {
  const t = book({ advances: true });
  must(payrollAdvancePost(t.ctx, { employeeId: t.Q, amountMinor: 100000, date: '2026-02-05', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: 'adv-q' }), 'advance Q');
  const q = inboxRepayment(t, { amountMinor: 5000, date: '2026-03-20', key: 'q-repay', name: 'Quirin Muster', iban: IBAN_B });
  must(pay(t, M, march(t), 'n1'), 'N1');
  const c = claimOf(t, t.P, M);
  const res = settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 5000, entryId: q.entryId, idempotencyKey: 'p' });
  assert.equal(res.error, 'claim_payer_unconfirmed');
  assert.equal(res.rfReference, c.rfReference);
  const above = settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 6000, entryId: q.entryId, payerConfirmed: true, reason: 'x', idempotencyKey: 'p2' });
  assert.equal(above.error, 'entry_not_claim_credit');
  assert.equal(above.leftMinor, 5000);
});

test('L1c r5 LOW e: one entry of 100.00 serves 80.00 for one claim and 20.00 for another; a third paid_in on it is entry_not_claim_credit', () => {
  const t = book();
  must(pay(t, M, march(t), 'n1'), 'March: P -80.00');
  must(pay(t, A, march(t, -2000), 'n2'), 'April: P -20.00');
  must(pay(t, '2026-05', march(t, -500), 'n3'), 'May: P -5.00');
  const e = handRepayment(t, 10000, '2026-05-20', 'e');
  must(settle(t, { claimId: claimOf(t, t.P, M).claimId, kind: 'paid_in', amountMinor: 8000, entryId: e, payerConfirmed: true, reason: 'Rückzahlung', idempotencyKey: 'p1' }), 'March');
  must(settle(t, { claimId: claimOf(t, t.P, A).claimId, kind: 'paid_in', amountMinor: 2000, entryId: e, payerConfirmed: true, reason: 'Rückzahlung', idempotencyKey: 'p2' }), 'April');
  const third = settle(t, { claimId: claimOf(t, t.P, '2026-05').claimId, kind: 'paid_in', amountMinor: 500, entryId: e, payerConfirmed: true, reason: 'Rückzahlung', idempotencyKey: 'p3' });
  assert.equal(third.error, 'entry_not_claim_credit');
  assert.deepEqual([third.creditMinor, third.leftMinor], [10000, 0]);
  assert1140(t, 'three claims, one entry');
});

/** The bank tables' rows of a workspace, as one string, to prove no name or IBAN reached them. */
function bankText(t, workspaceId = t.workspaceId) {
  const all = (table) => t.store.db.prepare(`SELECT * FROM ${table} WHERE workspace_id = ?`).all(workspaceId);
  return JSON.stringify([all('bank_txn'), all('bank_txn_detail'), all('bank_txn_fact')]);
}

test('L1c r5 N3: under summary an RF repayment line reaches bank_txn as «Lohnforderung beglichen 04/2026» with no name or IBAN, posts nothing, dedupes, and paid_in ties by the RF', () => {
  const t = book();
  set(t, 'payroll.gl_detail', 'summary');
  must(pay(t, M, march(t), 'n1'), 'N1');
  const c = claimOf(t, t.P, M);
  const before = claimRows(t);
  const line = { ref: 'R-sum', amountMinor: 8000, date: '2026-04-10', rf: c.rfReference, name: 'Petra Beispiel', iban: IBAN_A, ustrd: 'Rückzahlung Lohn Petra' };
  const { bankTxnId } = importLine(t, line, 'sum');
  const txn = t.store.db.prepare('SELECT * FROM bank_txn WHERE id = ?').get(bankTxnId);
  const detail = t.store.db.prepare('SELECT * FROM bank_txn_detail WHERE workspace_id = ? AND bank_txn_id = ?').get(t.workspaceId, bankTxnId);
  assert.equal(detail.remittance_text, 'Lohnforderung beglichen 04/2026');
  assert.deepEqual([txn.reference_kind, txn.reference_value, txn.payer_name], ['scor', c.rfReference.replace(/\s+/g, ''), null]);
  assert.deepEqual([detail.counterparty_name, detail.counterparty_iban], [null, null]);
  const text = bankText(t);
  for (const secret of ['Petra', 'Beispiel', IBAN_A, 'Rückzahlung Lohn Petra']) assert.equal(text.includes(secret), false, `${secret} never reaches a bank table`);
  const after = claimRows(t);
  assert.deepEqual({ ...after, bankTxns: before.bankTxns }, before, 'claimPayrollBatch posts nothing and records no move');
  assert.equal(after.bankTxns, before.bankTxns + 1);
  // The inbox dedupes it as today: the same statement again writes no line.
  must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml: camtIn({ statementId: 'L1C-sum', entries: [line] }), idempotencyKey: 'imp-sum-again' }), 're-import');
  assert.equal(claimRows(t).bankTxns, after.bankTxns);
  const booked = must(bookBankLine(t.ctx, { bankTxnId, target: { kind: 'accounts', legs: [{ accountId: t.acc('1140'), amountMinor: 8000 }] }, idempotencyKey: 'book-sum' }), 'book');
  const done = must(settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor: 8000, entryId: booked.entryId, idempotencyKey: 'p' }), 'paid_in tied by the RF, no confirmation needed');
  assert.equal((done.warnings ?? []).some((w) => w.code === 'claim_reference_missing'), false);
  assert.equal(claimOf(t, t.P, M).openMinor, 0);
});

test('L1c r7 LOW i: the one-person lookup: a run whose claim lines carry one person and a write-off entry are one person\'s amounts', () => {
  const t = book();
  const n1 = must(pay(t, M, march(t), 'n1'), 'N1');
  assert.equal(claimOnePersonEntry(t.ctx, n1.entryId), true, 'N1 carries P\'s claim line alone');
  const w = must(settle(t, { claimId: claimOf(t, t.P, M).claimId, kind: 'written_off', amountMinor: 8000, reason: 'Austritt', date: '2026-07-15', idempotencyKey: 'w' }), 'W');
  assert.equal(claimOnePersonEntry(t.ctx, w.entryId), true);
  // A run carrying two people's claims is no one person's amount.
  set(t, 'payroll.claim_only_list', 'post');
  const two = must(pay(t, A, [{ employeeId: t.Q, netMinor: -1000 }, { employeeId: t.P, netMinor: -2000 }], 'k-two'), 'claim-only run of two people');
  assert.equal(claimOnePersonEntry(t.ctx, two.entryId), false);
  assert.equal(claimOnePersonEntry(t.ctx, 'entry_unknown'), false);
});

test('L1c r6 LOW j: a month whose wage journal debits 1140 warns provider_booked_claim in the net-pay preview', () => {
  const t = book();
  const wj = must(wageJournalPost(t.ctx, {
    lines: [
      { accountNumber: '5000', debitMinor: 100000, description: 'Bruttolohn' },
      { accountNumber: '1140', debitMinor: 8000, description: 'Negativer Nettolohn' },
      { accountNumber: '2260', creditMinor: 108000, description: 'Nettolohn' },
    ],
    entryDate: '2026-03-31',
    confirm: true,
    idempotencyKey: 'wj-1140',
  }), 'journal debiting 1140');
  const pv = must(payrollNetPay(t.ctx, { runMonth: M, bankAccountId: t.bankAccountId, lines: march(t), idempotencyKey: 'pv' }), 'preview');
  const w = pv.warnings.find((x) => x.code === 'provider_booked_claim');
  assert.deepEqual(w.wageJournalPostIds, [wj.wageJournalPostId]);
  // A month whose journal leaves 1140 alone is not warned.
  const pvApr = must(payrollNetPay(t.ctx, { runMonth: A, bankAccountId: t.bankAccountId, lines: march(t), idempotencyKey: 'pv-apr' }), 'preview April');
  assert.equal((pvApr.warnings ?? []).some((x) => x.code === 'provider_booked_claim'), false);
});

test('L1c r6 LOW o: a claim\'s RF never equals an issued invoice reference (a clash is re-minted)', () => {
  // The id generator is deterministic: a twin book shows which claim id the run will mint.
  const twin = book();
  must(pay(twin, M, march(twin), 'n1'), 'twin N1');
  const twinClaim = claimOf(twin, twin.P, M);
  assert.equal(twinClaim.rfReference.replace(/\s+/g, ''), claimReference(twinClaim.claimId).replace(/\s+/g, ''), 'without a clash the first mint stands');
  const t = book();
  const taken = claimReference(twinClaim.claimId);
  t.store.db.pragma('foreign_keys = OFF');
  t.store.db
    .prepare("INSERT INTO document_snapshot (id, workspace_id, document_id, snapshot_version, payload_json, scor_reference, created_at) VALUES ('dsn_clash', ?, 'doc_invented', 1, '{}', ?, '2026-03-01T00:00:00Z')")
    .run(t.workspaceId, taken);
  t.store.db.pragma('foreign_keys = ON');
  must(pay(t, M, march(t), 'n1'), 'N1');
  const c = claimOf(t, t.P, M);
  assert.equal(c.claimId, twinClaim.claimId, 'the same claim id');
  assert.notEqual(c.rfReference, taken, 're-minted: never the invoice\'s reference');
  assert.match(c.rfReference.replace(/\s+/g, ''), /^RF\d{2}[0-9A-Z]+$/);
});

// --- Money-path invariants (CLAUDE.md: append-only, idempotent on ROWS, §H-TENANT). For a non-author to confirm. --------

const CLAIM_TABLES = ['payroll_net_claims', 'payroll_net_claim_runs', 'payroll_net_claim_lines', 'payroll_net_claim_moves'];

/** A book with a row in each of the four claim tables. */
function fullBook() {
  const t = book({ claimOnly: 'post' });
  must(pay(t, M, march(t), 'n1'), 'N1 (a head and a line)');
  must(pay(t, A, pOnly(t), 'k4'), 'K4 (a claim-only run)');
  must(settle(t, { claimId: claimOf(t, t.P, M).claimId, kind: 'written_off', amountMinor: 8000, reason: 'Austritt', date: '2026-07-15', idempotencyKey: 'w' }), 'W (a move)');
  for (const table of CLAIM_TABLES) assert.ok(claimRows(t)[{ payroll_net_claims: 'heads', payroll_net_claim_runs: 'claimRuns', payroll_net_claim_lines: 'lines', payroll_net_claim_moves: 'moves' }[table]] > 0, table);
  return t;
}

test('L1c invariant APPEND-ONLY: UPDATE and DELETE on each of the four claim tables are refused by trigger', () => {
  // Mutant killed: the `appendOnly(...)` trigger of any claim table removed from payoutSchema.ts (or a table added
  // without one). The rows below would then change and this test turns red; the second half proves it bites.
  const t = fullBook();
  for (const table of CLAIM_TABLES) {
    const id = t.store.db.prepare(`SELECT id FROM ${table} WHERE workspace_id = ? LIMIT 1`).get(t.workspaceId).id;
    assert.throws(() => t.store.db.prepare(`UPDATE ${table} SET created_at = created_at WHERE id = ?`).run(id), /append-only|append only|immutable|not allowed|ABORT|refus/i, `${table} UPDATE`);
    assert.throws(() => t.store.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id), /append-only|append only|immutable|not allowed|ABORT|refus/i, `${table} DELETE`);
    assert.ok(t.store.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id), `${table} row still there`);
  }
  // The assertion bites: with the triggers dropped (the mutant), the same DELETE goes through.
  const m = fullBook();
  for (const table of CLAIM_TABLES) {
    m.store.db.exec(`DROP TRIGGER ${table}_no_update; DROP TRIGGER ${table}_no_delete;`);
    const id = m.store.db.prepare(`SELECT id FROM ${table} WHERE workspace_id = ? LIMIT 1`).get(m.workspaceId).id;
    m.store.db.pragma('foreign_keys = OFF');
    assert.doesNotThrow(() => m.store.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id), `${table}: without the trigger the delete passes`);
    m.store.db.pragma('foreign_keys = ON');
  }
});

test('L1c invariant IDEMPOTENT ON ROWS: a replayed net-pay run with claims, claim-only run and settlement write no row', () => {
  // Mutant killed: a writer that inserts its head, line, run or move BEFORE consulting its idempotency key (or keys
  // it by something other than the caller's key) writes a second row on replay; the row counts below turn red.
  const t = book({ claimOnly: 'post' });
  const n1 = must(pay(t, M, march(t), 'n1'), 'N1');
  let rows = claimRows(t);
  assert.deepEqual(must(pay(t, M, march(t), 'n1'), 'N1 replay'), n1);
  assert.deepEqual(claimRows(t), rows, 'net-pay replay: no row');
  const k = must(pay(t, A, pOnly(t), 'k'), 'K');
  rows = claimRows(t);
  assert.deepEqual(must(pay(t, A, pOnly(t), 'k'), 'K replay'), k);
  assert.deepEqual(claimRows(t), rows, 'claim-only replay: no row');
  const e = handRepayment(t, 8000, '2026-04-20', 'e');
  const input = { claimId: claimOf(t, t.P, M).claimId, kind: 'paid_in', amountMinor: 8000, entryId: e, payerConfirmed: true, reason: 'Rückzahlung', idempotencyKey: 's' };
  const s1 = must(settle(t, input), 'settle');
  rows = claimRows(t);
  assert.deepEqual(must(settle(t, input), 'settle replay'), s1);
  assert.deepEqual(claimRows(t), rows, 'settle replay: no row');
  const w = { claimId: claimOf(t, t.P, A).claimId, kind: 'written_off', amountMinor: 8000, reason: 'Austritt', date: '2026-07-15', idempotencyKey: 'w' };
  const w1 = must(settle(t, w), 'write-off');
  rows = claimRows(t);
  assert.deepEqual(must(settle(t, w), 'write-off replay'), w1);
  assert.deepEqual(claimRows(t), rows, 'write-off replay: no row and no second entry');
  // A preview never writes.
  payrollClaimSettle(t.ctx, { ...w, idempotencyKey: 'w-preview' });
  payrollNetPay(t.ctx, { runMonth: '2026-05', bankAccountId: t.bankAccountId, lines: march(t), idempotencyKey: 'pv' });
  assert.deepEqual(claimRows(t), rows, 'previews: no row');
});

test('L1c invariant §H-TENANT: a second workspace sees no claim, settles none, and its import never claims the first book\'s RF', () => {
  // Mutant killed: a claim query (list, settle lookup, claimPayrollBatch's RF map, the claim-only run list) missing
  // its `workspace_id = ?`. The second book would then list, settle or collapse the first book's claim.
  const t = book();
  set(t, 'payroll.gl_detail', 'summary');
  must(pay(t, M, march(t), 'n1'), 'N1');
  set(t, 'payroll.claim_only_list', 'post');
  must(pay(t, A, pOnly(t), 'k'), 'K');
  const c = claimOf(t, t.P, M);
  const first = claimRows(t);
  const other = secondWorkspace(t);
  const o = { ...other, store: t.store };
  assert.deepEqual(must(listPayrollNetClaims(other.ctx, {}), 'other list').claims, []);
  const otherRuns = must(listPayrollNetPayRuns(other.ctx, {}), 'other runs');
  assert.deepEqual(otherRuns.runs, [], 'neither the net-pay run nor the claim-only run is listed');
  assert.equal(payrollClaimSettle(other.ctx, { claimId: c.claimId, kind: 'written_off', amountMinor: 100, reason: 'x', date: '2026-07-15', confirm: true, idempotencyKey: 'x' }).error, 'claim_unknown');
  // Its own import of a line carrying the first book's RF stays an ordinary incoming payment.
  setSetting(other.ctx, 'payroll.gl_detail', 'summary');
  const bank2 = must(createBankAccount(other.ctx, { name: 'Konto 2', iban: makeIban('00762', '000000777777'), ledgerAccountId: other.acc('1020'), idempotencyKey: 'bank-2' }), 'bank 2');
  const line = { ref: 'R-ten', amountMinor: 8000, date: '2026-04-10', rf: c.rfReference, name: 'Petra Beispiel', iban: IBAN_A, ustrd: 'Rückzahlung' };
  const imp = must(importCamt(other.ctx, { bankAccountId: bank2.bankAccountId, xml: camtIn({ statementId: 'L1C-ten', entries: [line], iban: makeIban('00762', '000000777777') }), idempotencyKey: 'imp-ten' }), 'import 2');
  const txn = t.store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ? AND statement_id = ?').get(other.workspaceId, imp.statementId);
  const detail = t.store.db.prepare('SELECT remittance_text FROM bank_txn_detail WHERE workspace_id = ? AND bank_txn_id = ?').get(other.workspaceId, txn.id);
  assert.notEqual(detail.remittance_text, 'Lohnforderung beglichen 04/2026', 'the other book never collapses it as a claim');
  assert.deepEqual(claimRows(t), first, 'the first book is untouched');
  assert.equal(claimOf(t, t.P, M).openMinor, 8000);
  assert.deepEqual(claimRows(o, other.workspaceId).heads + claimRows(o, other.workspaceId).moves, 0);
});

// --- The critic's surviving mutants (lohn-l1c-code-critic.md MEDIUM-1, LOW-1, LOW-2), adopted as plain tests -----

test('L1c critic M8: a claim-only list in a month a net-pay run already paid is refused month_already_paid by the claim-only path itself', () => {
  // Mutant killed: claimOnlyRun's own guard `standing.length > 0 && !a.supplementary && !oncePerRun` removed. The
  // K3 test above sends its second list WITH a transfer, so only netPayRun's guard is exercised there.
  const t = book({ claimOnly: 'post' });
  const n1 = must(pay(t, M, [{ employeeId: t.Q, netMinor: 412350 }], 'n1'), 'N1 pays Q only');
  const rows = claimRows(t);
  const before = b1140and2260(t);
  const k = pay(t, M, [{ employeeId: t.P, netMinor: -6215 }], 'k-after-n1');
  assert.equal(k.error, 'month_already_paid');
  assert.deepEqual(k.runIds, [n1.runId]);
  assert.deepEqual(claimRows(t), rows, 'nothing written');
  assert.deepEqual(b1140and2260(t), before);
});

test('L1c critic M8 mirror: with claim-only run K3 standing, a second claim-only list for March is refused month_already_paid naming K3', () => {
  const t = book({ claimOnly: 'post' });
  const k3 = must(pay(t, M, pOnly(t), 'k3'), 'K3 carries P');
  const rows = claimRows(t);
  const before = b1140and2260(t);
  const k = pay(t, M, [{ employeeId: t.Q, netMinor: -3000 }], 'k-q');
  assert.equal(k.error, 'month_already_paid');
  assert.deepEqual(k.runIds, [k3.claimRunId]);
  assert.deepEqual(claimRows(t), rows, 'nothing written');
  assert.deepEqual(b1140and2260(t), before);
});

test('L1c critic M12: a write-off entry of one claim is never a repayment of another (payroll writer entry)', () => {
  // Mutant killed: payrollWriterEntry answering false. A write-off W credits 1140; naming it as paid_in of a second
  // claim would count the business's loss as the person's money.
  const t = book({ claimOnly: 'post' });
  must(pay(t, M, [{ employeeId: t.P, netMinor: -8000 }, { employeeId: t.Q, netMinor: -3000 }], 'k'), 'K carries P and Q');
  const w = must(settle(t, { claimId: claimOf(t, t.P, M).claimId, kind: 'written_off', amountMinor: 8000, reason: 'Austritt', date: '2026-04-30', idempotencyKey: 'w' }), 'W');
  const rows = claimRows(t);
  const r = settle(t, { claimId: claimOf(t, t.Q, M).claimId, kind: 'paid_in', amountMinor: 3000, entryId: w.entryId, payerConfirmed: true, reason: 'falsch', idempotencyKey: 'p' });
  assert.equal(r.error, 'entry_not_claim_credit');
  assert.equal(claimOf(t, t.Q, M).openMinor, 3000);
  assert.deepEqual(claimRows(t), rows, 'nothing written');
});

test('L1c critic M14: one refund entry serves refunds only up to its 1140 debit, across claims', () => {
  // Mutant killed: refundedUsed ignored (`left = debit`). Two claims owed 80.00 and 30.00; one payment of 80.00 to
  // the people cannot be recorded as 80.00 + 30.00 of refunds.
  const t = book({ claimOnly: 'post' });
  const k = must(pay(t, M, [{ employeeId: t.P, netMinor: -8000 }, { employeeId: t.Q, netMinor: -3000 }], 'k'), 'K');
  must(settle(t, { claimId: claimOf(t, t.P, M).claimId, kind: 'paid_in', amountMinor: 8000, entryId: handRepayment(t, 8000, '2026-04-10', 'rp'), payerConfirmed: true, reason: 'bar', idempotencyKey: 'pp' }), 'P paid');
  must(settle(t, { claimId: claimOf(t, t.Q, M).claimId, kind: 'paid_in', amountMinor: 3000, entryId: handRepayment(t, 3000, '2026-04-10', 'rq'), payerConfirmed: true, reason: 'bar', idempotencyKey: 'pq' }), 'Q paid');
  storno(t, k.entryId, 'k-rev');
  assert.deepEqual([claimOf(t, t.P, M).owedMinor, claimOf(t, t.Q, M).owedMinor], [8000, 3000]);
  const refund = handRefund(t, 8000, '2026-05-04', 'rf');
  must(settle(t, { claimId: claimOf(t, t.P, M).claimId, kind: 'refunded', amountMinor: 8000, entryId: refund, payerConfirmed: true, reason: 'zurück', idempotencyKey: 'fp' }), 'P refunded');
  const rows = claimRows(t);
  const q = settle(t, { claimId: claimOf(t, t.Q, M).claimId, kind: 'refunded', amountMinor: 3000, entryId: refund, payerConfirmed: true, reason: 'zurück', idempotencyKey: 'fq' });
  assert.equal(q.error, 'entry_not_claim_credit');
  assert.equal(claimOf(t, t.Q, M).owedMinor, 3000);
  assert.deepEqual(claimRows(t), rows, 'nothing written');
});

test('L1c critic LOW-3: a release reusing an earlier claim-only run\'s key answers idempotency_key_conflict naming that run, nothing written; a fresh key releases', () => {
  // The row stores the bare key while the release remembers a scoped one: without the check the INSERT threw
  // UNIQUE constraint failed instead of answering a refusal.
  const t = book({ claimOnly: 'post' });
  const feb = must(pay(t, '2026-02', pOnly(t, -2575), 'kf'), 'February claim-only run');
  set(t, 'payroll.run_release_by_other', 'on');
  const anna = capCtx(t, 'anna', PAY);
  const beat = capCtx(t, 'beat', PAY);
  const q1 = must(payrollNetPay(anna, { runMonth: M, bankAccountId: t.bankAccountId, lines: pOnly(t), confirm: true, idempotencyKey: 'q1' }), 'prepare March');
  const rows = claimRows(t);
  const before = b1140and2260(t);
  const release = { runMonth: M, bankAccountId: t.bankAccountId, releaseRequestId: q1.releaseRequestId, confirm: true };
  const reused = payrollNetPay(beat, { ...release, idempotencyKey: 'kf' });
  assert.equal(reused.ok, false);
  assert.equal(reused.error, 'idempotency_key_conflict');
  assert.equal(reused.claimRunId, feb.claimRunId);
  assert.deepEqual(claimRows(t), rows, 'nothing written');
  assert.deepEqual(b1140and2260(t), before);
  const k3 = must(payrollNetPay(beat, { ...release, idempotencyKey: 'r1' }), 'a fresh key releases');
  assert.equal(claimRunRow(t, k3.claimRunId).request_id, q1.releaseRequestId);
  // The other direction: a direct claim-only run reusing the released run's key.
  set(t, 'payroll.run_release_by_other', 'off');
  const direct = pay(t, A, pOnly(t, -1000), 'r1');
  assert.equal(direct.error, 'idempotency_key_conflict');
  assert.equal(direct.claimRunId, k3.claimRunId);
});

// --- Critic r2 LOW-A (lohn-l1c-code-critic-r2.md), adopted as a plain test ----------------------------------------

test('L1c critic r2 §H-TENANT: another workspace\'s claim-only run under the same key never refuses this book\'s run', () => {
  // Mutant killed: the reused-key lookup in claimOnlyRun without `workspace_id = ?`. The second book's row is a copy
  // of the first book's own February run under the other workspace id and a new key (synthetic, written directly).
  const t = book({ claimOnly: 'post' });
  const feb = must(pay(t, '2026-02', pOnly(t, -2575), 'k0'), 'February claim-only run');
  const other = secondWorkspace(t);
  const cols = t.store.db.prepare('PRAGMA table_info(payroll_net_claim_runs)').all().map((c) => c.name);
  const pick = cols.map((c) => (c === 'id' ? "'pcr_other'" : c === 'workspace_id' ? '?' : c === 'idempotency_key' ? "'kx'" : c)).join(', ');
  t.store.db.prepare(`INSERT INTO payroll_net_claim_runs (${cols.join(', ')}) SELECT ${pick} FROM payroll_net_claim_runs WHERE id = ?`).run(other.workspaceId, feb.claimRunId);
  const apr = pay(t, A, pOnly(t, -1000), 'kx');
  assert.equal(apr.ok, true, `this book's run posts: ${apr.error ?? ''}`);
  assert.notEqual(apr.claimRunId, 'pcr_other');
});

// --- Critic r2 of the wage page (payroll-claims-critic-r2.md): F3, F5, F6 ------------------------------------------

const writeOff = (t, claimId, amountMinor, idempotencyKey, extra = {}) =>
  ({ claimId, kind: 'written_off', amountMinor, reason: 'Kulanz', date: '2026-04-15', idempotencyKey, ...extra });

test('L1c F3: expectOpenMinor refuses claim_open_changed with the open amount of now when somebody settled meanwhile; without it nothing changes', () => {
  const t = book();
  must(pay(t, M, march(t, -10000), 'n1'), 'N1');
  const { claimId } = claimOf(t, t.P, M);
  // Two previews of the same open amount; only the first may be confirmed on it.
  for (const key of ['a', 'b']) assert.equal(must(payrollClaimSettle(t.ctx, writeOff(t, claimId, 3000, key)), key).preview.openMinor, 10000);
  must(settle(t, writeOff(t, claimId, 3000, 'a', { expectOpenMinor: 10000 })), 'the first');
  const rows = claimRows(t);
  const loss = bal(t, '5800');
  const second = settle(t, writeOff(t, claimId, 3000, 'b', { expectOpenMinor: 10000 }));
  assert.deepEqual([second.ok, second.error, second.openMinor, second.expectOpenMinor], [false, 'claim_open_changed', 7000, 10000]);
  // The preview refuses what the confirm refuses.
  assert.equal(payrollClaimSettle(t.ctx, writeOff(t, claimId, 3000, 'b', { expectOpenMinor: 10000 })).error, 'claim_open_changed');
  assert.deepEqual([claimRows(t), bal(t, '5800')], [rows, loss], 'nothing recorded and nothing booked');
  // A replay of the first answers its result: its own act moved the amount.
  assert.equal(must(settle(t, writeOff(t, claimId, 3000, 'a', { expectOpenMinor: 10000 })), 'replay').openAfterMinor, 7000);
  assert.deepEqual(claimRows(t), rows);
  // The refusal spent no key; on the fresh figure the same act is recorded, and without the field as before.
  must(settle(t, writeOff(t, claimId, 3000, 'b', { expectOpenMinor: 7000 })), 'on the fresh figure');
  assert.equal(must(settle(t, writeOff(t, claimId, 1000, 'c')), 'without the field').openAfterMinor, 3000);
  // The older refusals keep their words.
  assert.equal(settle(t, writeOff(t, claimId, 9000, 'd', { expectOpenMinor: 10000 })).error, 'settle_exceeds_open');
  must(settle(t, writeOff(t, claimId, 3000, 'e')), 'the rest');
  assert.equal(settle(t, writeOff(t, claimId, 3000, 'f', { expectOpenMinor: 3000 })).error, 'claim_settled');
  assert1140(t, 'after the write-offs');
  for (const bad of [-1, 1.5, '7000', null]) {
    const res = settle(t, writeOff(t, claimId, 1, `bad-${bad}`, { expectOpenMinor: bad }));
    assert.deepEqual([res.error, res.field], ['invalid_input', 'expectOpenMinor'], String(bad));
  }
});

test('L1c F3: expectOpenMinor is judged inside the booking transaction, not only before it', () => {
  // Mutant killed: the comparison made only on the figures read before the transaction opened.
  const t = book();
  must(pay(t, M, march(t, -10000), 'n1'), 'N1');
  const { claimId } = claimOf(t, t.P, M);
  const remember = t.store.rememberIdempotent;
  t.store.rememberIdempotent = function other(...args) {
    t.store.rememberIdempotent = remember;
    must(settle(t, writeOff(t, claimId, 2500, 'other')), 'somebody else, just before');
    return remember.apply(this, args);
  };
  const res = settle(t, writeOff(t, claimId, 3000, 'mine', { expectOpenMinor: 10000 }));
  assert.deepEqual([res.error, res.openMinor], ['claim_open_changed', 7500]);
  assert.equal(claimRows(t).moves, 1);
  assert.equal(bal(t, '5800'), 2500);
});

test('L1c F3: expectOpenMinor is an input of the MCP verb and of its REST twin', () => {
  const t = book();
  must(pay(t, M, march(t, -10000), 'n1'), 'N1');
  const { claimId } = claimOf(t, t.P, M);
  const deps = { store: t.store, clock: t.ctx.clock, ids: t.ctx.ids, actor: 'studio' };
  const input = (key, expectOpenMinor) => ({ workspaceId: t.workspaceId, ...writeOff(t, claimId, 3000, key), expectOpenMinor, confirm: true });
  const rest = (i) => handleRest('payroll_claim_settle', i, deps).body;
  const mcp = (i) => JSON.parse(callTool(deps, 'payroll_claim_settle', i).content[0].text);
  for (const [face, call] of [['REST', rest], ['MCP', mcp]]) {
    const refused = call(input(`${face}-old`, 12345));
    assert.deepEqual([refused.error, refused.expectOpenMinor], ['claim_open_changed', 12345], `${face}: ${JSON.stringify(refused)}`);
    must(call(input(`${face}-new`, refused.openMinor)), face);
  }
  assert.equal(claimOf(t, t.P, M).openMinor, 4000);
});

test('L1c F5: the question for the payer says what the entry still has once a part of it is used', () => {
  const t = book();
  must(pay(t, M, march(t), 'n1'), 'N1');
  const { claimId } = claimOf(t, t.P, M);
  const e = handRepayment(t, 8000, '2026-04-12', 'e');
  must(settle(t, { claimId, kind: 'paid_in', amountMinor: 3000, entryId: e, payerConfirmed: true, reason: 'Bar', idempotencyKey: 'p1' }), 'a part');
  const asked = payrollClaimSettle(t.ctx, { claimId, kind: 'paid_in', amountMinor: 1000, entryId: e, idempotencyKey: 'p2' });
  assert.deepEqual([asked.error, asked.entryCreditMinor, asked.entryLeftMinor], ['claim_payer_unconfirmed', 8000, 5000]);
});

test('L1c F6: a write-off on a day that does not exist is refused by the preview as by the confirm', () => {
  const t = book();
  must(pay(t, M, march(t), 'n1'), 'N1');
  const { claimId } = claimOf(t, t.P, M);
  for (const date of ['2026-02-30', '2026-13-01', '2026-00-10']) {
    for (const confirm of [false, true]) {
      const res = payrollClaimSettle(t.ctx, writeOff(t, claimId, 1000, `d-${date}-${confirm}`, { date, confirm }));
      assert.deepEqual([res.error, res.field], ['invalid_input', 'date'], `${date} confirm:${confirm}`);
    }
  }
  assert.equal(claimRows(t).moves, 0);
  assert.equal(must(payrollClaimSettle(t.ctx, writeOff(t, claimId, 1000, 'leap', { date: '2028-02-29' })), 'a leap day').preview.entryDate, '2028-02-29');
});
