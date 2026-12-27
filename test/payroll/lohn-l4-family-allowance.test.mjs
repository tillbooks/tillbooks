// @ts-nocheck
// Lohn L4 (R-L85, Q01 US-Q01.8, Q04 US-Q04.23): a family allowance is the FAK's money. The run books it on the liability
// account the insurer's bill credits, so the account clears and the wage cost stays the wage.
// SYNTHETIC BY CONSTRUCTION: people, rates and amounts are invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { shadowPathOf } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { key, must, runBook } from './lohn-l4-run-support.mjs';

const balance = (w, number) =>
  w.fx.db
    .prepare('SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND a.number = ?')
    .get(w.fx.workspaceId, number).n;

const type = (w, number) => w.read('list_payroll_wagetypes', { number }).wagetypes[0];

/** Post the lines of a released run on their own accounts with 900.00 employer contributions, then the FAK's bill. */
function postMonth(w, run) {
  const sums = new Map();
  for (const l of run.lines) sums.set(l.accountNumber, (sums.get(l.accountNumber) ?? 0) + l.amountMinor);
  const lines = [...sums].map(([accountNumber, debitMinor]) => ({ accountNumber, debitMinor, creditMinor: 0, description: 'Lohn' }));
  must(w.fx, 'wage_journal_post', {
    entryDate: '2026-06-30', confirm: true, idempotencyKey: key(),
    lines: [...lines, { accountNumber: '5700', debitMinor: 90000, creditMinor: 0, description: 'Beiträge' }, { accountNumber: '2270', debitMinor: 0, creditMinor: 90000, description: 'Beiträge' }, { accountNumber: '2260', debitMinor: 0, creditMinor: run.sums.netToPayMinor, description: 'Nettolohn' }],
  });
  must(w.fx, 'payroll_settlement_post', { kind: 'insurer_bill', insurer: 'fak', contributionsMinor: 90000, allowancesMinor: 21500, entryDate: '2026-07-10', confirm: true, idempotencyKey: key() });
}

test('a month with a child allowance and the bill that offsets it: 2270 clears and 5000 holds the wage alone', (t) => {
  const w = runBook(t, { live: true });
  const p = w.hire();
  w.pay({ employeeId: p.id, kind: 'recurring', direction: 'addition', label: 'Kinderzulage', wagetypeNumber: '3500', amountMinor: 21500, validFrom: '2026-01-01' });
  const before = [balance(w, '2270'), balance(w, '5000')];
  const { runId } = w.release();
  const run = w.read('payroll_run_get', { runId });
  assert.deepEqual(run.lines.map((l) => [l.accountNumber, l.amountMinor]), [['5000', 600000], ['2270', 21500]]);
  assert.equal(run.sums.netToPayMinor, 621500);
  postMonth(w, run);
  assert.equal(balance(w, '2270') - before[0], 0, '2270 is clear');
  assert.equal(balance(w, '5000') - before[1], 600000, 'the allowance is no wage cost');
});

test('a company that books allowances through 5000 on purpose sets it per wage type, and sees what that does to 2270', (t) => {
  const w = runBook(t, { live: true });
  const p = w.hire();
  w.pay({ employeeId: p.id, kind: 'recurring', direction: 'addition', label: 'Kinderzulage', wagetypeNumber: '3500', amountMinor: 21500, validFrom: '2026-01-01' });
  assert.equal(w.call('payroll_wagetype_set', { number: '3500', accountNumber: '5000' }).wagetype.accountNumber, '5000');
  const before = [balance(w, '2270'), balance(w, '5000')];
  postMonth(w, w.read('payroll_run_get', { runId: w.release().runId }));
  assert.deepEqual([balance(w, '2270') - before[0], balance(w, '5000') - before[1]], [-21500, 621500], 'the FAK\'s 215.00 stay open on 2270');
  assert.equal(type(w, '3500').accountNumber, '5000', 'no later write takes the choice back');
});

test('the seed follows payroll.social_liability_account as it stands when the catalogue is made', (t) => {
  const w = runBook(t, { file: true });
  w.call('create_account', { number: '2271', name: 'Sozialversicherungen Probe', type: 'liability' });
  w.setting('payroll.social_liability_account', '2271');
  w.call('payroll_wagetype_set', { number: '1000', name: 'Monatslohn Basis' });
  assert.deepEqual(['3500', '3510', '1000'].map((n) => type(w, n).accountNumber), ['2271', '2271', '5000']);
});

