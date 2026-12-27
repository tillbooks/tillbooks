// @ts-nocheck
// Lohn L4 (US-Q04.36, .39, US-Q02.20) in a book switched to payroll in TILL (R-L44: the one test helper writes the switch
// record; no engine code does). Release, reopening, the computed correction of a paid run, four eyes, the tenant.
// SYNTHETIC BY CONSTRUCTION: people, numbers and amounts are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixtureDb } from '../support/access-fixture.mjs';
import { checksumDiff, tableChecksums } from './guard-support.mjs';
import { key, MONTH, must, runBook } from './lohn-l4-run-support.mjs';

const live = (t, more = {}) => runBook(t, { live: true, ...more });
const count = (w, table) => w.fx.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test('US-Q04.36: a run is released only after its review; it posts and pays nothing and no table of it can be changed', (t) => {
  const w = live(t);
  const p = w.hire();
  const draftId = w.draft();
  assert.equal(w.refusal('payroll_run_release', { draftId }).error, 'run_not_reviewed');
  w.calculate(draftId);
  assert.equal(w.refusal('payroll_run_release', { draftId }).error, 'run_not_reviewed');
  w.review(draftId);
  // A calculation after the review takes the review away.
  w.calculate(draftId, { entries: [{ employeeId: p.id, wagetypeNumber: '2000', amountMinor: 10000 }] });
  assert.equal(w.refusal('payroll_run_release', { draftId }).error, 'run_not_reviewed');
  w.review(draftId);
  const before = tableChecksums(w.fx.db);
  const seen = w.call('payroll_run_release', { draftId, preview: true });
  assert.deepEqual([seen.preview, seen.runId, seen.sums.netToPayMinor], [true, undefined, 610000]);
  assert.deepEqual(checksumDiff(before, tableChecksums(w.fx.db)), [], 'a preview writes nothing');
  const idempotencyKey = key();
  const { runId } = w.call('payroll_run_release', { draftId, idempotencyKey });
  assert.equal(w.call('payroll_run_release', { draftId, idempotencyKey }).runId, runId);
  assert.equal(w.rows('runs').length, 1);
  assert.deepEqual(w.rows('run_lines').map((l) => [l.run_id, l.position, l.amount_minor]), [[runId, 1, 600000], [runId, 2, 10000]]);
  const moved = checksumDiff(before, tableChecksums(w.fx.db));
  for (const table of ['journal_entry', 'journal_line', 'payroll_net_pay_runs', 'wage_journal_posts', 'payment_batch']) assert.ok(!moved.includes(table), `${table} did not move`);
  for (const verb of ['payroll_run_calculate', 'payroll_run_review', 'payroll_run_discard', 'payroll_run_release']) assert.equal(w.refusal(verb, { draftId, reason: 'x' }).error, 'run_not_draft', verb);
  assert.equal(w.refusal('payroll_run_calculate', { draftId: runId }).error, 'run_not_draft');
  for (const table of ['runs', 'run_lines', 'run_drafts', 'run_draft_lines']) {
    assert.throws(() => fixtureDb(w.fx.store).prepare(`UPDATE payroll_${table} SET workspace_id = 'x'`).run(), /append-only|immutable/i, table);
    assert.throws(() => fixtureDb(w.fx.store).prepare(`DELETE FROM payroll_${table}`).run(), /append-only|immutable/i, table);
  }
  const got = w.read('payroll_run_get', { runId, recalculate: true });
  assert.deepEqual([got.state, got.recalculated.identical, got.lines.length, got.draftId], ['released', true, 2, draftId]);
});

test('a run with a line whose account is gone is not released; the mended draft is', (t) => {
  const w = live(t);
  w.call('create_account', { number: '5009', name: 'Probe', type: 'expense' });
  w.hire();
  w.call('payroll_wagetype_set', { number: '1000', accountNumber: '5009' });
  w.fx.db.prepare("DELETE FROM account WHERE workspace_id = ? AND number = '5009'").run(w.fx.workspaceId);
  const draftId = w.draft();
  w.calculate(draftId);
  w.review(draftId);
  const refused = w.refusal('payroll_run_release', { draftId });
  assert.deepEqual([refused.error, refused.lines], ['reference_missing', 1]);
  assert.equal(w.rows('runs').length, 0);
  w.call('payroll_wagetype_set', { number: '1000', accountNumber: '5000' });
  w.calculate(draftId);
  w.review(draftId);
  assert.equal(w.call('payroll_run_release', { draftId }).sums.netToPayMinor, 600000);
});

