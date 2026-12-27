/**
 * F01 §0b, saved statements: settings and never a figure, one path for a person and an agent.
 *
 * SYNTHETIC BY CONSTRUCTION: every workspace, name and amount is invented.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import {
  reportsDuplicate,
  reportsList,
  reportsRestore,
  reportsRun,
  reportsSave,
  reportsUpdate,
} from '../../dist/core/reportbuilder/index.js';
import { freshDeps, manualPost, mintWorkspace } from '../api/support.mjs';

const caller = (deps, workspaceId) => (name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });

const LAST_QUARTER = { period: { mode: 'moving', span: 'quarter', which: 'last' }, compare: 'year' };
const FIXED = { period: { mode: 'fixed', from: '2026-01-01', to: '2026-06-30' }, compare: 'none' };

function world() {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Erfunden GmbH', 'st-ws');
  return { deps, workspaceId, accId, call: caller(deps, workspaceId) };
}
const rows = (deps) => deps.store.db.prepare('SELECT * FROM saved_reports ORDER BY rowid').all();

test('a saved statement stores its settings and nothing else', () => {
  const { deps, call } = world();
  const saved = call('reports_save', { name: 'Bilanz, letztes Quartal', source: 'balance_sheet', statement: LAST_QUARTER, idempotencyKey: 's1' });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.report.kind, 'statement');
  assert.equal(saved.report.format, 'pdf');
  const [row] = rows(deps);
  assert.deepEqual(JSON.parse(row.statement), LAST_QUARTER);
  assert.equal(row.filters, '[]');
  assert.equal(row.columns, '[]');
});

test('no figure can be smuggled in: an unknown key at any level is refused and writes nothing', () => {
  const { deps, call } = world();
  const cases = [
    [{ ...LAST_QUARTER, totalMinor: 5 }, 'statement.totalMinor'],
    [{ ...LAST_QUARTER, period: { ...LAST_QUARTER.period, resultMinor: 1 } }, 'statement.period.resultMinor'],
    [{ ...FIXED, period: { ...FIXED.period, asOf: '2026-01-01' } }, 'statement.period.asOf'],
    [undefined, 'statement'],
    ['balance', 'statement'],
    [{ compare: 'none' }, 'statement.period'],
    [{ period: { mode: 'rolling' } }, 'statement.period.mode'],
    [{ period: { mode: 'moving', span: 'week', which: 'last' } }, 'statement.period.span'],
    [{ period: { mode: 'moving', span: 'year', which: 'next' } }, 'statement.period.which'],
    [{ period: { mode: 'fixed', from: '2026-02-30', to: '2026-03-31' } }, 'statement.period.from'],
    [{ period: { mode: 'fixed', from: '2026-02-01', to: 'morgen' } }, 'statement.period.to'],
    [{ ...FIXED, compare: 'budget' }, 'statement.compare'],
    [{ ...FIXED, accountId: 'acc_1' }, 'statement.accountId'],
  ];
  for (const [statement, field] of cases) {
    const res = call('reports_save', { name: 'x', source: 'balance_sheet', statement, idempotencyKey: `bad-${field}-${String(statement)}` });
    assert.equal(res.ok, false, field);
    assert.equal(res.field, field);
  }
  const inverted = call('reports_save', { name: 'x', source: 'income_statement', statement: { period: { mode: 'fixed', from: '2026-03-01', to: '2026-02-01' } }, idempotencyKey: 'inv' });
  assert.equal(inverted.error, 'invalid_period');
  assert.deepEqual(rows(deps), []);
});

test('lists and statements do not mix', () => {
  const { deps, call } = world();
  assert.equal(call('reports_save', { name: 'x', source: 'balance_sheet', statement: FIXED, columns: ['name'], idempotencyKey: 'm1' }).field, 'columns');
  assert.equal(call('reports_save', { name: 'x', source: 'balance_sheet', statement: FIXED, filters: [{ field: 'a', op: 'eq', value: 1 }], idempotencyKey: 'm2' }).field, 'filters');
  assert.equal(call('reports_save', { name: 'x', source: 'contacts', columns: ['name'], statement: FIXED, idempotencyKey: 'm3' }).field, 'statement');
  assert.equal(call('reports_save', { name: 'x', source: 'contacts', idempotencyKey: 'm4' }).ok, false, 'a list still needs columns');
  assert.equal(call('reports_save', { name: 'x', source: 'cash_flow', statement: FIXED, idempotencyKey: 'm5' }).error, 'unknown_source');
  assert.equal(call('reports_preview', { source: 'balance_sheet', columns: ['name'] }).use, 'balance_sheet');
  assert.deepEqual(rows(deps), []);

  const list = call('reports_save', { name: 'L', source: 'contacts', columns: ['name'], idempotencyKey: 'm6' }).report;
  const statement = call('reports_save', { name: 'S', source: 'balance_sheet', statement: FIXED, idempotencyKey: 'm7' }).report;
  assert.equal(call('reports_update', { reportId: list.id, patch: { source: 'balance_sheet', statement: FIXED }, idempotencyKey: 'm8' }).field, 'patch.source');
  assert.equal(call('reports_update', { reportId: statement.id, patch: { source: 'contacts', columns: ['name'] }, idempotencyKey: 'm9' }).field, 'patch.source');
});

test('the list resolves a moving period for today; the row never changes', () => {
  const { deps, workspaceId, call } = world();
  call('reports_save', { name: 'Bilanz, letztes Quartal', source: 'balance_sheet', statement: LAST_QUARTER, idempotencyKey: 'o1' });
  const at = (iso) => {
    const clock = fixedClock(iso);
    const res = getAction('reports_list').run({ ...deps, clock }, { workspaceId });
    return res.reports[0].open;
  };
  assert.deepEqual(at('2026-12-22T09:00:00.000Z'), {
    verb: 'balance_sheet',
    input: { asOf: '2026-09-30', compareTo: { asOf: '2025-09-30' } },
    from: '2026-07-01',
    to: '2026-09-30',
  });
  assert.deepEqual(at('2027-01-05T09:00:00.000Z').input, { asOf: '2026-12-31', compareTo: { asOf: '2025-12-31' } });
  assert.deepEqual(JSON.parse(rows(deps)[0].statement), LAST_QUARTER);
});

test('a run returns the very bytes of export_statement, and `open` is a call the verb accepts', () => {
  const { deps, workspaceId, accId, call } = world();
  assert.equal(getAction('post_entry').run(deps, { workspaceId, ...manualPost(accId, 'p1', 123456) }).ok, true);
  const cases = [
    ['balance_sheet', 'balance', { ...FIXED, compare: 'year' }],
    ['income_statement', 'income', { ...FIXED, compare: 'period' }],
    ['trial_balance', 'trial', FIXED],
    ['general_ledger', 'ledger', { ...FIXED, accountId: accId('1020') }],
  ];
  for (const [source, kind, statement] of cases) {
    const { report } = call('reports_save', { name: kind, source, statement, idempotencyKey: `r-${kind}` });
    const { open } = call('reports_list').reports.find((r) => r.id === report.id);
    assert.equal(open.verb, source);
    assert.equal(call(open.verb, open.input).ok, true, kind);
    for (const format of ['pdf', 'csv']) {
      const run = call('reports_run', { reportId: report.id, format, idempotencyKey: `run-${kind}-${format}` });
      assert.equal(run.ok, true, JSON.stringify(run));
      const direct = call('export_statement', { kind, format, ...open.input });
      assert.equal(run.contentBase64, direct.artifact.base64, `${kind} ${format}`);
    }
  }
});

test('an archive comparison can be saved and opened, and its file is refused by name with no run logged', () => {
  const { deps, call } = world();
  const { report } = call('reports_save', { name: 'Vorsystem', source: 'income_statement', statement: { ...FIXED, compare: 'archive' }, idempotencyKey: 'a1' });
  assert.equal(call('reports_list').reports[0].open.input.compareTo.source, 'archive');
  assert.equal(call('reports_run', { reportId: report.id, idempotencyKey: 'a2' }).error, 'archive_comparative_not_exportable');
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM report_runs').get().n, 0);
});

test('change, copy, plan and delete: settings travel, the schedule does not, nothing is sent', () => {
  const { deps, call } = world();
  const { report } = call('reports_save', { name: 'ER', source: 'income_statement', statement: LAST_QUARTER, idempotencyKey: 'c1' });
  const changed = call('reports_update', { reportId: report.id, patch: { statement: FIXED }, idempotencyKey: 'c2' });
  assert.deepEqual(changed.report.statement, FIXED);
  assert.equal(changed.report.name, 'ER');
  const renamed = call('reports_update', { reportId: report.id, patch: { name: 'ER 1. Halbjahr' }, idempotencyKey: 'c3' });
  assert.deepEqual(renamed.report.statement, FIXED, 'a rename keeps the settings');

  const planned = call('reports_schedule', { reportId: report.id, schedule: { freq: 'monthly', at: '07:00', dayOfMonth: 5 }, recipients: ['muster@example.ch'], idempotencyKey: 'c4' });
  assert.equal(planned.ok, true);
  assert.equal(planned.report.deliveryActive, false);
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM report_runs').get().n, 0, 'a schedule runs nothing');

  const copy = call('reports_duplicate', { reportId: report.id, idempotencyKey: 'c5' }).report;
  assert.deepEqual(copy.statement, FIXED);
  assert.equal(copy.schedule, null);
  assert.equal(call('reports_delete', { reportId: report.id, idempotencyKey: 'c6' }).ok, true);
  assert.deepEqual(rows(deps).map((r) => r.id), [copy.id]);
});

test('§H-IDEMPOTENT: the same key saves one row and runs once', () => {
  const { deps, call } = world();
  const input = { name: 'ER', source: 'income_statement', statement: FIXED, idempotencyKey: 'i1' };
  const first = call('reports_save', input);
  const second = call('reports_save', input);
  assert.equal(second.report.id, first.report.id);
  assert.equal(rows(deps).length, 1);
  call('reports_run', { reportId: first.report.id, idempotencyKey: 'i2' });
  call('reports_run', { reportId: first.report.id, idempotencyKey: 'i2' });
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM report_runs').get().n, 1);
});

test('read_books: without it a statement can be neither saved, changed, copied nor run', () => {
  const { deps, workspaceId, call } = world();
  const { report } = call('reports_save', { name: 'ER', source: 'income_statement', statement: FIXED, idempotencyKey: 'g1' });
  assert.equal(call('reports_run', { reportId: report.id, idempotencyKey: 'g0' }).ok, true);
  const ctx = makeContext(deps.store, {
    workspaceId,
    actor: 'restricted',
    clock: deps.clock,
    ids: deps.ids,
    capabilities: { assert: (cap) => (cap === 'read_books' ? { ok: false } : { ok: true }) },
  });
  const before = JSON.stringify(rows(deps));
  for (const res of [
    reportsSave(ctx, { name: 'x', source: 'balance_sheet', statement: FIXED, idempotencyKey: 'g2' }),
    reportsUpdate(ctx, { reportId: report.id, patch: { statement: LAST_QUARTER }, idempotencyKey: 'g3' }),
    reportsDuplicate(ctx, { reportId: report.id, idempotencyKey: 'g4' }),
    reportsRun(ctx, { reportId: report.id, idempotencyKey: 'g5' }),
    reportsRun(ctx, { reportId: report.id, idempotencyKey: 'g0' }), // a run that already exists is no way around it
  ]) {
    assert.equal(res.error, 'permission_denied');
    assert.equal(res.capability, 'read_books');
  }
  assert.equal(JSON.stringify(rows(deps)), before);
  assert.equal(reportsList(ctx).ok, true, 'the list names settings only');
  assert.equal(call('reports_delete', { reportId: report.id, idempotencyKey: 'g6' }).ok, true);
  assert.equal(reportsRun(ctx, { reportId: report.id, idempotencyKey: 'g0' }).error, 'permission_denied', 'nor is a deleted one');
});

test('§H-TENANT: another workspace sees, changes, runs and saves nothing of it', () => {
  const deps = freshDeps();
  // The neighbour is minted FIRST, so a dropped workspace filter would find its row.
  const other = mintWorkspace(deps, 'Nachbar AG', 'tn-b');
  const mine = mintWorkspace(deps, 'Erfunden GmbH', 'tn-a');
  const theirs = caller(deps, other.workspaceId);
  const call = caller(deps, mine.workspaceId);
  const { report } = theirs('reports_save', { name: 'Geheim', source: 'general_ledger', statement: { ...FIXED, accountId: other.accId('1020') }, idempotencyKey: 't1' });

  assert.deepEqual(call('reports_list').reports, []);
  const before = JSON.stringify(rows(deps));
  for (const [verb, input] of [
    ['reports_update', { patch: { statement: FIXED } }],
    ['reports_duplicate', {}],
    ['reports_run', {}],
    ['reports_schedule', { schedule: null }],
    ['reports_delete', {}],
  ]) {
    assert.equal(call(verb, { reportId: report.id, ...input, idempotencyKey: `t-${verb}` }).error, 'report_not_found', verb);
  }
  // An account of the neighbour is not found, exactly like one that never existed.
  const foreign = call('reports_save', { name: 'x', source: 'general_ledger', statement: { ...FIXED, accountId: other.accId('1020') }, idempotencyKey: 't2' });
  const unknown = call('reports_save', { name: 'x', source: 'general_ledger', statement: { ...FIXED, accountId: 'acc_nope' }, idempotencyKey: 't3' });
  assert.equal(foreign.error, 'not_found');
  assert.equal(unknown.error, 'not_found');
  assert.equal(JSON.stringify(rows(deps)), before);
});

test('a fiscal year that begins in July moves «last quarter» with it', () => {
  const { deps, workspaceId, call } = world();
  deps.store.db.prepare("UPDATE workspace SET fiscal_year_start = '07-01' WHERE id = ?").run(workspaceId);
  call('reports_save', { name: 'J', source: 'income_statement', statement: { period: { mode: 'moving', span: 'year', which: 'last' } }, idempotencyKey: 'f1' });
  const [report] = getAction('reports_list').run({ ...deps, clock: fixedClock('2026-12-22T09:00:00.000Z') }, { workspaceId }).reports;
  assert.deepEqual(report.open.input, { periodStart: '2025-07-01', periodEnd: '2026-06-30' });
});

test('a moving period turns with the book day in Zürich, not with UTC', () => {
  const { deps, workspaceId, call } = world();
  call('reports_save', { name: 'M', source: 'income_statement', statement: { period: { mode: 'moving', span: 'month', which: 'last' } }, idempotencyKey: 'z1' });
  // 31 December 23:30 UTC is already 1 January 00:30 in Zürich: the last month is December.
  const [report] = getAction('reports_list').run({ ...deps, clock: fixedClock('2026-12-31T23:30:00.000Z') }, { workspaceId }).reports;
  assert.deepEqual(report.open.input, { periodStart: '2026-12-01', periodEnd: '2026-12-31' });
});

test('a report row from before saved statements reads as the list it is', () => {
  const { deps, call } = world();
  const { report } = call('reports_save', { name: 'Kontakte', source: 'contacts', columns: ['name'], idempotencyKey: 'old' });
  assert.equal(rows(deps)[0].statement, null);
  assert.equal(report.kind, 'list');
  assert.equal(report.statement, null);
  assert.equal('open' in call('reports_list').reports[0], false);
});

// --- D315: nobody saves, everybody can go back -----------------------------------------------------------------------

const versionsOf = (deps, reportId) => deps.store.db.prepare('SELECT version, state, actor FROM saved_report_versions WHERE report_id = ? ORDER BY version').all(reportId);

test('every change leaves a state, a change of nothing leaves none, and an earlier one comes back as a new one', () => {
  const { deps, call } = world();
  const made = call('reports_save', { name: 'Bilanz', source: 'balance_sheet', statement: LAST_QUARTER, idempotencyKey: 'h1' });
  const reportId = made.report.id;
  assert.equal(made.version, 1);
  assert.equal(call('reports_update', { reportId, patch: { name: 'Hausbank' }, idempotencyKey: 'h2' }).version, 2);
  assert.equal(call('reports_update', { reportId, patch: { statement: FIXED }, idempotencyKey: 'h3' }).version, 3);
  assert.equal(call('reports_update', { reportId, patch: { name: 'Hausbank' }, idempotencyKey: 'h4' }).changed, false, 'nothing changed, so there is nothing to take back');
  assert.equal(call('reports_schedule', { reportId, schedule: { freq: 'monthly', at: '07:00', dayOfMonth: 5 }, recipients: ['bank@beispiel.ch'], idempotencyKey: 'h5' }).version, 4);

  const { versions } = call('reports_history', { reportId });
  assert.deepEqual(versions.map((v) => v.version), [4, 3, 2, 1]);
  assert.equal(versions[1].name, 'Hausbank');
  assert.deepEqual(versions[2].statement, LAST_QUARTER);
  assert.ok(versions.every((v) => typeof v.at === 'string' && v.actor !== null));

  const back = call('reports_restore', { reportId, version: 1, idempotencyKey: 'h6' });
  assert.equal(back.version, 5);
  assert.equal(back.report.name, 'Bilanz');
  assert.deepEqual(back.report.statement, LAST_QUARTER);
  assert.equal(back.report.schedule, null, 'the schedule goes back with the rest');
  assert.deepEqual(back.report.recipients, []);
  assert.equal(call('reports_restore', { reportId, version: 1, idempotencyKey: 'h6' }).version, 5, 'the same key goes back once');
  assert.equal(versionsOf(deps, reportId).length, 5, 'no state is lost or rewritten');
  assert.doesNotMatch(JSON.stringify(versionsOf(deps, reportId)), /Minor/);
});

test('an undo never takes away what somebody changed meanwhile', () => {
  const { call } = world();
  const reportId = call('reports_save', { name: 'A', source: 'contacts', columns: ['name'], idempotencyKey: 'u1' }).report.id;
  call('reports_update', { reportId, patch: { name: 'B' }, idempotencyKey: 'u2' });
  call('reports_update', { reportId, patch: { name: 'C' }, idempotencyKey: 'u3' });
  assert.equal(call('reports_restore', { reportId, version: 1, ifVersion: 2, idempotencyKey: 'u4' }).error, 'report_changed');
  assert.equal(call('reports_list').reports[0].name, 'C');
  assert.equal(call('reports_restore', { reportId, version: 2, ifVersion: 3, idempotencyKey: 'u5' }).report.name, 'B');
  assert.equal(call('reports_restore', { reportId, version: 99, idempotencyKey: 'u6' }).error, 'version_not_found');
  for (const version of [0.5, '1', null]) assert.equal(call('reports_restore', { reportId, version, idempotencyKey: `u7${version}` }).field, 'version');
});

test('a report from before the states existed keeps the one it was in before its first change; deleting removes them all', () => {
  const { deps, call } = world();
  const reportId = call('reports_save', { name: 'Alt', source: 'contacts', columns: ['name'], idempotencyKey: 'o1' }).report.id;
  deps.store.db.prepare('DELETE FROM saved_report_versions').run();
  assert.deepEqual(call('reports_history', { reportId }).versions.map((v) => [v.version, v.name]), [[1, 'Alt']]);
  assert.equal(call('reports_update', { reportId, patch: { name: 'Neu' }, idempotencyKey: 'o2' }).version, 2);
  assert.equal(call('reports_restore', { reportId, version: 1, ifVersion: 2, idempotencyKey: 'o3' }).report.name, 'Alt');
  assert.equal(call('reports_delete', { reportId, idempotencyKey: 'o4' }).ok, true);
  assert.equal(versionsOf(deps, reportId).length, 0);
});

test('history and way back: the rights and the tenant wall hold', () => {
  const { deps, workspaceId, call } = world();
  const reportId = call('reports_save', { name: 'ER', source: 'income_statement', statement: FIXED, idempotencyKey: 'r1' }).report.id;
  call('reports_update', { reportId, patch: { name: 'ER 2' }, idempotencyKey: 'r2' });
  const without = (cap) =>
    makeContext(deps.store, { workspaceId, actor: 'restricted', clock: deps.clock, ids: deps.ids, capabilities: { assert: (c) => ({ ok: c !== cap }) } });
  const refused = reportsRestore(without('read_books'), { reportId, version: 1, idempotencyKey: 'r3' });
  assert.equal(refused.capability, 'read_books');

  const other = mintWorkspace(deps, 'Nachbar GmbH', 'st-ws-2');
  const neighbour = caller(deps, other.workspaceId);
  assert.equal(neighbour('reports_history', { reportId }).error, 'report_not_found');
  assert.equal(neighbour('reports_restore', { reportId, version: 1, idempotencyKey: 'r4' }).error, 'report_not_found');
  assert.equal(call('reports_list').reports[0].name, 'ER 2');
});

test('a run uses what the report keeps, never what somebody looked at last; looking leaves row and history as they were', () => {
  const { deps, workspaceId, accId, call } = world();
  assert.equal(getAction('post_entry').run(deps, { workspaceId, ...manualPost(accId, 'v1', 5000) }).ok, true);
  const reportId = call('reports_save', { name: 'Bilanz', source: 'balance_sheet', statement: LAST_QUARTER, idempotencyKey: 'v2' }).report.id;
  call('reports_schedule', { reportId, schedule: { freq: 'monthly', at: '07:00', dayOfMonth: 5 }, idempotencyKey: 'v3' });
  const before = [rows(deps), versionsOf(deps, reportId)];
  const { open } = call('reports_list').reports[0];

  assert.equal(call('balance_sheet', { asOf: '2025-03-31' }).ok, true);
  assert.equal(call('export_statement', { kind: 'balance', format: 'csv', asOf: '2025-03-31' }).ok, true);
  assert.deepEqual([rows(deps), versionsOf(deps, reportId)], before);
  const run = call('reports_run', { reportId, format: 'csv', idempotencyKey: 'v4' });
  assert.equal(run.contentBase64, call('export_statement', { kind: 'balance', format: 'csv', ...open.input }).artifact.base64);
  assert.deepEqual(versionsOf(deps, reportId), before[1]);
});

test('a patch changes only the settings it names, so two people never take back each other\'s', () => {
  const { deps, call, accId } = world();
  const reportId = call('reports_save', { name: 'Bilanz', source: 'balance_sheet', statement: LAST_QUARTER, idempotencyKey: 'm1' }).report.id;
  call('reports_update', { reportId, patch: { statement: { period: FIXED.period } }, idempotencyKey: 'm2' });
  const { report } = call('reports_update', { reportId, patch: { statement: { compare: 'none' } }, idempotencyKey: 'm3' });
  assert.deepEqual(report.statement, { period: FIXED.period, compare: 'none' });
  assert.equal(call('reports_update', { reportId, patch: { statement: { balanceMinor: 1 } }, idempotencyKey: 'm4' }).error, 'invalid_input');
  assert.equal(call('reports_update', { reportId, patch: { statement: [] }, idempotencyKey: 'm5' }).error, 'invalid_input');
  // Another statement does not inherit: a Kontoblatt's account means nothing to a Bilanz.
  const ledger = call('reports_save', { name: 'Konto', source: 'general_ledger', statement: { ...FIXED, accountId: accId('1020') }, idempotencyKey: 'm6' }).report.id;
  assert.equal(call('reports_update', { reportId: ledger, patch: { source: 'balance_sheet', statement: { compare: 'none' } }, idempotencyKey: 'm7' }).error, 'invalid_input');
  assert.deepEqual(call('reports_update', { reportId: ledger, patch: { source: 'balance_sheet', statement: FIXED }, idempotencyKey: 'm8' }).report.statement, FIXED);

  // The one state of a report from before the states can be named, and going there changes nothing.
  deps.store.db.prepare('DELETE FROM saved_report_versions').run();
  assert.equal(call('reports_restore', { reportId, version: 1, idempotencyKey: 'm9' }).ok, true);
});
