// @ts-nocheck
// A46 K1, critic findings 2 to 5 (19.12.2026). Every company, person and amount invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { bindPort } from '../../dist/core/group/port.js';
import { call, groupFile, makeGroup, seatPerson, grant, groupAuditRows } from './fixture.mjs';

const set = (deps, input, actor = 'studio') => call({ ...deps, actor }, 'group_member_set', input);
const cols = (deps, groupId, start, end) => call(deps, 'group_report', { groupId, periodStart: start, periodEnd: end }).columns.map((c) => c.company);

// --- finding 2 (LOW): membership in another group is judged by date ----------------------------------------
test('finding 2: a company that left one group joins another from the next day, never on a day it is still in the first', () => {
  const { deps, companies } = groupFile(3);
  const [P1, M, P2] = companies;
  const g1 = makeGroup(deps, [P1, M], 'kz-g1');
  // Muster Handel AG leaves group 1 at the end of June 2025.
  assert.equal(set(deps, { groupId: g1, companyWorkspaceId: M, validFrom: '2020-01-01', validTo: '2025-06-30', idempotencyKey: 'left' }).ok, true);
  const g2 = makeGroup(deps, [P2], 'kz-g2');
  assert.equal(set(deps, { groupId: g2, companyWorkspaceId: M, validFrom: '2025-06-30', idempotencyKey: 'early' }).error, 'company_in_group', 'the leaving day still belongs to group 1');
  const joined = set(deps, { groupId: g2, companyWorkspaceId: M, validFrom: '2025-07-01', idempotencyKey: 'join' });
  assert.equal(joined.ok, true, JSON.stringify(joined));
  // Group 1 cannot stretch the company back over the months group 2 now holds.
  assert.equal(set(deps, { groupId: g1, companyWorkspaceId: M, validFrom: '2020-01-01', idempotencyKey: 'stretch' }).error, 'company_in_group');
  // A bootstrap naming it (from the start, open-ended) is refused too.
  assert.equal(call(deps, 'group_set', { name: 'Dritte', parentCompanyId: M, idempotencyKey: 'third' }).error, 'company_in_group');
  // Each group counts it for its own months only.
  assert.equal(cols(deps, g1, '2025-01-01', '2025-06-30').includes(M), true);
  assert.equal(cols(deps, g1, '2025-07-01', '2025-12-31').includes(M), false);
  assert.equal(cols(deps, g2, '2025-07-01', '2025-12-31').includes(M), true);
  assert.equal(cols(deps, g2, '2025-01-01', '2025-06-30').includes(M), false);
  // Mutant measured red: the undated check (any row of another group refuses), the join is refused.
});

// --- finding 3 (LOW): one field rule for group_report, group_get and group_history -------------------------
test('finding 3: a company the report hides is named by neither group_get nor group_history (id, dates, shares)', () => {
  const { deps, companies } = groupFile(3);
  const groupId = makeGroup(deps, companies);
  // The company asked first (member order) gets a share, then the reader is suspended there.
  const [hiddenCompany, ...shown] = bindPort(deps.store).memberRows(groupId).map((m) => m.companyWorkspaceId);
  assert.equal(set(deps, { groupId, companyWorkspaceId: hiddenCompany, capitalShareBp: 7300, validFrom: '2025-01-01', idempotencyKey: 'share' }).ok, true);
  for (const c of shown) seatPerson(deps, c, 'p-ivo', 'ivo@muster-holding.ch', 'bookkeeper', 'active', `${c}-ivo`);
  seatPerson(deps, hiddenCompany, 'p-ivo', 'ivo@muster-holding.ch', 'bookkeeper', 'suspended', `${hiddenCompany}-ivo`);
  grant(deps, groupId, 'p-ivo');
  const ivo = { ...deps, actor: 'p-ivo' };
  const report = call(ivo, 'group_report', { groupId, periodStart: '2026-01-01', periodEnd: '2026-12-31' });
  const got = call(ivo, 'group_get', { groupId, asOf: '2026-03-31' });
  const history = call(ivo, 'group_history', { groupId });
  for (const r of [report, got, history]) {
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.hidden, 1);
    const text = JSON.stringify(r);
    assert.equal(text.includes(hiddenCompany), false, `a hidden company is named: ${text.slice(0, 200)}`);
    assert.equal(text.includes('7300'), false, "a hidden company's share is shown");
  }
  // The same companies in all three answers.
  assert.deepEqual(got.members.map((m) => m.companyWorkspaceId).sort(), report.columns.map((c) => c.company).sort());
  assert.deepEqual([...new Set(history.rows.map((r) => r.companyWorkspaceId))].sort(), [...shown].sort());
  // A shown company held by the hidden one reads its holder as null.
  if (hiddenCompany === companies[0]) {
    assert.equal(got.group.parentCompanyId, null);
    assert.ok(history.rows.every((r) => r.holderCompanyId === null));
  }
  // The full reader still sees everything; reading names writes no audit_log row in any company.
  const full = call(deps, 'group_get', { groupId, asOf: '2026-03-31' });
  assert.equal(full.hidden, 0);
  assert.equal(full.members.length, 3);
  for (const c of companies) {
    assert.equal(deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'group'").get(c).n, shown.includes(c) ? 1 : 0, 'only the report wrote audit rows');
  }
  // Mutants measured red: group_get or group_history without the rule (the suspended company and 7300 appear);
  // the gate skipping the door for the first company (the report then shows it).
});