test('a released month takes no second run; the run is taken back, a note optional, while nothing is posted or paid', (t) => {
  const w = live(t);
  const p = w.hire();
  const first = w.release(MONTH, { entries: [{ employeeId: p.id, wagetypeNumber: '2000', amountMinor: 10000 }] });
  const again = w.refusal('payroll_run_create', { month: MONTH });
  assert.deepEqual([again.error, again.runId, again.state], ['run_month_released', first.runId, 'released']);
  assert.equal(w.refusal('payroll_run_create', { month: '2026-05', reopenRunId: first.runId, reason: 'x' }).error, 'invalid_input');
  const draftId = w.draft(MONTH, { reopenRunId: first.runId });
  assert.deepEqual(w.of(w.calculate(draftId), p.id), [600000, 10000], 'the one-off lines come along');
  assert.equal(w.read('payroll_run_get', { runId: first.runId }).state, 'released', 'the first run stands until the new one is released');
  w.review(draftId);
  const second = w.call('payroll_run_release', { draftId });
  assert.deepEqual([first, second].map((r) => w.read('payroll_run_get', { runId: r.runId }).state), ['replaced', 'released']);
  assert.deepEqual(w.read('list_payroll_runs', {}).runs.map((r) => r.runId), [second.runId]);
  assert.equal(w.rows('runs').length, 2);
  // Paid in between: the reopened draft can no longer take the paid run's place.
  const third = w.draft(MONTH, { reopenRunId: second.runId, reason: 'Noch etwas' });
  w.calculate(third);
  w.review(third);
  w.payOut(MONTH, [{ employeeId: p.id, netMinor: 610000 }], '2026-07-15');
  assert.equal(w.refusal('payroll_run_release', { draftId: third }).error, 'run_already_paid');
  assert.equal(w.rows('runs').length, 2);
  w.call('payroll_run_discard', { draftId: third, reason: 'Schon bezahlt' });
  assert.equal(w.refusal('payroll_run_create', { month: MONTH, reopenRunId: second.runId, reason: 'x' }).error, 'run_already_paid');
});

test('a posted run is not taken back, until its booking is reversed; a journal from a provider file is no booking of it', (t) => {
  const w = live(t);
  w.hire();
  const { runId } = w.release();
  const file = must(w.fx, 'wage_journal_post', journalOf(600000));
  assert.equal(w.read('payroll_run_get', { runId }).state, 'released');
  must(w.fx, 'wage_journal_reverse', { wageJournalPostId: file.wageJournalPostId, reason: 'Falsch', idempotencyKey: key() });
  w.call('payroll_run_post', { runId, confirm: true });
  assert.equal(w.read('payroll_run_get', { runId }).state, 'posted');
  assert.equal(w.refusal('payroll_run_create', { month: MONTH, reopenRunId: runId, reason: 'x' }).error, 'run_already_posted');
  assert.equal(w.refusal('payroll_run_correct', { runId, reason: 'x' }).error, 'use_edit');
  w.call('payroll_run_reverse', { runId });
  assert.equal(w.read('payroll_run_get', { runId }).state, 'released');
  w.draft(MONTH, { reopenRunId: runId, reason: 'Nochmals' });
});

const journalOf = (amountMinor) => ({
  entryDate: '2026-06-30', confirm: true, idempotencyKey: key(),
  lines: [{ accountNumber: '5000', debitMinor: amountMinor, creditMinor: 0, description: 'Löhne' }, { accountNumber: '2260', debitMinor: 0, creditMinor: amountMinor, description: 'Nettolöhne' }],
});

