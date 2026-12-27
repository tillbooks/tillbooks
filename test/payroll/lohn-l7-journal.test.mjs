// @ts-nocheck
// Lohn L7a: a run computed in TILL in the ledger (US-Q01.12 to .14, US-Q02.11, US-Q04.36, .39). The amounts are written out here
// and computed by hand from the shipped 2027 rates (AHV/IV/EO 10.6 %, ALV 2.2 %), never by the code under test.
// SYNTHETIC BY CONSTRUCTION: every person, birth date, wage, office and rate is invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { insurerRounding, journalLines } from '../../dist/core/payroll/inhouse/runJournal.js';
import { fixtureDb } from '../support/access-fixture.mjs';
import { checksumDiff, tableChecksums } from './guard-support.mjs';
import { key, must, runBook } from './lohn-l4-run-support.mjs';

const ADULT = '1990-04-11';
const JAN = '2027-01';
const book = (t, opts = {}) => {
  const w = runBook(t, { day: '2027-02-10', live: true, ...opts });
  const insurer = (kind, rates) => {
    const { contractId } = w.call('payroll_insurer_set', { record: 'contract', kind, name: 'Muster', validFrom: '2027-01-01' });
    w.call('payroll_insurer_set', { record: 'rates', contractId, year: 2027, rates });
    return contractId;
  };
  const adult = (amountMinor, more = {}) => w.hire({ startsOn: '2027-01-01', amountMinor, birthDate: ADULT, ...more }).id;
  const post = (runId, more = {}) => w.call('payroll_run_post', { runId, confirm: true, ...more });
  const onAccount = (number) => w.fx.db.prepare(`SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
     WHERE e.workspace_id = ? AND e.status = 'posted' AND a.number = ?`).get(w.fx.workspaceId, number).n;
  const atFirst = Object.fromEntries(w.fx.db.prepare('SELECT number FROM account WHERE workspace_id = ?').all(w.fx.workspaceId).map(({ number }) => [number, onAccount(number)]));
  /** What the test itself put on an account: debit less credit (the fixture book holds entries of its own). */
  const balance = (number) => onAccount(number) - (atFirst[number] ?? 0);
  const entry = (id) => w.fx.db.prepare('SELECT * FROM journal_entry WHERE id = ?').get(id);
  /** The entry's lines as [account, debit, credit], in the order posted. */
  const linesOf = (id) => w.fx.db.prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid').all(id).map((l) => [l.number, l.d, l.c]);
  const state = (runId) => w.read('payroll_run_get', { runId }).state;
  return { ...w, insurer, adult, post, balance, entry, linesOf, state };
};

/** Three people at 4'333.33 with an office, a family fund and an accident insurer. */
const three = (t) => {
  const w = book(t);
  w.insurer('ausgleichskasse', [{ part: 'admin', employerPct: '3' }]);
  w.insurer('fak', [{ part: 'fak', employerPct: '1.5' }]);
  const uvg = w.insurer('uvg', [{ part: 'bu', employerPct: '0.5' }, { part: 'nbu', employeePct: '1.5' }]);
  const people = [1, 2, 3].map(() => w.adult(433333));
  for (const employeeId of people) w.call('payroll_insurer_set', { record: 'link', contractId: uvg, employeeId, code: '1', validFrom: '2027-01-01' });
  return { ...w, people };
};
const JOURNAL = [
  // The wage 3 x 4'333.33; the company's share AHV 3 x 229.65, ALV 3 x 47.65, administration 3 x 13.80 (3 % of 459.30).
  ['5000', 1299999, 0], ['5700', 68895, 0], ['5700', 14295, 0], ['5700', 4140, 0],
  // FAK 3 x 65.00, BU 3 x 21.65.
  ['5710', 19500, 0], ['5730', 6495, 0],
  // The bills: AHV 1'378.00 (lines 1'377.90), ALV 286.00 (285.90), administration 41.35 (41.40), BU 65.00 (64.95): 0.20 more.
  ['5700', 20, 0],
  ['2270', 0, 137790], ['2270', 0, 28590], ['2270', 0, 4140], ['2270', 0, 19500], ['2270', 0, 6495], ['2270', 0, 19500], ['2270', 0, 20],
  // 12'999.99 less AHV 688.95, ALV 142.95 and NBU 195.00.
  ['2260', 0, 1197309],
];
const sorted = (rows) => rows.map((r) => r.join('/')).sort();

