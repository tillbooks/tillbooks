// A46 K1: the group view and its read wall (US-A46.44, .45, .46, .48). Every company and amount invented.
// Mutants measured red are named on each test (authored by the builder; a non-author critic reviews).
import test from 'node:test';
import assert from 'node:assert/strict';

import { SERVED_STRANGER_ACTOR } from '../../dist/core/access/index.js';
import { isProvisioned } from '../../dist/core/access/capability.js';
import { call, groupFile, makeGroup, seatPerson, grant, auditRows, groupAuditRows, journalCounts } from './fixture.mjs';
import { census } from './two-workspace.mjs';

const PERIOD = { periodStart: '2026-01-01', periodEnd: '2026-12-31' };

test('US-A46.44/.46: on five unprovisioned companies a group read needs group_grant; studio after its own group_set, the agent never', () => {
  const { deps, companies } = groupFile(5);
  // Before any group exists, the local agent and studio get nothing: no group, no grant.
  const none = call({ ...deps, actor: 'agent' }, 'group_report', { groupId: 'grp-none', ...PERIOD });
  assert.equal(none.ok, false);
  const groupId = makeGroup(deps, companies);
  const before = journalCounts(deps, companies);

  const agent = call({ ...deps, actor: 'agent' }, 'group_report', { groupId, ...PERIOD });
  assert.equal(agent.ok, false);
  assert.equal(agent.error, 'permission_denied');
  assert.equal(JSON.stringify(agent).includes('Muster'), false, 'the refusal names no company');
  // The refused call writes nothing (A24's door writes nothing for a refusal; critic K1 LOW-5): no group_audit
  // row and no audit_log row in any company.
  assert.equal(groupAuditRows(deps, groupId).filter((r) => r.outcome === 'permission_denied').length, 0);
  for (const c of companies) assert.equal(auditRows(deps, c).length, 0);

  const first = call(deps, 'group_report', { groupId, ...PERIOD });
  const second = call(deps, 'group_report', { groupId, ...PERIOD });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(first, second, 'two identical reads answer the same');
  assert.equal(first.columns.length, 5);
  assert.equal(first.hidden, 0);
  // Replay of a read is no replay: 2 x 5 audit rows, one per company per call, plus the group's own rows.
  for (const c of companies) assert.equal(auditRows(deps, c).length, 2, 'one audit_log row per company read, per call');
  assert.equal(groupAuditRows(deps, groupId).filter((r) => r.verb === 'group_report' && r.outcome === 'ok').length, 2);
  // Granting the group right provisions no company (US-A46.46 Boundary).
  for (const c of companies) assert.equal(isProvisioned(deps.store, c), false);
  // The agent is still refused: it needs its own grant row from a person.
  assert.equal(call({ ...deps, actor: 'agent' }, 'group_report', { groupId, ...PERIOD }).error, 'permission_denied');
  // The limit, asserted so nobody overclaims: the local agent still reads each company at its own door.
  for (const c of companies) assert.equal(call({ ...deps, actor: 'agent' }, 'trial_balance', { workspaceId: c, ...PERIOD }).ok, true);
  assert.deepEqual(journalCounts(deps, companies), before, 'no journal_entry count changes');
  // Mutant measured red: groupAction judging by capabilityFor instead of group_grant (the agent then reads).
});

test('US-A46.45: a member of three of five provisioned companies sees three columns and "2 hidden", no name or id of the two', () => {
  const { deps, companies } = groupFile(5);
  const groupId = makeGroup(deps, companies);
  for (let i = 0; i < 5; i += 1) {
    // Provision all five; the person is a member of the first three only.
    if (i < 3) seatPerson(deps, companies[i], 'p-anna', 'anna@muster-holding.ch', 'bookkeeper');
    else seatPerson(deps, companies[i], `p-other-${i}`, `other${i}@muster-holding.ch`, 'bookkeeper');
  }
  grant(deps, groupId, 'p-anna');
  const r = call({ ...deps, actor: 'p-anna' }, 'group_report', { groupId, ...PERIOD });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.columns.map((c) => c.company).sort(), companies.slice(0, 3).sort());
  assert.equal(r.hidden, 2);
  const text = JSON.stringify(r);
  for (const hiddenCompany of companies.slice(3)) assert.equal(text.includes(hiddenCompany), false, 'a hidden company is never named');
  for (const hiddenCompany of companies.slice(3)) assert.equal(auditRows(deps, hiddenCompany).length, 0, 'a hidden company gets no audit row');
  for (const shown of companies.slice(0, 3)) assert.equal(auditRows(deps, shown).length, 1);
});