test('US-Q04.39: a paid run is corrected by a run of minus old plus right; the paid run, its payment and equal lines stay', (t) => {
  const w = live(t);
  const p = w.hire();
  const other = w.hire({ startsOn: '2026-06-09' });
  const { runId, draftId } = w.release();
  assert.equal(w.refusal('payroll_run_correct', { runId, reason: 'x' }).error, 'use_edit', 'nobody was paid yet');
  w.payOut(MONTH, [{ employeeId: p.id, netMinor: 600000 }, { employeeId: other.id, netMinor: 440000 }], '2026-07-15');
  assert.equal(w.read('payroll_run_get', { runId }).state, 'paid');
  assert.equal(w.refusal('payroll_run_correct', { runId: draftId, reason: 'x' }).error, 'invalid_input');
  const quiet = tableChecksums(w.fx.db);
  assert.equal(w.call('payroll_run_correct', { runId }).unchanged, true);
  assert.deepEqual(checksumDiff(quiet, tableChecksums(w.fx.db)).filter((x) => x.startsWith('payroll_')), [], 'no change, no correction');

  w.raise(p.id, 620000);
  // Settings changed since do not move the wage of somebody whose pay was right.
  w.setting('payroll.prorata_basis', 'working_days');
  const paidRows = [w.rows('runs'), w.rows('run_lines'), count(w, 'journal_entry')];
  assert.equal(w.call('payroll_run_correct', { runId, reason: 'Vorschau', preview: true }).preview, true);
  assert.equal(w.read('list_payroll_runs', {}).runs.length, 1, 'a preview keeps no draft');
  const c = w.call('payroll_run_correct', { runId, reason: 'Lohn ab Januar falsch erfasst' });
  assert.deepEqual(c.lines.map((l) => [l.employeeId, l.amountMinor]), [[p.id, -600000], [p.id, 620000]]);
  assert.equal(c.lines[0].reversesLineId, w.rows('run_lines').find((l) => l.employee_id === p.id).id);
  assert.deepEqual([c.kind, c.sums.netToPayMinor, c.corrects], ['correction', 20000, runId]);
  assert.equal(w.refusal('payroll_run_correct', { runId, reason: 'x' }).error, 'run_draft_exists');
  w.review(c.draftId);
  const released = w.call('payroll_run_release', { draftId: c.draftId });
  assert.deepEqual([w.rows('runs').slice(0, 1), w.rows('run_lines').slice(0, 2), count(w, 'journal_entry')], [paidRows[0], paidRows[1], paidRows[2]], 'the paid run and the ledger did not move');
  assert.equal(w.read('payroll_run_get', { runId: released.runId, recalculate: true }).recalculated.identical, true);

  // A second correction starts from what holds now: 6200.00, not 6000.00 again.
  assert.equal(w.call('payroll_run_correct', { runId, reason: 'Nochmals geprüft' }).unchanged, true);
  w.raise(p.id, 615000);
  const next = w.call('payroll_run_correct', { runId, reason: 'Doch 6150' });
  assert.deepEqual(next.lines.map((l) => l.amountMinor), [-620000, 615000]);
  assert.equal(w.refusal('payroll_run_correct', { runId: released.runId, reason: 'x' }).field, 'runId', 'the run of the month is the one to name');
});

test('payroll.run_release_by_other: whoever entered or calculated the version releases nothing; another person does', (t) => {
  const w = live(t);
  const p = w.hire();
  const draftId = w.draft();
  w.calculate(draftId);
  w.setting('payroll.run_release_by_other', 'on');
  const second = secondPerson(w);
  second.call('payroll_run_review', { draftId });
  const refused = w.refusal('payroll_run_release', { draftId });
  assert.deepEqual([refused.error, refused.setting], ['needs_second_person', 'payroll.run_release_by_other']);
  assert.equal(w.rows('runs').length, 0);
  // The second person changes a line: now the version is theirs, and the first person may release it.
  second.call('payroll_run_calculate', { draftId, entries: [{ employeeId: p.id, wagetypeNumber: '2000', amountMinor: 10000 }] });
  w.review(draftId);
  assert.equal(second.raw('payroll_run_release', { draftId }).error, 'needs_second_person');
  assert.ok(w.call('payroll_run_release', { draftId }).runId);
  assert.equal(w.rows('runs')[0].created_by, 'studio');
  assert.equal(w.rows('runs')[0].reviewed_by, 'studio');
});