test('US-Q01.12, .14: the preview shows every line and writes nothing; confirmed it is one entry that names its run and nobody', (t) => {
  const w = three(t);
  const { runId } = w.release(JAN);
  const before = tableChecksums(w.fx.db);
  const seen = w.call('payroll_run_post', { runId });
  assert.deepEqual(sorted(seen.preview.lines.map((l) => [l.accountNumber, l.debitMinor, l.creditMinor])), sorted(JOURNAL));
  assert.deepEqual(checksumDiff(before, tableChecksums(w.fx.db)), [], 'a preview writes nothing');
  assert.equal(w.state(runId), 'released');

  const idempotencyKey = key();
  const posted = w.post(runId, { idempotencyKey });
  assert.deepEqual(sorted(w.linesOf(posted.entryId)), sorted(JOURNAL));
  assert.deepEqual([posted.state, posted.month, w.balance('2260'), w.balance('2270')], ['posted', JAN, -1197309, -216035]);
  const e = w.entry(posted.entryId);
  assert.deepEqual([e.date ?? e.entry_date, e.description], ['2027-01-31', 'Lohnlauf 01/2027']);
  assert.ok(Object.values(e).includes(`payroll_run:${runId}`), 'the entry names its run');
  assert.ok(!/Orsina|Probenhalder|756\./.test(JSON.stringify([e, posted, seen])), 'and nobody in it');

  assert.equal(w.post(runId, { idempotencyKey }).entryId, posted.entryId, 'the same key: the same entry');
  const again = w.refusal('payroll_run_post', { runId, confirm: true });
  assert.deepEqual([again.error, again.postedEntryId], ['run_already_posted', posted.entryId]);
  assert.equal(w.fx.db.prepare('SELECT COUNT(*) AS n FROM wage_journal_posts WHERE posted_entry_id = ?').get(posted.entryId).n, 1);
  assert.deepEqual(w.rows('run_links').map((l) => [l.run_id, l.kind, l.target_id]), [[runId, 'journal', posted.wageJournalPostId]]);
  const got = w.read('payroll_run_get', { runId });
  assert.deepEqual([got.state, got.postings.map((p) => [p.postedEntryId, p.reversalEntryId])], ['posted', [[posted.entryId, null]]]);
  for (const sql of ["UPDATE payroll_run_links SET target_id = 'x'", 'DELETE FROM payroll_run_links']) assert.throws(() => w.fx.db.prepare(sql).run(), /append-only|immutable/i);
});

test('under payroll.gl_detail = summary each account is one line, the entry reads as every summary does and still names its run', (t) => {
  const w = three(t);
  w.setting('payroll.gl_detail', 'summary');
  const { runId } = w.release(JAN);
  const { entryId } = w.post(runId);
  assert.deepEqual(sorted(w.linesOf(entryId)), sorted([['5000', 1299999, 0], ['5700', 87350, 0], ['5710', 19500, 0], ['5730', 6495, 0], ['2270', 0, 216035], ['2260', 0, 1197309]]));
  assert.equal(w.entry(entryId).description, 'Lohn 01/2027');
  assert.ok(Object.values(w.entry(entryId)).includes(`payroll_run:${runId}`));
});

