// A46 K1: the group registry (US-A46.25 bootstrap, .26, .28, .29, .30, .31, .40). Every company invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, groupFile, makeGroup, seatPerson, grant, groupAuditRows, journalCounts } from './fixture.mjs';
import { census } from './two-workspace.mjs';

const rows = (deps, table, groupId) => deps.store.db.prepare(`SELECT * FROM ${table} WHERE group_id = ?`).all(groupId);
const set = (deps, input, actor = 'studio') => call({ ...deps, actor }, 'group_member_set', input);

test('US-A46.25 bootstrap: the agent is refused and writes nothing; a person writes exactly two grants, both its own', () => {
  const { deps, companies } = groupFile(2);
  const byAgent = call({ ...deps, actor: 'agent' }, 'group_set', { name: 'Muster Gruppe', parentCompanyId: companies[0], members: [companies[1]], idempotencyKey: 'a' });
  assert.equal(byAgent.ok, false);
  assert.equal(byAgent.error, 'human_only');
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM group_def').get().n, 0);
  const groupId = makeGroup(deps, companies);
  const grants = rows(deps, 'group_grant', groupId);
  assert.deepEqual(grants.map((g) => `${g.seat}:${g.right_name}`).sort(), ['studio:group.managers', 'studio:group.view']);
  // Replay: the same key returns the same group, writes nothing.
  assert.equal(makeGroup(deps, companies), groupId);
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM group_def').get().n, 1);
  // A company already in a group refuses company_in_group.
  const again = call(deps, 'group_set', { name: 'Zweite', parentCompanyId: companies[1], idempotencyKey: 'other' });
  assert.equal(again.error, 'company_in_group');
});

test('US-A46.25 bootstrap: a person without manage_members in one named provisioned company is refused, naming nothing', () => {
  const { deps, companies } = groupFile(2);
  seatPerson(deps, companies[1], 'p-dora', 'dora@muster-holding.ch', 'bookkeeper');
  const r = call({ ...deps, actor: 'p-dora' }, 'group_set', { name: 'Muster Gruppe', parentCompanyId: companies[0], members: [companies[1]], idempotencyKey: 'd' });
  assert.equal(r.error, 'permission_denied');
  assert.equal(JSON.stringify(r).includes(companies[1]), false);
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM group_def').get().n, 0);
});

test('US-A46.26: capital shares of one company may not sum above 100 percent; replay writes no second row', () => {
  const { deps, companies } = groupFile(3);
  const groupId = makeGroup(deps, companies);
  const [P, H, S] = companies;
  const first = set(deps, { groupId, companyWorkspaceId: S, holderCompanyId: P, capitalShareBp: 6000, validFrom: '2025-01-01', idempotencyKey: 's1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const second = set(deps, { groupId, companyWorkspaceId: S, holderCompanyId: H, capitalShareBp: 5000, validFrom: '2025-01-01', idempotencyKey: 's2' });
  assert.equal(second.error, 'share_out_of_range');
  assert.equal(set(deps, { groupId, companyWorkspaceId: S, capitalShareBp: 10001, idempotencyKey: 's3' }).error, 'share_out_of_range');
  const n = rows(deps, 'group_history', groupId).length;
  assert.deepEqual(set(deps, { groupId, companyWorkspaceId: S, holderCompanyId: P, capitalShareBp: 6000, validFrom: '2025-01-01', idempotencyKey: 's1' }), first, 'same key, same answer');
  const sameFacts = set(deps, { groupId, companyWorkspaceId: S, holderCompanyId: P, capitalShareBp: 6000, validFrom: '2025-01-01', idempotencyKey: 's1b' });
  assert.equal(sameFacts.unchanged, true);
  assert.equal(rows(deps, 'group_history', groupId).length, n, 'the natural key writes no second row');
  // Same key, other arguments: refused.
  assert.equal(set(deps, { groupId, companyWorkspaceId: S, holderCompanyId: P, capitalShareBp: 6100, validFrom: '2025-01-01', idempotencyKey: 's1' }).error, 'idempotency_key_conflict');
  // Mutant measured red: checking each share alone lets the 60 + 50 in.
});

test('US-A46.26 cross-tenant: without group.managers refused; shares live in group tables only, no company row changes', () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  grant(deps, groupId, 'p-eva', 'group.view');
  const before = census(deps.store.db, companies);
  const counts = journalCounts(deps, companies);
  assert.equal(set(deps, { groupId, companyWorkspaceId: companies[1], capitalShareBp: 7000, idempotencyKey: 'e' }, 'p-eva').error, 'permission_denied');
  assert.equal(set(deps, { groupId, companyWorkspaceId: companies[1], capitalShareBp: 7000, idempotencyKey: 'f' }).ok, true);
  assert.deepEqual(census(deps.store.db, companies), before, 'a group write changes no company row');
  assert.deepEqual(journalCounts(deps, companies), counts);
});

test('security review: group_member_set never pulls in a company the caller cannot manage, and the holder must be a member', () => {
  const { deps, companies } = groupFile(3);
  const groupId = makeGroup(deps, companies.slice(0, 2));
  const outside = companies[2];
  seatPerson(deps, outside, 'p-fritz', 'fritz@muster-holding.ch', 'bookkeeper');
  grant(deps, groupId, 'p-fritz', 'group.managers');
  const r = set(deps, { groupId, companyWorkspaceId: outside, idempotencyKey: 'x' }, 'p-fritz');
  assert.equal(r.error, 'permission_denied');
  assert.equal(rows(deps, 'group_member', groupId).length, 2, 'no member row written');
  assert.equal(rows(deps, 'group_history', groupId).filter((h) => h.company_workspace_id === outside).length, 0);
  // A holder outside the group is refused.
  assert.equal(set(deps, { groupId, companyWorkspaceId: companies[1], holderCompanyId: outside, capitalShareBp: 100, idempotencyKey: 'y' }).error, 'invalid_input');
  // The local person, seated owner there by invite_member, holds manage_members and adds it.
  assert.equal(set(deps, { groupId, companyWorkspaceId: outside, idempotencyKey: 'z' }).ok, true);
  // Mutant measured red: dropping the admission lets p-fritz pull the company in.
});

test('US-A46.28/.29: membership dates are inclusive on both ends; a reversed range refuses member_dates_invalid', () => {
  const { deps, companies } = groupFile(3);
  const groupId = makeGroup(deps, companies.slice(0, 2));
  const [, , D] = companies;
  assert.equal(set(deps, { groupId, companyWorkspaceId: D, validFrom: '2026-06-01', validTo: '2026-05-01', idempotencyKey: 'bad' }).error, 'member_dates_invalid');
  assert.equal(set(deps, { groupId, companyWorkspaceId: D, validFrom: '2026-06-01', validTo: '2026-09-30', idempotencyKey: 'd1' }).ok, true);
  const cols = (start, end) => call(deps, 'group_report', { groupId, periodStart: start, periodEnd: end }).columns.map((c) => c.company);
  assert.equal(cols('2026-05-01', '2026-05-31').includes(D), false, 'May leaves it out');
  assert.equal(cols('2026-06-01', '2026-06-01').includes(D), true, 'the day of control is the first day');
  assert.equal(cols('2026-09-30', '2026-09-30').includes(D), true, 'the last day counts');
  assert.equal(cols('2026-10-01', '2026-10-31').includes(D), false, 'October no longer includes it');
  // Mutants measured red: an exclusive start date; an exclusive end date.
});

test('US-A46.30: proportional below the statutory depth refuses; excluded is a dated row', () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  assert.equal(set(deps, { groupId, companyWorkspaceId: companies[1], method: 'proportional', idempotencyKey: 'm1' }).error, 'invalid_input');
  assert.equal(set(deps, { groupId, companyWorkspaceId: companies[1], method: 'excluded', validFrom: '2026-10-01', idempotencyKey: 'm2' }).ok, true);
  const got = call(deps, 'group_get', { groupId, asOf: '2026-10-15' });
  assert.equal(got.members.find((m) => m.companyWorkspaceId === companies[1]).method, 'excluded');
  assert.equal(call(deps, 'group_get', { groupId, asOf: '2026-09-15' }).members.find((m) => m.companyWorkspaceId === companies[1]).method, 'full');
});