for (const state of ['suspended', 'expired', 'no_read']) {
  test(`US-A46.45 (K1-1): a ${state} member of provisioned company C gets no C column, no C audit row, and C's own door refuses too`, () => {
    const { deps, companies } = groupFile(2);
    const groupId = makeGroup(deps, companies);
    const [A, C] = companies;
    seatPerson(deps, A, 'p-ben', 'ben@muster-holding.ch', 'bookkeeper');
    if (state === 'no_read') {
      const role = call({ ...deps, actor: 'studio' }, 'define_role', { workspaceId: C, name: 'Nur Kontakte', capabilities: ['read_master_data'], idempotencyKey: 'kz-role' });
      assert.equal(role.ok, true, JSON.stringify(role));
      seatPerson(deps, C, 'p-ben', 'ben@muster-holding.ch', role.roleId);
    } else {
      seatPerson(deps, C, 'p-ben', 'ben@muster-holding.ch', 'bookkeeper', state);
    }
    grant(deps, groupId, 'p-ben');
    const r = call({ ...deps, actor: 'p-ben' }, 'group_report', { groupId, ...PERIOD });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.columns.map((c) => c.company), [A]);
    assert.equal(r.hidden, 1);
    assert.equal(JSON.stringify(r).includes(C), false);
    assert.equal(auditRows(deps, C).length, 0);
    assert.equal(call({ ...deps, actor: 'p-ben' }, 'trial_balance', { workspaceId: C, ...PERIOD }).ok, false, "C's own door refuses the same read");
    // Mutant measured red: admitting a provisioned company by membership alone (memberFor) gives C's balances.
  });
}

test('security review: a served stranger and a served subject read nothing of an unprovisioned company through the gate', () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  for (const actor of [SERVED_STRANGER_ACTOR, 'member:served-person']) {
    grant(deps, groupId, actor);
    const r = call({ ...deps, actor, identitySource: 'served_subject' }, 'group_report', { groupId, ...PERIOD });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.columns.length, 0, `${actor} read an unprovisioned company through the group`);
    assert.equal(r.hidden, 2);
  }
  for (const c of companies) assert.equal(auditRows(deps, c).length, 0, 'nothing was read, nothing logged');
  // Mutant measured red: the gate admitting an unprovisioned company without asking capabilityFor.
});

test('US-A46.48: every company read gets its own audit row per call; get_audit_log in A shows only A\'s', () => {
  const { deps, companies } = groupFile(3);
  const groupId = makeGroup(deps, companies);
  call(deps, 'group_report', { groupId, ...PERIOD });
  call(deps, 'group_report', { groupId, ...PERIOD });
  for (const c of companies) {
    const rows = auditRows(deps, c);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.workspace_id === c && r.entity_id === groupId && r.action === 'group_read' && r.actor === 'studio'));
  }
  const log = call(deps, 'get_audit_log', { workspaceId: companies[0] });
  assert.equal(log.ok, true, JSON.stringify(log));
  const text = JSON.stringify(log);
  assert.equal(text.includes(companies[1]) || text.includes(companies[2]), false);
  // Mutant measured red: caching the answer and skipping the second audit write.
});

test('census: a group read changes only audit_log and audit_head rows of the companies the gate read', () => {
  const { deps, companies } = groupFile(3);
  const groupId = makeGroup(deps, companies);
  seatPerson(deps, companies[2], 'p-other', 'other@muster-holding.ch', 'bookkeeper'); // provisioned, studio is owner there
  grant(deps, groupId, 'p-carla');
  seatPerson(deps, companies[0], 'p-carla', 'carla@muster-holding.ch', 'bookkeeper');
  const before = census(deps.store.db, companies);
  const r = call({ ...deps, actor: 'p-carla' }, 'group_report', { groupId, ...PERIOD });
  assert.equal(r.ok, true, JSON.stringify(r));
  const after = census(deps.store.db, companies);
  const read = new Set(r.columns.map((c) => c.company));
  for (const [table, byCompany] of Object.entries(after)) {
    for (const [c, v] of Object.entries(byCompany)) {
      const changed = v.digest !== before[table][c].digest;
      const allowed = read.has(c) && (table === 'audit_log' || table === 'audit_head');
      assert.ok(!changed || allowed, `${table} changed in ${c}`);
    }
  }
  assert.ok(read.size >= 1);
});
