// A46 K2, §3.4 and D300 (r7): `group_grant_set` (person only) and `group.agent_managers`. An agent, token or
// plugin seat holds `group.managers` only while the key reads `allow`, and only by a grant written AFTER the key last
// became `allow` (`audit_seq`): a switch back to `allow` revives no old grant (`dormantGrants`). Every company,
// person and amount is invented.
//
// Mutant proven (20.12.2026): `grantHonoured` ignoring `audit_seq` (any stored row honoured under `allow`) lets the
// agent's old grant act again after refuse, allow and turns "no silent revival" red.
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, grant, groupAuditRows } from './fixture.mjs';
import { k2World, groupKey, STUDIO, rowCount } from './k2-fixture.mjs';

const ACCOUNT = (g, key) => ({ groupId: g, number: '1140', nameDe: 'Forderungen Konzern', type: 'asset', idempotencyKey: key });
const asAgent = (deps) => ({ ...deps, actor: 'agent' });

test('§3.4: group_grant_set is person only; under refuse an agent is never given group.managers', () => {
  const w = k2World({ depth: 'view' });
  const byAgent = call(asAgent(w.deps), 'group_grant_set', { groupId: w.g, seat: 'agent', right: 'group.view', idempotencyKey: 'a' });
  assert.equal(byAgent.error, 'human_only');
  assert.equal(byAgent.reason, 'person_only');
  const before = rowCount(w.deps, 'group_grant');
  const refused = call(STUDIO(w.deps), 'group_grant_set', { groupId: w.g, seat: 'agent', right: 'group.managers', idempotencyKey: 'r' });
  assert.equal(refused.error, 'human_only');
  assert.equal(refused.reason, 'group_managers_person_only');
  assert.equal(rowCount(w.deps, 'group_grant'), before);
  // group.view to the agent is fine: it reads.
  assert.equal(call(STUDIO(w.deps), 'group_grant_set', { groupId: w.g, seat: 'agent', right: 'group.view', idempotencyKey: 'v' }).granted, true);
  assert.equal(call(asAgent(w.deps), 'group_get', { groupId: w.g }).ok, true);
});

test('§3.4: a hand-written agent managers row (no audit_seq) is never honoured, under allow either', () => {
  const w = k2World({ depth: 'view' });
  grant(w.deps, w.g, 'agent', 'group.managers');
  assert.equal(call(asAgent(w.deps), 'group_account_set', ACCOUNT(w.g, 'x1')).error, 'permission_denied');
  groupKey(w.deps, w.g, 'group.agent_managers', 'allow');
  assert.equal(call(asAgent(w.deps), 'group_account_set', ACCOUNT(w.g, 'x2')).error, 'permission_denied');
  // explain_permission asks the same door.
  const explained = call(asAgent(w.deps), 'explain_permission', { workspaceId: w.P, verb: 'group_account_set', input: ACCOUNT(w.g, 'x3') });
  assert.equal(explained.ok, true, JSON.stringify(explained));
  assert.deepEqual([explained.verdict, explained.reason], ['refuse', 'permission_denied']);
});

test('§3.4 D300: allow, grant, refuse, allow again: the old grant stays dormant and is named', () => {
  const w = k2World({ depth: 'view' });
  const opened = groupKey(w.deps, w.g, 'group.agent_managers', 'allow', 'allow-1');
  assert.deepEqual(opened.dormantGrants, []);
  assert.equal(call(STUDIO(w.deps), 'group_grant_set', { groupId: w.g, seat: 'agent', right: 'group.managers', idempotencyKey: 'gm' }).granted, true);
  const row = w.deps.store.db.prepare("SELECT audit_seq FROM group_grant WHERE group_id = ? AND seat = 'agent' AND right_name = 'group.managers'").get(w.g);
  assert.equal(row.audit_seq, groupAuditRows(w.deps, w.g).at(-1).seq, "the grant carries its own call's audit seq");
  assert.equal(call(asAgent(w.deps), 'group_account_set', ACCOUNT(w.g, 'ok-1')).ok, true, 'the fresh grant acts');
  groupKey(w.deps, w.g, 'group.agent_managers', 'refuse', 'refuse-1');
  assert.equal(call(asAgent(w.deps), 'group_account_set', ACCOUNT(w.g, 'no-1')).error, 'permission_denied');
  const reopened = groupKey(w.deps, w.g, 'group.agent_managers', 'allow', 'allow-2');
  assert.deepEqual(reopened.dormantGrants, ['agent']);
  assert.equal(call(asAgent(w.deps), 'group_account_set', ACCOUNT(w.g, 'no-2')).error, 'permission_denied', 'no silent revival');
  // A person grants it again: it acts.
  assert.equal(call(STUDIO(w.deps), 'group_grant_set', { groupId: w.g, seat: 'agent', right: 'group.managers', idempotencyKey: 'gm-2' }).granted, true);
  assert.equal(call(asAgent(w.deps), 'group_account_set', ACCOUNT(w.g, 'ok-2')).ok, true);
});

test('§3.4: revoke, replay, and a group.view grant needs the caller\'s own group.view', () => {
  const w = k2World({ depth: 'view' });
  const input = { groupId: w.g, seat: 'p-vera', right: 'group.view', idempotencyKey: 'pv' };
  const first = call(STUDIO(w.deps), 'group_grant_set', input);
  const audit = groupAuditRows(w.deps, w.g).length;
  assert.deepEqual(call(STUDIO(w.deps), 'group_grant_set', input), first);
  assert.equal(groupAuditRows(w.deps, w.g).length, audit, 'a replay writes no audit row');
  const revoked = call(STUDIO(w.deps), 'group_grant_set', { ...input, revoke: true, idempotencyKey: 'pv-r' });
  assert.deepEqual([revoked.revoked, revoked.unchanged], [true, false]);
  assert.equal(call({ ...w.deps, actor: 'p-vera' }, 'group_get', { groupId: w.g }).error, 'permission_denied');
  // A manager without group.view may not hand out group.view.
  grant(w.deps, w.g, 'p-max', 'group.managers');
  const handout = call({ ...w.deps, actor: 'p-max' }, 'group_grant_set', { groupId: w.g, seat: 'p-ida', right: 'group.view', idempotencyKey: 'pi' });
  assert.equal(handout.error, 'permission_denied');
  const bad = call(STUDIO(w.deps), 'group_grant_set', { groupId: w.g, seat: 'p-ida', right: 'group.owner', idempotencyKey: 'bad' });
  assert.equal(bad.field, 'right');
});
