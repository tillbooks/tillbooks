// @ts-nocheck
// Lohn L4, R-L94: a list whose every wage is kept for an advance or a claim wires nothing. It is a run like any other
// (entry, offsets, month, release, reversal), without a payment file. SYNTHETIC BY CONSTRUCTION.

import test from 'node:test';
import assert from 'node:assert/strict';

import { listJournal, lockPeriod } from '../../dist/core/ledger/index.js';
import { listPayrollNetPayRuns, payrollNetPay } from '../../dist/core/payroll/payout.js';
import { listPayrollNetClaims } from '../../dist/core/payroll/netClaims.js';
import { claimPayrollBatch, payrollOwners } from '../../dist/core/payroll/bankBatch.js';
import { advance, bal, book27, carry, claimRows, figures, must, pay, set, stornoOn } from './lohn-l4-support.mjs';

const ALONE = (t, netMinor) => [{ employeeId: t.P, netMinor }];
const linesOf = (t, entryId) =>
  t.store.db.prepare('SELECT a.number, l.debit_minor - l.credit_minor AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number, n').all(entryId).map((r) => [r.number, r.n]);
const count = (t, table) => t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const row = (t, runId) => must(listPayrollNetPayRuns(t.ctx, {})).runs.find((r) => r.runId === runId);

/** P's only wage of February goes to a claim of 80.00 (January) or to an advance of 80.00. */
const WAYS = {
  claim: () => {
    const t = book27();
    set(t, 'payroll.claim_offset', 'by_run');
    const { claim } = carry(t, '2027-01', -8000, 'jan');
    return { t, open: () => figures(t, claim.claimId)[1] };
  },
  advance: () => {
    const t = book27({ advances: true });
    must(advance(t, 8000, '2027-01-05', 'a1'));
    return { t, open: () => must(listPayrollNetPayRuns(t.ctx, {})).advances[0].openMinor };
  },
};

for (const [way, make] of Object.entries(WAYS)) {
  test(`one person, the whole wage kept (${way}): recorded without a file, once, and taken back like any run`, () => {
    const { t, open } = make();
    const files = count(t, 'stored_file');
    const before = bal(t, '2260');
    const look = must(pay(t, '2027-02', ALONE(t, 5000), 'feb', { confirm: false }));
    assert.deepEqual([look.preview.nbOfTxs, look.preview.fileTotalMinor, look.preview.transfers], [0, 0, []]);
    assert.deepEqual(look.preview.posting, [{ accountNumber: '2260', debitMinor: 5000 }, { accountNumber: '1140', creditMinor: 5000 }]);
    const run = must(pay(t, '2027-02', ALONE(t, 5000), 'feb'));
    assert.deepEqual([run.painFileId, run.xmlBase64, run.filename, run.transmitted], [null, undefined, undefined, false]);
    assert.deepEqual(linesOf(t, run.entryId), [['1140', -5000], ['2260', 5000]]);
    assert.deepEqual([open(), bal(t, '2260') - before, count(t, 'stored_file')], [3000, 5000, files]);
    const listed = row(t, run.runId);
    assert.deepEqual([listed.msgId, listed.painFileId, listed.nbOfTxs, listed.fileTotalMinor, listed.transfers, listed.keptEntirely.map((k) => k.netMinor)], [null, null, 0, 0, [], [5000]]);

    const entries = count(t, 'journal_entry');
    assert.equal(must(pay(t, '2027-02', ALONE(t, 5000), 'feb')).entryId, run.entryId, 'the same call again');
    assert.equal(pay(t, '2027-02', ALONE(t, 5000), 'feb-2').error, 'month_already_paid');
    assert.equal(pay(t, '2027-02', ALONE(t, 5000), 'feb-3', { supplementary: true, overrideReason: 'x' }).error, 'employee_already_paid');
    assert.deepEqual([count(t, 'journal_entry'), open()], [entries, 3000]);

    stornoOn(t, run.entryId, '2027-03-01', 'feb-rev');
    assert.deepEqual([open(), bal(t, '2260') - before, row(t, run.runId).status], [8000, 0, 'reversed']);
    must(pay(t, '2027-02', ALONE(t, 5000), 'feb-again'));
    assert.equal(open(), 3000);
  });
}

test('a negative net beside a wage kept in full is carried by the same run, whatever payroll.claim_only_list says', () => {
  const { t, open } = WAYS.claim();
  const run = must(pay(t, '2027-02', [{ employeeId: t.P, netMinor: 5000 }, { employeeId: t.Q, netMinor: -2000 }], 'feb'));
  assert.deepEqual(linesOf(t, run.entryId), [['1140', -5000], ['1140', 2000], ['2260', -2000], ['2260', 5000]]);
  assert.equal(open(), 3000);
  assert.deepEqual(must(listPayrollNetClaims(t.ctx, { employeeId: t.Q })).claims.map((c) => c.openMinor), [2000]);
});