test('US-Q04.36: a booked run is taken back by its own verb while nobody was paid; then it is booked again or reopened', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01' });
  const { runId } = w.release(JAN);
  assert.equal(w.refusal('payroll_run_reverse', { runId }).error, 'run_not_posted');
  const first = w.post(runId);
  const raw = w.refusal('wage_journal_reverse', { wageJournalPostId: first.wageJournalPostId });
  assert.deepEqual([raw.error, raw.verb, raw.runId], ['owned_by', 'payroll_run_reverse', runId]);
  assert.equal(w.refusal('payroll_run_create', { month: JAN, reopenRunId: runId }).error, 'run_already_posted');
  const back = w.call('payroll_run_reverse', { runId, reason: 'Falscher Tag' });
  assert.deepEqual([back.state, w.balance('5000'), w.balance('2260')], ['released', 0, 0]);
  assert.ok(!Object.values(w.entry(back.reversalEntryId)).includes('Falscher Tag') && !/Falscher/.test(w.entry(back.reversalEntryId).description), 'the note stays out of the ledger');
  assert.equal(must(w.fx, 'list_payroll_handoffs', {}).handoffs.find((h) => h.id === first.wageJournalPostId).reversalReason, 'Falscher Tag');
  const second = w.post(runId, { entryDate: '2027-02-05' });
  assert.notEqual(second.entryId, first.entryId);
  assert.deepEqual(w.read('payroll_run_get', { runId }).postings.map((x) => [x.postedEntryId, x.reversalEntryId, x.entryDate]), [[first.entryId, back.reversalEntryId, '2027-01-31'], [second.entryId, null, '2027-02-05']]);
  assert.equal(second.wageMonth, JAN, 'the run knows its month, whatever day it is booked on');

  // Paid: neither the run's own verb nor the journal's takes it back.
  w.payOut(JAN, [{ employeeId: p.id, netMinor: 600000 }], '2027-02-10');
  assert.equal(w.refusal('payroll_run_reverse', { runId }).error, 'run_already_paid');
  assert.equal(w.refusal('wage_journal_reverse', { wageJournalPostId: second.wageJournalPostId }).error, 'owned_by');
});

test('a run taken back is reopened, and the run it was replaced by is the one that is booked', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01' });
  const { runId } = w.release(JAN);
  w.post(runId);
  w.call('payroll_run_reverse', { runId });
  const draftId = w.draft(JAN, { reopenRunId: runId });
  w.calculate(draftId, { entries: [{ employeeId: p.id, wagetypeNumber: '2000', amountMinor: 10000 }] });
  w.review(draftId);
  const next = w.call('payroll_run_release', { draftId }).runId;
  assert.equal(w.refusal('payroll_run_post', { runId, confirm: true }).error, 'run_replaced');
  w.post(next);
  assert.deepEqual([w.balance('5000'), w.balance('2260')], [610000, -610000]);
});

test('US-Q04.39: a correction is booked by itself, minus old plus right, and only after the run it corrects', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01' });
  const { runId } = w.release(JAN);
  w.payOut(JAN, [{ employeeId: p.id, netMinor: 600000 }], '2027-02-10');
  w.raise(p.id, 620000);
  const c = w.call('payroll_run_correct', { runId });
  assert.equal(w.refusal('payroll_run_post', { runId: c.draftId, confirm: true }).error, 'run_not_reviewed');
  w.review(c.draftId);
  const correction = w.call('payroll_run_release', { draftId: c.draftId }).runId;
  assert.equal(w.refusal('payroll_run_post', { runId: correction, confirm: true }).error, 'run_not_posted', 'nothing is booked of the run itself');
  w.post(runId);
  const posted = w.post(correction);
  assert.deepEqual([w.linesOf(posted.entryId), w.entry(posted.entryId).description, posted.runKind], [[['5000', 20000, 0], ['2260', 0, 20000]], 'Lohnlauf 01/2027 Korrektur', 'correction']);
  assert.deepEqual([w.state(correction), w.state(runId)], ['posted', 'paid']);
  assert.equal(w.refusal('payroll_run_create', { month: JAN, reopenRunId: runId }).error, 'run_already_paid');
  w.call('payroll_run_reverse', { runId: correction });
  assert.deepEqual([w.state(correction), w.balance('5000')], ['released', 600000]);
});