test('US-A46.31: a change adds a dated row, the past row is unchanged, and a direct edit refuses append_only', () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  const S = companies[1];
  set(deps, { groupId, companyWorkspaceId: S, capitalShareBp: 7000, validFrom: '2025-01-01', idempotencyKey: 'h1' });
  const firstRows = rows(deps, 'group_history', groupId);
  set(deps, { groupId, companyWorkspaceId: S, capitalShareBp: 10000, validFrom: '2026-06-01', idempotencyKey: 'h2' });
  const after = rows(deps, 'group_history', groupId);
  assert.equal(after.length, firstRows.length + 1);
  assert.deepEqual(after.slice(0, firstRows.length), firstRows, 'the past rows are byte-equal');
  assert.equal(call(deps, 'group_get', { groupId, asOf: '2026-05-31' }).members.find((m) => m.companyWorkspaceId === S).capitalShareBp, 7000);
  assert.equal(call(deps, 'group_get', { groupId, asOf: '2026-06-01' }).members.find((m) => m.companyWorkspaceId === S).capitalShareBp, 10000);
  assert.throws(() => deps.store.db.prepare('UPDATE group_history SET capital_share_bp = 1 WHERE group_id = ?').run(groupId), /append_only/);
  assert.throws(() => deps.store.db.prepare('DELETE FROM group_audit WHERE group_id = ?').run(groupId), /append_only/);
  // Cross-group: a caller with group.view only in group 2 gets nothing of group 1.
  grant(deps, groupId, 'p-gina', 'group.view');
  const hist = call({ ...deps, actor: 'p-gina' }, 'group_history', { groupId });
  assert.equal(hist.ok, true);
  assert.equal(call({ ...deps, actor: 'p-hans' }, 'group_history', { groupId }).error, 'permission_denied');
  assert.ok(groupAuditRows(deps, groupId).some((r) => r.verb === 'group_history'), 'a read writes its group_audit row');
  // Mutant measured red: updating the existing history row (the trigger refuses, the call fails).
});

test('US-A46.40: a new company never joins a group by itself', () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  const created = call(deps, 'create_workspace', { name: 'Muster Neu AG', idempotencyKey: 'neu' });
  assert.equal(created.ok, true);
  const replay = call(deps, 'create_workspace', { name: 'Muster Neu AG', idempotencyKey: 'neu' });
  assert.equal(replay.workspaceId, created.workspaceId);
  assert.equal(rows(deps, 'group_member', groupId).length, 2);
  assert.equal(call(deps, 'group_report', { groupId, periodStart: '2026-01-01', periodEnd: '2026-12-31' }).columns.some((c) => c.company === created.workspaceId), false);
});
