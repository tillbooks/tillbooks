// A46 (§3.3 (a)): the two-workspace INVARIANT harness, proved to bite, then run over the K1 group verbs.
// Later slices (K3 outbox, K4) run their verbs through the same `changesBy`.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { call, groupFile, makeGroup } from './fixture.mjs';
import { censusPlan, snapshot, changesBy } from './two-workspace.mjs';

test('harness: the plan is introspected, covers workspace, journal_line through its entry, and leaves no reference unpartitioned', () => {
  const { deps } = groupFile(1);
  const { plan, unpartitioned } = censusPlan(deps.store.db);
  const by = new Map(plan.map((p) => [p.table, p]));
  assert.equal(by.get('workspace').kind, 'workspace');
  assert.equal(by.get('journal_entry').kind, 'column');
  assert.equal(by.get('journal_line').kind, 'child');
  assert.ok(by.get('journal_line').parents.some((p) => p.parent === 'journal_entry'));
  assert.equal(by.get('audit_log').kind, 'column');
  assert.ok(plan.length > 100, `the census covers the company tables (${plan.length})`);
  assert.deepEqual(unpartitioned, []);
});

test('harness bites: a write forged into the OTHER company (a spread of the seat) shows as its rows, journal_line included', () => {
  const { deps, companies } = groupFile(2);
  const [S, R] = companies;
  const acc = (ws, n) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ws, n).id;
  // The mutant shape of §3.3 (a): code acting "in S" that hands the partner's id to a writer.
  const seat = { workspaceId: S };
  const forged = { ...seat, workspaceId: R };
  const { changes } = changesBy(deps, [R], () =>
    call(deps, 'post_entry', {
      workspaceId: forged.workspaceId,
      date: '2026-04-01',
      description: 'Verrechnung',
      source: 'manual',
      idempotencyKey: 'forge',
      lines: [
        { account: acc(R, '6500'), debit: 100 },
        { account: acc(R, '1000'), credit: 100 },
      ],
    }),
  );
  const tables = new Set(changes.map((c) => c.table));
  assert.ok(tables.has('journal_entry'));
  assert.ok(tables.has('journal_line'), 'a child table without its own workspace column is read through its parent');
});

test('harness bites: one column of the other company\'s workspace row changed is a change', () => {
  const { deps, companies } = groupFile(2);
  const { changes } = changesBy(deps, [companies[1]], () => deps.store.db.prepare("UPDATE workspace SET base_currency = 'EUR' WHERE id = ?").run(companies[1]));
  assert.deepEqual(changes.map((c) => c.table), ['workspace']);
});

test('harness bites: a table referencing workspace(id) through an undeclared column is red; ic_outbox.to_workspace alone is exempt', () => {
  const store = new SqliteStore();
  store.db.exec('CREATE TABLE t_owner (id TEXT PRIMARY KEY, owner_ws TEXT REFERENCES workspace(id))');
  assert.throws(() => snapshot(store.db, []), /unpartitioned workspace reference: t_owner\.owner_ws/);
  const second = new SqliteStore();
  assert.ok(second.db.prepare('PRAGMA foreign_key_list(ic_outbox)').all().some((f) => f.from === 'to_workspace' && f.table === 'workspace'));
  assert.doesNotThrow(() => snapshot(second.db, []));
  second.db.exec('CREATE TABLE t_two (id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspace(id), to_ws TEXT REFERENCES workspace(id))');
  assert.throws(() => snapshot(second.db, []), /t_two\.to_ws/);
});

test('K1 verbs through the harness: group_set and group_member_set change no company row; group_report only the audit rows of what it read', () => {
  const { deps, companies } = groupFile(3);
  let groupId;
  const created = changesBy(deps, companies, () => (groupId = makeGroup(deps, companies.slice(0, 2))));
  assert.deepEqual(created.changes, []);
  const member = changesBy(deps, companies, () => call(deps, 'group_member_set', { groupId, companyWorkspaceId: companies[2], capitalShareBp: 5100, idempotencyKey: 'tw-m' }));
  assert.equal(member.result.ok, true, JSON.stringify(member.result));
  assert.deepEqual(member.changes, []);
  const replay = changesBy(deps, companies, () => call(deps, 'group_member_set', { groupId, companyWorkspaceId: companies[2], capitalShareBp: 5100, idempotencyKey: 'tw-m2' }));
  assert.deepEqual(replay.changes, []);
  const report = changesBy(deps, companies, () => call(deps, 'group_report', { groupId, periodStart: '2026-01-01', periodEnd: '2026-12-31' }));
  assert.equal(report.result.ok, true);
  const read = new Set(report.result.columns.map((c) => c.company));
  assert.equal(read.size, 3);
  for (const c of report.changes) {
    assert.ok(['audit_log', 'audit_head'].includes(c.table) && read.has(c.company), `${c.table} changed in ${c.company}`);
  }
  assert.equal(report.changes.filter((c) => c.table === 'audit_log').length, 3);
});