test('corrections stand on each other: booked in order, taken back in reverse, never on a journal from a provider file', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01' });
  const { runId } = w.release(JAN);
  const lines = [{ accountNumber: '5000', debitMinor: 600000 }, { accountNumber: '2260', creditMinor: 600000 }];
  const file = must(w.fx, 'wage_journal_post', { entryDate: '2027-01-31', confirm: true, lines, idempotencyKey: key() });
  const pay = w.payOut(JAN, [{ employeeId: p.id, netMinor: 600000 }], '2027-02-10');
  const correct = (amountMinor) => {
    w.raise(p.id, amountMinor);
    const { draftId } = w.call('payroll_run_correct', { runId });
    w.review(draftId);
    return w.call('payroll_run_release', { draftId }).runId;
  };
  const first = correct(620000);
  const second = correct(630000);
  const named = (verb, id) => ((r) => [r.error, r.runId])(w.refusal(verb, { runId: id, confirm: verb === 'payroll_run_post' ? true : undefined }));
  assert.deepEqual(named('payroll_run_post', first), ['run_not_posted', runId], 'the file is not the run');
  must(w.fx, 'wage_journal_reverse', { wageJournalPostId: file.wageJournalPostId, idempotencyKey: key() });
  w.post(runId);
  assert.deepEqual(named('payroll_run_post', second), ['run_not_posted', first]);
  w.post(first);
  w.post(second);
  assert.equal(w.balance('5000'), 630000);
  assert.deepEqual(named('payroll_run_reverse', first), ['run_already_posted', second]);
  // The payment is gone: the run is still not reopened under its booked corrections.
  must(w.fx, 'reverse_entry', { entryId: pay.entryId, idempotencyKey: key() });
  assert.deepEqual(named('payroll_run_reverse', runId), ['run_already_posted', second], 'the last one goes first');
  const reopen = () => w.refusal('payroll_run_create', { month: JAN, reopenRunId: runId });
  assert.deepEqual([reopen().error, reopen().runId], ['run_already_posted', second]);
  for (const id of [second, first, runId]) w.call('payroll_run_reverse', { runId: id });
  assert.deepEqual([w.balance('5000'), w.balance('2260')], [0, 0]);
  w.draft(JAN, { reopenRunId: runId });
});

test('a correction that comes to nothing on every account needs no booking and holds up no later one', (t) => {
  // First a bonus for the wrong person; under `summary` one booked as another wage type of the same account.
  for (const detail of ['per_person', 'summary']) {
    const w = book(t);
    w.setting('payroll.gl_detail', detail);
    const [a, b] = [600000, 710000].map((amountMinor) => w.hire({ startsOn: '2027-01-01', amountMinor }).id);
    const bonus = (employeeId, wagetypeNumber = '2000') => ({ entries: [{ employeeId, wagetypeNumber, amountMinor: 100000 }] });
    const { runId } = w.release(JAN, bonus(a));
    w.post(runId);
    w.payOut(JAN, [{ employeeId: a, netMinor: 700000 }], '2027-02-10');
    const correct = (more = {}) => {
      const { draftId } = w.call('payroll_run_correct', { runId, ...more });
      w.review(draftId);
      return w.call('payroll_run_release', { draftId }).runId;
    };
    const first = correct(detail === 'summary' ? bonus(a, '1300') : bonus(b));
    for (const confirm of [undefined, true]) assert.equal(w.refusal('payroll_run_post', { runId: first, confirm }).error, 'no_rows', detail);
    w.raise(b, 730000);
    const second = correct();
    w.post(second);
    assert.deepEqual([w.balance('5000'), w.state(first), w.state(second)], [600000 + 730000 + 100000, 'released', 'posted'], detail);
    w.call('payroll_run_reverse', { runId: second });
  }
});

test('a later correction waits for one whose account the chart does not have', (t) => {
  const w = book(t);
  const id = w.adult(600000);
  const { runId } = w.release(JAN);
  w.post(runId);
  w.payOut(JAN, [{ employeeId: id, netMinor: 561600 }], '2027-02-10');
  const [first, second] = [620000, 630000].map((amountMinor) => {
    w.raise(id, amountMinor);
    const { draftId } = w.call('payroll_run_correct', { runId });
    w.review(draftId);
    return w.call('payroll_run_release', { draftId }).runId;
  });
  w.setting('payroll.ahv_cost_account', '5719');
  assert.equal(w.refusal('payroll_run_post', { runId: first, confirm: true }).error, 'account_unmapped');
  assert.deepEqual(((r) => [r.error, r.runId])(w.refusal('payroll_run_post', { runId: second, confirm: true })), ['run_not_posted', first]);
});

test('the code a person typed for a levy stays out of the ledger', () => {
  const l = { employeeId: 'e', origin: 'employer', sourceId: 'fak_levy:f:HANS', rateMinor: 100000, shareNum: 1, shareDen: 1000, amountMinor: 100, lineKind: 'cash', label: 'Abgabe HANS', wagetypeNumber: null, accountNumber: null, costCenterId: null, projectId: null };
  const lines = journalLines([l], [], Object.fromEntries(['ahv', 'admin', 'fak', 'bvg', 'uvg', 'ktg', 'rounding', 'liability', 'net', 'inKind'].map((k) => [k, k])));
  assert.ok(lines.length === 2 && !JSON.stringify(lines).includes('HANS'));
});