// --- finding 4 (LOW): the idempotency key is scoped to the caller ------------------------------------------
test('finding 4: two callers sending the same bootstrap key and arguments never share the answer', () => {
  const { deps, companies } = groupFile(2);
  const args = { name: 'Muster Gruppe', parentCompanyId: companies[0], members: [companies[1]], idempotencyKey: 'same-key' };
  const first = call(deps, 'group_set', args);
  assert.equal(first.ok, true, JSON.stringify(first));
  // A second local person seat (it holds manage_members on these unprovisioned companies, as studio does).
  const second = call({ ...deps, actor: 'p-lea' }, 'group_set', args);
  assert.notEqual(second.groupId, first.groupId, "the second caller got the first caller's group");
  assert.equal(second.error, 'company_in_group');
  assert.equal(bindPort(deps.store).hasGrant(first.groupId, 'p-lea', 'group.view'), false);
  // The first caller's own replay still answers its group.
  assert.deepEqual(call(deps, 'group_set', args), first);
  // Mutant measured red: the key looked up as sent (unscoped), the second caller is handed first.groupId.
});

test('finding 4: two managers sending the same group_member_set key do not share the stored answer', () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  grant(deps, groupId, 'p-max', 'group.managers');
  const input = { groupId, companyWorkspaceId: companies[1], capitalShareBp: 6600, validFrom: '2025-01-01', idempotencyKey: 'mgr-key' };
  const first = set(deps, input);
  assert.equal(first.unchanged, false);
  // p-max's call is its own: the natural key finds the same facts (unchanged), never studio's stored answer.
  const second = set(deps, input, 'p-max');
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.unchanged, true);
  // Mutant measured red: an unscoped key replays studio's answer (unchanged false) to p-max.
});

// --- finding 5 (LOW): no existence oracle, no audit rows for door refusals ----------------------------------
test('finding 5: an unknown group and an ungranted one answer the same, and a door refusal writes no group_audit row', () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  const stranger = { ...deps, actor: 'p-nora' };
  const auditBefore = groupAuditRows(deps, groupId).length;
  const totalBefore = deps.store.db.prepare('SELECT COUNT(*) AS n FROM group_audit').get().n;
  const asks = [
    ['group_get', {}],
    ['group_history', {}],
    ['group_report', { periodStart: '2026-01-01', periodEnd: '2026-12-31' }],
    ['group_member_set', { companyWorkspaceId: companies[1], capitalShareBp: 100, idempotencyKey: 'n' }],
  ];
  for (const [verb, extra] of asks) {
    const known = call(stranger, verb, { groupId, ...extra });
    const unknown = call(stranger, verb, { groupId: 'grp-does-not-exist', ...extra });
    assert.equal(known.error, 'permission_denied', `${verb}: ${JSON.stringify(known)}`);
    assert.deepEqual(unknown, known, `${verb}: an unknown group answers differently from a known one`);
    // The granted owner asking an unknown group gets the same answer too.
    assert.deepEqual(call(deps, verb, { groupId: 'grp-does-not-exist', ...extra }), known);
  }
  for (let i = 0; i < 5; i += 1) call(stranger, 'group_report', { groupId, periodStart: '2026-01-01', periodEnd: '2026-12-31' });
  assert.equal(groupAuditRows(deps, groupId).length, auditBefore, 'a refused call grew the group chain');
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM group_audit').get().n, totalBefore);
  // A grantee's call the verb itself refuses still writes its row with the outcome.
  assert.equal(set(deps, { groupId, companyWorkspaceId: companies[1], capitalShareBp: 10001, idempotencyKey: 'big' }).error, 'share_out_of_range');
  assert.equal(groupAuditRows(deps, groupId).at(-1).outcome, 'share_out_of_range');
  // Mutants measured red: not_found for an unknown group; the refusal writing its group_audit row.
});

// --- security review (same class as 3 and 5): group_member_set changes only what the caller may manage and see --
const membersOnlyRole = (deps, company) => {
  const role = call({ ...deps, actor: 'studio' }, 'define_role', { workspaceId: company, name: 'Nur Mitglieder', capabilities: ['manage_members'], idempotencyKey: `kz-role-${company}` });
  assert.equal(role.ok, true, JSON.stringify(role));
  return role.roleId;
};
const historyCount = (deps, groupId) => deps.store.db.prepare('SELECT COUNT(*) AS n FROM group_history WHERE group_id = ?').get(groupId).n;