test('a list that settles nobody\'s wage stays refused and writes nothing', () => {
  for (const { t } of [WAYS.claim(), WAYS.advance()]) {
    const before = claimRows(t);
    assert.equal(pay(t, '2027-02', ALONE(t, 0), 'zero').error, 'nothing_to_pay');
    assert.equal(pay(t, '2027-02', ALONE(t, -500), 'below').error, 'nothing_to_pay');
    assert.equal(pay(t, '2027-02', [], 'none').ok, false);
    assert.deepEqual(claimRows(t), before);
  }
});

test('prepared by one person and released by another, and never into a closed month', () => {
  const { t, open } = WAYS.claim();
  set(t, 'payroll.run_release_by_other', 'on');
  const prepared = must(pay(t, '2027-02', ALONE(t, 5000), 'feb'));
  assert.deepEqual([prepared.awaitingRelease, open()], [true, 8000]);
  const other = { ...t.ctx, actor: 'user_2' };
  const release = { runMonth: '2027-02', bankAccountId: t.bankAccountId, releaseRequestId: prepared.releaseRequestId, confirm: true, idempotencyKey: 'rel' };
  assert.equal(payrollNetPay(t.ctx, { ...release, idempotencyKey: 'self' }).ok, false);
  const done = must(payrollNetPay(other, release));
  assert.deepEqual([done.painFileId, open(), done.preparedBy], [null, 3000, t.ctx.actor]);
  set(t, 'payroll.run_release_by_other', 'off');
  must(lockPeriod(t.ctx, { period: '2027-03', kind: 'hard', idempotencyKey: 'lk' }));
  assert.equal(pay(t, '2027-03', ALONE(t, 1000), 'mar').error, 'period_locked');
  assert.equal(open(), 3000);
});

test('the table holds a run without a file only as one that wired nothing, and the other way round', () => {
  const { t } = WAYS.claim();
  const { runId } = must(pay(t, '2027-02', ALONE(t, 5000), 'feb'));
  const wired = must(pay(t, '2027-03', ALONE(t, 9000), 'mar')).runId;
  const cols = t.store.db.pragma('table_info(payroll_net_pay_runs)').map((c) => c.name);
  const copy = (from, change) => {
    const given = { id: "'x'", idempotency_key: "'x'", ...change };
    return () => t.store.db.prepare(`INSERT INTO payroll_net_pay_runs (${cols.join(', ')}) SELECT ${cols.map((c) => given[c] ?? c).join(', ')} FROM payroll_net_pay_runs WHERE id = ?`).run(from);
  };
  assert.throws(copy(runId, { nb_of_txs: '1' }), /CHECK/);
  assert.throws(copy(runId, { msg_id: "'M1'" }), /CHECK/);
  assert.throws(copy(wired, { pain_file_id: 'NULL' }), /CHECK/);
  assert.throws(copy(wired, { msg_id: 'NULL' }), /CHECK/);
});

test('payroll.gl_detail = summary: a run without a file owns no reference, and a bank line without one is never payroll\'s', () => {
  const { t } = WAYS.claim();
  must(pay(t, '2027-02', ALONE(t, 5000), 'feb'));
  const wired = must(pay(t, '2027-03', ALONE(t, 9000), 'mar'));
  set(t, 'payroll.gl_detail', 'summary');
  const sent = t.store.db.prepare('SELECT pmt_inf_id FROM payroll_net_pay_runs WHERE id = ?').get(wired.runId).pmt_inf_id;
  // January's run (Q was paid) and March's; February's has none.
  const owners = [...payrollOwners(t.ctx).byPmtInf.entries()].map(([ref, o]) => [typeof ref, o.marker]);
  assert.deepEqual(owners, [['string', 'Nettolöhne 01/2027'], ['string', 'Nettolöhne 03/2027']]);
  const line = (txPmtInfId) => ({ entryKey: 'k', entryRef: null, creditDebit: 'DBIT', reversalInd: false, bookingDate: '2027-02-25', valueDate: '2027-02-25', batchPmtInfId: null, txPmtInfId, endToEndId: null, referenceKind: null, referenceValue: null, remittanceText: 'Miete', amountMinor: 5000 });
  assert.equal(claimPayrollBatch(t.ctx, [line(null)]), null);
  const both = claimPayrollBatch(t.ctx, [line(null), line(sent)]);
  assert.deepEqual(both.entries.map((e) => e.remittanceText), ['Miete', 'Nettolöhne 03/2027']);
});

test('the journal names a claim-only run and a run without a file as wages, and links each to its record', () => {
  const t = book27();
  set(t, 'payroll.claim_offset', 'by_run');
  set(t, 'payroll.claim_only_list', 'post');
  const claimOnly = must(pay(t, '2027-01', ALONE(t, -8000), 'jan'));
  const noFile = must(pay(t, '2027-02', ALONE(t, 5000), 'feb'));
  const rows = must(listJournal(t.ctx, { facts: true })).entries;
  for (const [entryId, id] of [[claimOnly.entryId, claimOnly.claimRunId], [noFile.entryId, noFile.runId]]) {
    const { kind, sourceLink } = rows.find((r) => r.id === entryId);
    assert.deepEqual([kind, sourceLink.kind, sourceLink.id], ['wage', 'payroll', id]);
  }
});