/** Another person of the book with every payroll right. */
function secondPerson(w) {
  w.call('invite_member', { email: 'zweite.person@muster.example', role: 'owner' });
  const db = fixtureDb(w.fx.store);
  const user = db.prepare("SELECT id FROM user WHERE email = 'zweite.person@muster.example'").get();
  db.prepare("UPDATE user SET actor_id = 'zweite' WHERE id = ?").run(user.id);
  db.prepare("UPDATE workspace_member SET accepted_at = '2026-07-01' WHERE user_id = ?").run(user.id);
  const raw = (verb, input) => getAction(verb).run({ ...w.fx.deps, actor: 'zweite' }, { workspaceId: w.fx.workspaceId, idempotencyKey: key(), ...input });
  return {
    raw,
    call: (verb, input) => {
      const res = raw(verb, input);
      assert.equal(res.ok, true, `${verb}: ${JSON.stringify(res)}`);
      return res;
    },
  };
}

test('§H-TENANT: a draft, a run and imported values of one workspace are not found from another, and never counted', (t) => {
  const w = live(t);
  w.hire();
  const { draftId, runId } = w.release();
  const open = w.draft('2026-05');
  const wsB = w.call('create_workspace', { name: 'Zweite Muster GmbH' }).workspaceId;
  w.fx.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '\"handoff\"', '2026-12-01T08:00:00.000Z', 'studio') ON CONFLICT DO NOTHING").run(wsB);
  const b = (verb, input) => w.raw(verb, { workspaceId: wsB, ...input }).body;
  assert.deepEqual(b('list_payroll_runs', {}).runs, []);
  for (const [verb, input] of [
    ['payroll_run_get', { draftId }], ['payroll_run_calculate', { draftId: open }], ['payroll_run_review', { draftId: open }], ['payroll_run_discard', { draftId: open, reason: 'x' }],
  ]) assert.equal(b(verb, input).error, 'not_found', verb);
  // Both live: the same table now, and still nothing crosses.
  w.fx.db.prepare("UPDATE workspace_setting SET value_json = '\"inhouse\"' WHERE workspace_id = ? AND key = 'payroll.mode'").run(wsB);
  w.promote(wsB);
  assert.deepEqual(b('list_payroll_runs', { all: true }).runs, []);
  for (const [verb, input] of [
    ['payroll_run_get', { draftId }], ['payroll_run_get', { runId }], ['payroll_run_calculate', { draftId: open }], ['payroll_run_release', { draftId: open }], ['payroll_run_correct', { runId, reason: 'x' }],
    ['payroll_run_create', { month: MONTH, reopenRunId: runId, reason: 'x' }],
  ]) assert.equal(b(verb, input).error, 'not_found', verb);
  const file = Buffer.from(`employee_id;gross;ahv_base;deductions\n${w.rows('person_pay')[0].employee_id};1.00;1.00;0\n`).toString('base64');
  const { importId } = w.call('payroll_ytd_import', { year: 2026, throughMonth: '2026-06', contentBase64: file, confirm: true });
  assert.deepEqual(b('list_payroll_ytd', { history: true }).imports, []);
  assert.equal(b('list_payroll_ytd', { importId }).error, 'not_found');
  assert.equal(b('payroll_ytd_import', { year: 2026, throughMonth: '2026-06', contentBase64: file }).error, 'ytd_rows_invalid', 'the person is nobody there');
  assert.equal(b('payroll_ytd_import', { year: 2026, withdraw: true, replaces: importId, reason: 'x' }).error, 'not_found');
  assert.equal(b('payroll_run_create', { month: MONTH }).ok, true, 'the released June of the other workspace is not this one');
});

test('a book switched back to its provider releases and corrects nothing; its runs stay in the book', (t) => {
  const w = live(t);
  w.hire();
  const { runId } = w.release();
  const draftId = w.draft('2026-05');
  w.calculate(draftId);
  w.review(draftId);
  w.promote(w.fx.workspaceId, { direction: 'to_handoff', createdAt: '2026-12-21T09:00:00.000Z' });
  assert.equal(w.refusal('payroll_run_release', { draftId }).error, 'payroll_mode_not_inhouse');
  assert.equal(w.refusal('payroll_run_correct', { runId, reason: 'x' }).error, 'payroll_mode_not_inhouse');
  assert.equal(count(w, 'payroll_runs'), 1);
});