test('security review: a change to an EXISTING member needs manage_members in that company, not only a join', () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  const [, S] = companies;
  // p-otto reads S (bookkeeper: read_books) but may not manage its members; group.managers alone.
  seatPerson(deps, S, 'p-otto', 'otto@muster-holding.ch', 'bookkeeper');
  grant(deps, groupId, 'p-otto', 'group.managers');
  const n = historyCount(deps, groupId);
  const r = set(deps, { groupId, companyWorkspaceId: S, capitalShareBp: 5100, validFrom: '2025-01-01', validTo: '2025-12-31', idempotencyKey: 'otto' }, 'p-otto');
  assert.equal(r.error, 'permission_denied', JSON.stringify(r));
  assert.equal(historyCount(deps, groupId), n, 'no dated row written');
  // The person who manages S changes it.
  assert.equal(set(deps, { groupId, companyWorkspaceId: S, capitalShareBp: 5100, validFrom: '2025-01-01', idempotencyKey: 'studio' }).ok, true);
  // Mutant measured red: admission asked for a join only (p-otto's share and dates land).
});

test('security review: a company or holder the group read hides refuses permission_denied, the same as an unknown company', () => {
  const { deps, companies } = groupFile(3);
  const groupId = makeGroup(deps, companies);
  const [, S, X] = companies;
  // p-ute may manage S's members but not read its books: group_report would hide S from it.
  seatPerson(deps, S, 'p-ute', 'ute@muster-holding.ch', membersOnlyRole(deps, S));
  grant(deps, groupId, 'p-ute', 'group.managers');
  const ute = (input) => set(deps, { groupId, validFrom: '2025-01-01', ...input }, 'p-ute');
  const unknown = ute({ companyWorkspaceId: 'ws-does-not-exist', capitalShareBp: 100, idempotencyKey: 'u0' });
  assert.equal(unknown.error, 'permission_denied');
  const n = historyCount(deps, groupId);
  assert.deepEqual(ute({ companyWorkspaceId: S, capitalShareBp: 100, idempotencyKey: 'u1' }), unknown, 'a hidden company');
  // X is unprovisioned (p-ute, a local seat, manages and reads it), but the holder S is hidden.
  assert.deepEqual(ute({ companyWorkspaceId: X, holderCompanyId: S, capitalShareBp: 100, idempotencyKey: 'u2' }), unknown, 'a hidden holder');
  assert.equal(historyCount(deps, groupId), n);
  // Mutant measured red: dropping the naming check lets p-ute write S's share.
});

test('security review: no refusal or no-op answer echoes a sum or a stored row of a company the caller may not see', () => {
  const { deps, companies } = groupFile(3);
  const groupId = makeGroup(deps, companies);
  const [P, H, S] = companies;
  assert.equal(set(deps, { groupId, companyWorkspaceId: S, holderCompanyId: H, capitalShareBp: 6700, validFrom: '2025-01-01', idempotencyKey: 'h' }).ok, true);
  const over = set(deps, { groupId, companyWorkspaceId: S, holderCompanyId: P, capitalShareBp: 4000, validFrom: '2025-01-01', idempotencyKey: 'p' });
  assert.equal(over.error, 'share_out_of_range');
  assert.equal('sumBp' in over, false, 'the refusal carries the sum of other holders');
  assert.equal(JSON.stringify(over).includes('6700') || JSON.stringify(over).includes('10700'), false);
  // p-ute may manage S but not see it: repeating S's stored facts is refused, never answered unchanged with the row.
  seatPerson(deps, S, 'p-ute', 'ute@muster-holding.ch', membersOnlyRole(deps, S));
  grant(deps, groupId, 'p-ute', 'group.managers');
  const again = set(deps, { groupId, companyWorkspaceId: S, holderCompanyId: H, capitalShareBp: 6700, validFrom: '2025-01-01', idempotencyKey: 'ute' }, 'p-ute');
  assert.equal(again.error, 'permission_denied');
  assert.equal(JSON.stringify(again).includes('6700'), false);
});

test('sweep: group_set asks the rights first, so an unknown member id and a company the caller may not manage answer the same', () => {
  const { deps, companies } = groupFile(2);
  // p-dora is a bookkeeper in the provisioned second company: no manage_members there.
  seatPerson(deps, companies[1], 'p-dora', 'dora@muster-holding.ch', 'bookkeeper');
  const dora = { ...deps, actor: 'p-dora' };
  const auditBefore = deps.store.db.prepare('SELECT COUNT(*) AS n FROM group_audit').get().n;
  const logBefore = deps.store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n;
  const hidden = call(dora, 'group_set', { name: 'Muster Gruppe', parentCompanyId: companies[0], members: [companies[1]], idempotencyKey: 'h' });
  const unknown = call(dora, 'group_set', { name: 'Muster Gruppe', parentCompanyId: companies[0], members: ['ws-does-not-exist'], idempotencyKey: 'u' });
  assert.equal(hidden.error, 'permission_denied', JSON.stringify(hidden));
  assert.deepEqual(unknown, hidden, 'an unknown company id answers differently from one the caller may not manage');
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM group_def').get().n, 0);
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM group_audit').get().n, auditBefore, 'a refused bootstrap wrote a group_audit row');
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n, logBefore, 'a refused bootstrap wrote an audit_log row');
  // Mutant measured red: the existence check before the rights check, answering not_found.
});
