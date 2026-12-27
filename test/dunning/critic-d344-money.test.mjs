/**
 * Independent critic of D344 part 2 (reminders): the money of one edited reminder.
 *
 * Letter = QR amount = journal entry = open item, after an edit, after the run is proposed twice, after an invoice went
 * out and came back, in a foreign currency, with a period lock and its recovery, and on the letter that follows.
 * SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { book, letterText, must, FEE } from '../debtors/case-support.mjs';

const GROSS = 108100;
const LEVELS = [
  { daysOverdue: 5, feeMinor: FEE },
  { daysOverdue: 15, feeMinor: 3000, minIntervalDays: 10, showInterest: true },
  { daysOverdue: 30, feeMinor: 5000, minIntervalDays: 10, showInterest: true },
];
const itemOf = (run, documentId) => run.items.find((i) => i.documentId === documentId);
const issue = (w, runId, key) => w.act('issue_dunning_run', { runId, confirmed: true, ...(key === undefined ? {} : { idempotencyKey: key }) });
const debit1100 = (w, entryId) =>
  w.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id
         JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.id = ? AND a.number = '1100'`,
    )
    .get(w.workspaceId, entryId).n;

test('fee edited, proposed twice, out and back in, issued twice: one entry, and four figures that agree', () => {
  const w = book();
  const c = w.customer('Nord');
  const a = w.invoice(c);
  const b = w.invoice(c, { netMinor: 50000 });
  w.policy(LEVELS);
  const { runId } = must(w.act('propose_dunning_run'));
  must(w.act('dunning_run_edit', { runId, documentId: a, feeMinor: 777 }));
  assert.equal(itemOf(must(w.act('propose_dunning_run')), a).feeMinor, 777);
  must(w.act('dunning_run_exclude', { runId, documentId: a }));
  must(w.act('dunning_run_exclude', { runId, documentId: a, putBack: true }));
  must(w.act('dunning_run_exclude', { runId, documentId: a }));
  must(w.act('dunning_run_exclude', { runId, documentId: a, putBack: true }));
  assert.equal(w.count('dunning_item', 'run_id = ? AND document_id = ?', runId, a), 1);
  const before = w.entries();
  const first = must(issue(w, runId, 'issue-1'));
  assert.deepEqual(issue(w, runId, 'issue-1'), first);
  assert.equal(issue(w, runId, 'issue-2').error, 'illegal_transition');
  assert.equal(w.entries(), before + 1);
  assert.equal(debit1100(w, first.feeEntryId), 777 + FEE);
  assert.deepEqual([w.item(a).dunningFeeMinor, w.item(b).dunningFeeMinor], [777, FEE]);
  const { pdf } = must(w.call('get_dunning_pdf', { runId, debtorId: c }));
  assert.deepEqual(Object.fromEntries(pdf.qrParts.map((p) => [p.documentId, p.amountMinor])), { [a]: GROSS + 777, [b]: 54050 + FEE });
  w.ties('2026-06-10');
});

test('a fee edited, the period locked at issue, recovered later: the edited fee books, not the level\'s', () => {
  const w = book();
  const c = w.customer('Sperre');
  const a = w.invoice(c);
  w.policy(LEVELS);
  const { runId } = must(w.act('propose_dunning_run'));
  must(w.act('dunning_run_edit', { runId, documentId: a, feeMinor: 777 }));
  must(w.act('lock_period', { period: '2026-06', kind: 'hard' }), 'lock');
  const issued = must(issue(w, runId));
  assert.equal(issued.feeSkippedReason, 'period_locked');
  assert.equal(itemOf(issued, a).demandedFeeMinor, 0);
  w.at('2026-07-02');
  const rec = must(issue(w, runId));
  assert.equal(debit1100(w, rec.feeEntryId), 777);
  assert.equal(w.item(a).dunningFeeMinor, 777);
  w.ties('2026-07-02');
});

test('an invoice in euro: a level change brings no fee, a fee is refused, the payment part asks for the invoice only', () => {
  const w = book();
  const c = w.customer('Ausland');
  must(w.act('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-06-10' }), 'rate');
  const a = w.invoice(c, { currency: 'EUR' });
  w.policy(LEVELS);
  w.set('dunning.allow_level_skip', true);
  w.set('dunning.allow_higher_fee', true);
  const { runId } = must(w.act('propose_dunning_run'));
  assert.equal(w.act('dunning_run_edit', { runId, documentId: a, feeMinor: 100 }).error, 'fee_needs_base_currency');
  const edited = must(w.act('dunning_run_edit', { runId, documentId: a, level: 2 }));
  assert.deepEqual([itemOf(edited, a).level, itemOf(edited, a).feeMinor], [2, 0]);
  const issued = must(issue(w, runId));
  assert.deepEqual([issued.feeEntryId, itemOf(issued, a).demandedFeeMinor], [null, 0]);
  const { pdf } = must(w.call('get_dunning_pdf', { runId, debtorId: c }));
  assert.deepEqual(pdf.qrParts.map((p) => [p.amountMinor, p.currency]), [[GROSS, 'EUR']]);
});

test('first letter at level 3 with the spacing to come: nothing after it, and the level never repeats', () => {
  const w = book();
  const c = w.customer('Drei');
  const a = w.invoice(c);
  w.policy(LEVELS);
  w.set('dunning.allow_level_skip', true);
  const { runId } = must(w.act('propose_dunning_run'));
  must(w.act('dunning_run_edit', { runId, documentId: a, level: 3 }));
  must(issue(w, runId));
  w.at('2026-09-10');
  assert.equal(must(w.act('propose_dunning_run')).runId, null);
});

test('level 1 issued, level 3 chosen: spaced from level 1, interest from the level 1 letter\'s deadline', () => {
  const w = book();
  const c = w.customer('Sprung');
  const a = w.invoice(c);
  w.policy(LEVELS);
  must(issue(w, must(w.act('propose_dunning_run')).runId)); // 10.06., deadline 20.06.
  w.set('dunning.allow_level_skip', true);
  w.at('2026-06-20');
  const run = must(w.act('propose_dunning_run'));
  must(w.act('dunning_run_edit', { runId: run.runId, documentId: a, level: 3 }));
  w.at('2026-06-25');
  const issued = must(issue(w, run.runId));
  assert.deepEqual([itemOf(issued, a).level, itemOf(issued, a).demandedFeeMinor, itemOf(issued, a).interestMinor], [3, 5000, null]);
  assert.equal(w.item(a).dunningFeeMinor, FEE + 5000);
  const { pdf } = must(w.call('get_dunning_pdf', { runId: run.runId, debtorId: c }));
  assert.equal(pdf.qrParts[0].amountMinor, GROSS + FEE + 5000);
  assert.match(letterText(w, run.runId, c), /3\. und letzte Mahnung/);
  w.ties('2026-06-25');
});

test('a setting switched off after the edit: what the run then does with a skipped level and a higher fee', () => {
  const w = book();
  const c = w.customer('Regel');
  const a = w.invoice(c);
  w.policy(LEVELS);
  w.set('dunning.allow_level_skip', true);
  w.set('dunning.allow_higher_fee', true);
  const { runId } = must(w.act('propose_dunning_run'));
  must(w.act('dunning_run_edit', { runId, documentId: a, level: 2, feeMinor: 9900 }));
  w.set('dunning.allow_level_skip', false);
  w.set('dunning.allow_higher_fee', false);
  const issued = must(issue(w, runId));
  // Recorded, not judged: the edit was allowed when it was made and stands on the run.
  assert.deepEqual([itemOf(issued, a).level, itemOf(issued, a).demandedFeeMinor], [2, 9900]);
  w.ties('2026-06-10');
});
