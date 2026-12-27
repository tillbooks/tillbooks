// @ts-nocheck
// A46 K1, critic r3 LOW 1 (19.12.2026): `group_set` dates its members from an optional
// `validFrom` (empty: from the start of the group's books, US-A46.28 Empty, so D278 holds), and
// `group_member_set` ends any membership, the parent's own row included, so a company that left group 1
// founds or joins group 2 from the next day.
// Every company, person and amount is invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, groupFile, makeGroup } from './fixture.mjs';

const set = (deps, input, actor = 'studio') => call({ ...deps, actor }, 'group_member_set', input);
const found = (deps, input) => call({ ...deps, actor: 'studio' }, 'group_set', { name: 'Muster Gruppe Zwei', ...input });
const memberOn = (deps, groupId, company, asOf) => call(deps, 'group_get', { groupId, asOf }).members.find((m) => m.companyWorkspaceId === company);

// --- LOW 1 ---------------------------------------------------------------------------------------------------
test('LOW 1: the parent of group 1 ends its own row once nothing depends on it, and founds group 2 from the next day, never earlier', () => {
  const { deps, companies } = groupFile(3);
  const [P, M, N] = companies;
  const g1 = makeGroup(deps, [P, M], 'kz-g1');
  // Critic K1 r4 (19.12.2026): the parent may not end its own row while a row it holds runs on. M, held by P,
  // stays open, so ending P alone would leave group 1 as M without a parent from 01.07.2025: refused, nothing
  // written (`validateGroupHistory`, invariants 1 and 2).
  const tooEarly = set(deps, { groupId: g1, companyWorkspaceId: P, validTo: '2025-06-30', idempotencyKey: 'p-end-early' });
  assert.deepEqual(tooEarly, { ok: false, error: 'invalid_input', field: 'holderCompanyId' });
  assert.equal(memberOn(deps, g1, P, '2025-07-01').member, true, 'the refused end wrote nothing');
  // M's row ends first; then the parent's own row (holder: itself, the default) ends on the same day.
  assert.equal(set(deps, { groupId: g1, companyWorkspaceId: M, validTo: '2025-06-30', idempotencyKey: 'm-end' }).ok, true);
  const ended = set(deps, { groupId: g1, companyWorkspaceId: P, validTo: '2025-06-30', idempotencyKey: 'p-end' });
  assert.equal(ended.ok, true, JSON.stringify(ended));
  // Nothing depends on P in group 1 after 30.06.2025: group 1 is empty for H2 2025, never M alone.
  assert.deepEqual(call(deps, 'group_report', { groupId: g1, periodStart: '2025-07-01', periodEnd: '2025-12-31' }).columns, []);
  assert.equal(memberOn(deps, g1, P, '2025-06-30').member, true, 'the last day counts');
  assert.equal(memberOn(deps, g1, P, '2025-07-01').member, false);
  // From the start (empty validFrom, today's default) and on the leaving day: still in group 1.
  assert.equal(found(deps, { parentCompanyId: P, members: [N], idempotencyKey: 'g2-start' }).error, 'company_in_group');
  assert.equal(found(deps, { parentCompanyId: P, members: [N], validFrom: '2025-06-30', idempotencyKey: 'g2-early' }).error, 'company_in_group');
  const g2 = found(deps, { parentCompanyId: P, members: [N], validFrom: '2025-07-01', idempotencyKey: 'g2' });
  assert.equal(g2.ok, true, JSON.stringify(g2));
  const rows = call(deps, 'group_history', { groupId: g2.groupId }).rows;
  assert.deepEqual(rows.map((r) => r.validFrom), ['2025-07-01', '2025-07-01'], 'every bootstrap row starts on validFrom');
  assert.equal(memberOn(deps, g2.groupId, P, '2025-06-30').member, false);
  assert.equal(memberOn(deps, g2.groupId, P, '2025-07-01').member, true);
  assert.equal(memberOn(deps, g2.groupId, P, '2025-07-01').validFrom, '2025-07-01');
});

test('LOW 1: a member that left group 1 joins group 2 from the next day by group_set and by group_member_set', () => {
  const { deps, companies } = groupFile(4);
  const [P1, M, P2, P3] = companies;
  const g1 = makeGroup(deps, [P1, M], 'kz-g1');
  assert.equal(set(deps, { groupId: g1, companyWorkspaceId: M, validTo: '2025-06-30', idempotencyKey: 'm-end' }).ok, true);
  // A listed member of a new group, from the next day.
  assert.equal(found(deps, { parentCompanyId: P2, members: [M], validFrom: '2025-06-30', idempotencyKey: 'early' }).error, 'company_in_group');
  const g2 = found(deps, { parentCompanyId: P2, members: [M], validFrom: '2025-07-01', idempotencyKey: 'g2' });
  assert.equal(g2.ok, true, JSON.stringify(g2));
  // It leaves group 2 at the end of 2025 and joins a third group by group_member_set from 01.01.2026.
  assert.equal(set(deps, { groupId: g2.groupId, companyWorkspaceId: M, validFrom: '2025-07-01', validTo: '2025-12-31', idempotencyKey: 'm-end2' }).ok, true);
  const g3 = makeGroup(deps, [P3], 'kz-g3');
  assert.equal(set(deps, { groupId: g3, companyWorkspaceId: M, validFrom: '2025-12-31', idempotencyKey: 'j0' }).error, 'company_in_group');
  assert.equal(set(deps, { groupId: g3, companyWorkspaceId: M, validFrom: '2026-01-01', idempotencyKey: 'j1' }).ok, true);
});

test('LOW 1: a member added by mistake leaves on the first day and founds its own group from the next', () => {
  const { deps, companies } = groupFile(2);
  const [P, X] = companies;
  const g1 = makeGroup(deps, [P, X], 'kz-g1');
  assert.equal(set(deps, { groupId: g1, companyWorkspaceId: X, validTo: '0001-01-01', idempotencyKey: 'x-out' }).ok, true);
  assert.equal(memberOn(deps, g1, X, '2026-01-01').member, false);
  const own = found(deps, { parentCompanyId: X, validFrom: '0001-01-02', idempotencyKey: 'own' });
  assert.equal(own.ok, true, JSON.stringify(own));
});

test('LOW 1: group_set without validFrom keeps today (from the start); a malformed validFrom is invalid_input', () => {
  const { deps, companies } = groupFile(2);
  const g = makeGroup(deps, companies, 'kz-g');
  assert.ok(call(deps, 'group_history', { groupId: g }).rows.every((r) => r.validFrom === null), 'empty validFrom is from the start');
  const { deps: d2, companies: c2 } = groupFile(1);
  const bad = found(d2, { parentCompanyId: c2[0], validFrom: '01.07.2025', idempotencyKey: 'bad' });
  assert.deepEqual(bad, { ok: false, error: 'invalid_input', field: 'validFrom' });
});