test('a catalogue seeded before: the next write corrects a type nobody touched by a new version, and leaves a touched one', (t) => {
  const w = runBook(t, { file: true });
  w.call('payroll_wagetype_set', { number: '3510', name: 'Ausbildungszulage Kanton' });
  // The rows as the earlier build wrote them.
  const db = new Database(shadowPathOf(w.path, w.fx.workspaceId));
  const guard = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'payroll_shadow_wagetypes_no_update'").get().sql;
  db.exec('DROP TRIGGER payroll_shadow_wagetypes_no_update');
  db.prepare("UPDATE payroll_shadow_wagetypes SET account_number = '5000' WHERE number IN ('3500', '3510')").run();
  db.exec(guard);
  db.close();
  assert.equal(type(w, '3500').accountNumber, '5000', 'a read corrects nothing');
  w.call('payroll_wagetype_set', { number: '1000', name: 'Monatslohn Basis' });
  const [mended, own] = [type(w, '3500'), type(w, '3510')];
  assert.deepEqual([mended.accountNumber, mended.version, own.accountNumber, own.version], ['2270', 2, '5000', 2]);
  const history = w.rows('wagetypes').filter((r) => r.number === '3500');
  assert.deepEqual(history.map((r) => [r.version, r.account_number]), [[1, '5000'], [2, '2270']], 'the old version stays readable');
  assert.match(history[1].reason, /Familienzulage/);
  w.call('payroll_wagetype_set', { number: '1100', name: 'Stundenlohn Basis' });
  assert.equal(type(w, '3500').version, 2, 'once');
  // Set back to 5000 by a person: it stays.
  w.call('payroll_wagetype_set', { number: '3500', accountNumber: '5000' });
  w.call('payroll_wagetype_set', { number: '1300', name: 'Dreizehnter' });
  assert.equal(type(w, '3500').accountNumber, '5000');
});

/** The chart loses its 2270 (renumbered), or gets it back. */
const renumber = (w, from, to) => w.fx.db.prepare('UPDATE account SET number = ? WHERE workspace_id = ? AND number = ?').run(to, w.fx.workspaceId, from);
const missingOf = (list) => (list ?? []).filter((f) => f.code === 'wagetype_account_missing').map((f) => [f.wagetypes, f.setting]);

test('R-L91: a chart without the liability account keeps the wage type as it is, flagged; it is corrected once the account is there', (t) => {
  const w = runBook(t, { file: true });
  renumber(w, '2270', '9971');
  const p = w.hire();
  const gone = [{ number: '3500', accountNumber: '5000', missingAccount: '2270' }, { number: '3510', accountNumber: '5000', missingAccount: '2270' }];
  w.pay({ employeeId: p.id, kind: 'recurring', direction: 'addition', label: 'Kinderzulage', wagetypeNumber: '3500', amountMinor: 21500, validFrom: '2026-01-01' });
  const listed = () => w.read('list_payroll_wagetypes', {});
  assert.deepEqual([type(w, '3500').accountNumber, type(w, '3500').version], ['5000', 1]);
  assert.deepEqual(missingOf(listed().warnings), [[gone, 'payroll.social_liability_account']]);
  assert.deepEqual(missingOf(w.read('list_payroll_wagetypes', { number: '3510' }).warnings), [[gone.slice(1), 'payroll.social_liability_account']]);
  assert.deepEqual(w.read('list_payroll_wagetypes', { number: '1000' }).warnings, undefined);
  // The allowance is computed and paid, never dropped to nothing; the run says where it stands.
  const draftId = w.draft();
  const run = w.calculate(draftId);
  assert.deepEqual([w.of(run, p.id), run.lines[1].accountNumber], [[600000, 21500], '5000']);
  assert.deepEqual(missingOf(run.flags), [[gone.slice(0, 1), 'payroll.social_liability_account']], 'the type the run uses');
  // The account is opened: the next write corrects the types, and nothing is flagged any more.
  renumber(w, '9971', '2270');
  const next = w.calculate(draftId);
  assert.deepEqual([w.of(next, p.id), next.lines[1].accountNumber, missingOf(next.flags)], [[600000, 21500], '2270', []]);
  assert.deepEqual([type(w, '3500').version, missingOf(listed().warnings)], [2, []]);
});

test('R-L91: a catalogue from before on a chart without the account stays at version 1', (t) => {
  const w = runBook(t, { file: true });
  w.call('payroll_wagetype_set', { number: '1000', name: 'Monatslohn Basis' });
  const db = new Database(shadowPathOf(w.path, w.fx.workspaceId));
  const guard = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'payroll_shadow_wagetypes_no_update'").get().sql;
  db.exec('DROP TRIGGER payroll_shadow_wagetypes_no_update');
  db.prepare("UPDATE payroll_shadow_wagetypes SET account_number = '5000' WHERE number IN ('3500', '3510')").run();
  db.exec(guard);
  db.close();
  renumber(w, '2270', '9971');
  w.call('payroll_wagetype_set', { number: '1100', name: 'Stundenlohn Basis' });
  assert.deepEqual(['3500', '3510'].map((n) => [type(w, n).version, type(w, n).accountNumber]), [[1, '5000'], [1, '5000']]);
});