test('under summary a booking on a day of another month is taken back with the words of the run\'s month', (t) => {
  const w = book(t);
  w.setting('payroll.gl_detail', 'summary');
  w.hire({ startsOn: '2027-01-01' });
  const { runId } = w.release(JAN);
  w.post(runId, { entryDate: '2027-02-05' });
  assert.equal(w.entry(w.call('payroll_run_reverse', { runId }).reversalEntryId).description, 'Storno Lohn 01/2027');
});

test('a journal of the month from a provider file stops the run, by the same guard as ever', (t) => {
  const w = book(t);
  w.hire({ startsOn: '2027-01-01' });
  const { runId } = w.release(JAN);
  const lines = [{ accountNumber: '5000', debitMinor: 100 }, { accountNumber: '2260', creditMinor: 100 }];
  const file = must(w.fx, 'wage_journal_post', { entryDate: '2027-01-31', confirm: true, lines, idempotencyKey: key() });
  const before = tableChecksums(w.fx.db);
  assert.equal(w.refusal('payroll_run_post', { runId, confirm: true }).error, 'month_already_posted');
  assert.deepEqual(checksumDiff(before, tableChecksums(w.fx.db)), [], 'a refusal writes nothing');
  assert.equal(w.refusal('payroll_run_reverse', { runId }).error, 'run_not_posted', 'the file is not the run');
  must(w.fx, 'wage_journal_reverse', { wageJournalPostId: file.wageJournalPostId, idempotencyKey: key() });
  w.post(runId);
  assert.equal(w.state(runId), 'posted');
});

test('an account the chart does not have is named with its setting; the settings decide where each part goes', (t) => {
  const w = three(t);
  w.setting('payroll.fak_cost_account', '5719');
  const { runId } = w.release(JAN);
  const refused = w.refusal('payroll_run_post', { runId, confirm: true });
  assert.deepEqual([refused.error, refused.accountNumber, refused.setting], ['account_unmapped', '5719', 'payroll.fak_cost_account']);
  must(w.fx, 'create_account', { number: '5719', name: 'FAK Probe', type: 'expense', idempotencyKey: key() });
  w.post(runId);
  assert.deepEqual([w.balance('5719'), w.balance('5710')], [19500, 0]);
});

test('a wage in kind moves no money: it is booked only against an account the company names', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01' });
  const { runId } = w.release(JAN, { entries: [{ employeeId: p.id, wagetypeNumber: '1510', amountMinor: 30000 }] });
  assert.deepEqual(w.call('payroll_run_post', { runId }).preview.lines.map((l) => [l.accountNumber, l.debitMinor, l.creditMinor]), [['5000', 600000, 0], ['2260', 0, 600000]]);
  w.setting('payroll.in_kind_counter_account', '6000');
  const { entryId } = w.post(runId);
  assert.deepEqual(sorted(w.linesOf(entryId)), sorted([['5000', 600000, 0], ['5800', 30000, 0], ['6000', 0, 30000], ['2260', 0, 600000]]));
});

test('who may book a run: a person with the right to post, in a book switched to payroll in TILL', (t) => {
  const w = runBook(t);
  assert.equal(w.refusal('payroll_run_post', { runId: 'x', confirm: true }).error, 'payroll_mode_not_inhouse');
  assert.equal(w.refusal('payroll_run_reverse', { runId: 'x' }).error, 'payroll_mode_not_inhouse');
  const live = book(t);
  assert.equal(live.refusal('payroll_run_post', { runId: 'payroll_run_none', confirm: true }).error, 'not_found');
  live.hire({ startsOn: '2027-01-01' });
  const { runId } = live.release(JAN);
  assert.equal(live.refusal('payroll_run_post', { runId, entryDate: '2027-02-30' }).error, 'invalid_input');
  // The lines of a small company are its people's wages: without the right to read a wage there is no preview either.
  live.call('invite_member', { email: 'l.o@muster.example', role: 'viewer' });
  const { roleId } = live.call('define_role', { name: 'LohnOhneSensibel', capabilities: ['hr.payroll', 'hr.read', 'read_master_data', 'read_members', 'post'] });
  const { id } = live.fx.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get();
  fixtureDb(live.fx.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(roleId, live.fx.workspaceId, id);
  assert.deepEqual(((r) => [r.error, r.capability])(live.refusal('payroll_run_post', { runId })), ['permission_denied', 'hr.sensitive']);
  // Taking a booking back is a right of its own.
  const cancels = live.fx.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  const rights = ['hr.payroll', 'hr.sensitive', 'hr.read', 'read_master_data', 'read_members', 'post'];
  fixtureDb(live.fx.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run('owner', live.fx.workspaceId, id);
  const { roleId: mayPost } = live.call('define_role', { name: 'LohnOhneStorno', capabilities: rights });
  fixtureDb(live.fx.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(mayPost, live.fx.workspaceId, id);
  assert.deepEqual(((r) => [r.error, r.capability])(live.refusal('payroll_run_reverse', { runId })), ['permission_denied', 'cancel_bookings']);
  assert.equal(live.fx.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, cancels);
});

test('US-Q02.11: the rounding of an insurer is per contract and kind; a pension fund has none; every journal balances', () => {
  const line = (sourceId, origin, rateMinor, shareNum, shareDen, amountMinor) => ({ employeeId: 'e', origin, sourceId, rateMinor, shareNum, shareDen, amountMinor, lineKind: 'cash', label: sourceId, wagetypeNumber: null, accountNumber: null, costCenterId: null, projectId: null });
  // The accidents outside work, one part taken over by the company: 100.00 at 1.5 % twice is 3.00, the lines 1.50 each.
  assert.equal(insurerRounding([line('nbu:u:A', 'deduction', 10000, 3, 200, -150), line('nbu_late:u:A', 'employer', 10000, 3, 200, 150)]), 0);
  // Two codes of one contract are one bill: 0.5 % of 8'666.00 is 43.35 (43.33), the lines 2 x 21.65 (21.665).
  assert.equal(insurerRounding([line('bu:u:A1', 'employer', 433300, 1, 200, 2165), line('bu:u:B1', 'employer', 433300, 1, 200, 2165)]), 5);
  // A late payment of the year before is a bill of its own: 0.5 % of 4'333.00 is 21.65 (21.665) each.
  assert.equal(insurerRounding([line('bu:u:A1', 'employer', 433300, 1, 200, 2165), line('bu:u:A1:2026', 'employer', 433300, 1, 200, 2165)]), 0);
  // Two levies of one family fund are two bills: 0.03 each, rounded to 0.05, on lines of 0.05.
  assert.equal(insurerRounding([line('fak_levy:f:A', 'employer', 3000, 1, 1000, 5), line('fak_levy:f:B', 'employer', 3000, 1, 1000, 5)]), 0);
  // 33.33 at 5.3 % is 1.76649 a side: 1.75 each, the bill 3.55.
  assert.equal(insurerRounding([line('ahv', 'deduction', 3333, 53, 1000, -175), line('ahv', 'employer', 3333, 53, 1000, 175)]), 5);
  // Given back later: the same amounts the other way round.
  assert.equal(insurerRounding([line('ahv', 'deduction', -3333, 53, 1000, 175), line('ahv', 'employer', -3333, 53, 1000, -175)]), -5);
  assert.equal(insurerRounding([line('bvg:k:P:saving', 'deduction', 3333, 53, 1000, -175)]), 0);
  const accounts = Object.fromEntries(['ahv', 'admin', 'fak', 'bvg', 'uvg', 'ktg', 'rounding', 'liability', 'net'].map((k) => [k, k]));
  let seed = 7;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 300; i += 1) {
    const codes = ['ahv', 'alv', 'admin:a', 'fak:f', 'fak_levy:f:K', 'bu:u:', 'nbu:u:', 'uvgz:z:', 'ktg:k:', 'bvg:p:K1:saving', 'bvg_buyin:p'];
    const lines = Array.from({ length: 1 + random(9) }, () => {
      const side = random(3);
      const amount = random(2000000) - 500000;
      if (side === 0) return { ...line(null, 'basis', null, null, null, amount), lineKind: ['cash', 'in_kind', 'flat_allowance'][random(3)], wagetypeNumber: '1000', accountNumber: '5000' };
      return line(codes[random(codes.length)], side === 1 ? 'deduction' : 'employer', amount, 1 + random(99), 1000, amount);
    });
    for (const inKind of ['', 'kind']) assert.equal(journalLines(lines, [], { ...accounts, inKind }).reduce((n, l) => n + l.amountMinor, 0), 0, `journal ${i} balances`);
  }
});
