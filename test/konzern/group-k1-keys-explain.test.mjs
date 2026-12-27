// @ts-nocheck
// A46 K1, the landing's two defect classes (19.12.2026), proven on the group verbs themselves:
//  1. a group write spends its key on the ONE N01 path (`claimIdempotencyArgs`, keyed on the calling seat):
//     a spent key with other arguments refuses naming the field, before the group door, and writes nothing;
//     a refusal of the verb never spends the key (SR-B, US-A24.84), and keeps its `group_audit` row;
//  2. `explain_permission` asks the group door the call asks (`ActionDef.door`), so it predicts the refusal.
// Every company, person and amount is invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction, seatClaimScope } from '../../dist/api/registry.js';
import { call, groupFile, makeGroup, seatPerson, grant, groupAuditRows } from './fixture.mjs';

const keyRows = (deps, verb, key) =>
  deps.store.db.prepare('SELECT workspace_id AS scope FROM idempotency_args WHERE verb = ? AND caller_key = ?').all(verb, key);

function snapshot(deps) {
  const tables = deps.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return JSON.stringify(tables.map(({ name }) => deps.store.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()));
}

function world() {
  const { deps, companies } = groupFile(4);
  const [P, S, X, Y] = companies;
  const g = makeGroup(deps, [P, S, X], 'kz-g');
  const other = makeGroup(deps, [Y], 'kz-other');
  return { deps, P, S, X, Y, g, other };
}

test('class 1: group_set and group_member_set spend their key under the calling seat, on their act', () => {
  const w = world();
  assert.deepEqual(keyRows(w.deps, 'group_set', 'kz-g'), [{ scope: seatClaimScope('studio') }]);
  const r = call(w.deps, 'group_member_set', { groupId: w.g, companyWorkspaceId: w.X, capitalShareBp: 6000, validFrom: '2026-01-01', idempotencyKey: 'm1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(keyRows(w.deps, 'group_member_set', 'm1'), [{ scope: seatClaimScope('studio') }]);
  // The same arguments replay the first answer and write nothing.
  const before = snapshot(w.deps);
  assert.deepEqual(call(w.deps, 'group_member_set', { groupId: w.g, companyWorkspaceId: w.X, capitalShareBp: 6000, validFrom: '2026-01-01', idempotencyKey: 'm1' }), r);
  assert.equal(snapshot(w.deps), before, 'a replay wrote');
});

test('class 1: a spent key with another id refuses naming the field BEFORE the group door, and writes nothing', () => {
  const w = world();
  assert.equal(call(w.deps, 'group_member_set', { groupId: w.g, companyWorkspaceId: w.X, capitalShareBp: 6000, idempotencyKey: 'm1' }).ok, true);
  const before = snapshot(w.deps);
  const cases = [
    ['group_member_set', { groupId: 'grp-does-not-exist', companyWorkspaceId: w.X, capitalShareBp: 6000, idempotencyKey: 'm1' }, 'groupId'],
    ['group_member_set', { groupId: w.g, companyWorkspaceId: 'ws-does-not-exist', capitalShareBp: 6000, idempotencyKey: 'm1' }, 'companyWorkspaceId'],
    ['group_member_set', { groupId: w.g, companyWorkspaceId: w.X, capitalShareBp: 7000, idempotencyKey: 'm1' }, 'capitalShareBp'],
    ['group_set', { name: 'Muster Gruppe', parentCompanyId: 'ws-does-not-exist', members: [w.S, w.X], idempotencyKey: 'kz-g' }, 'parentCompanyId'],
    ['group_set', { name: 'Muster Gruppe Neu', parentCompanyId: w.P, members: [w.S, w.X], idempotencyKey: 'kz-g' }, 'name'],
  ];
  for (const [verb, input, field] of cases) {
    const r = call(w.deps, verb, input);
    assert.equal(r.error, 'idempotency_key_conflict', `${verb}.${field}: ${JSON.stringify(r)}`);
    assert.deepEqual(r.fields, [field], `${verb}.${field}`);
  }
  assert.equal(snapshot(w.deps), before, 'a refused call wrote');
});

test('class 1: the claim is the seat\'s own, so another seat\'s same key is a first call there', () => {
  const w = world();
  seatPerson(w.deps, w.S, 'p-ute', 'ute@muster-holding.ch', 'owner');
  grant(w.deps, w.g, 'p-ute', 'group.managers');
  assert.equal(call(w.deps, 'group_member_set', { groupId: w.g, companyWorkspaceId: w.X, capitalShareBp: 6000, idempotencyKey: 'shared' }).ok, true);
  const ute = call({ ...w.deps, actor: 'p-ute' }, 'group_member_set', { groupId: w.g, companyWorkspaceId: w.S, capitalShareBp: 5000, idempotencyKey: 'shared' });
  assert.equal(ute.ok, true, JSON.stringify(ute));
  assert.deepEqual(keyRows(w.deps, 'group_member_set', 'shared').map((r) => r.scope).sort(), [seatClaimScope('p-ute'), seatClaimScope('studio')].sort());
});

test('class 1: a refusal of the verb spends no key and keeps its group_audit row; the corrected call under the same key succeeds', () => {
  const w = world();
  const audits = groupAuditRows(w.deps, w.g).length;
  const refused = call(w.deps, 'group_member_set', { groupId: w.g, companyWorkspaceId: w.X, capitalShareBp: 12000, idempotencyKey: 'fix-me' });
  assert.equal(refused.error, 'share_out_of_range', JSON.stringify(refused));
  assert.deepEqual(keyRows(w.deps, 'group_member_set', 'fix-me'), [], 'the refusal spent the key');
  const rows = groupAuditRows(w.deps, w.g);
  assert.equal(rows.length, audits + 1, 'the refusal keeps its group_audit row');
  assert.equal(rows.at(-1).outcome, 'share_out_of_range');
  const fixed = call(w.deps, 'group_member_set', { groupId: w.g, companyWorkspaceId: w.X, capitalShareBp: 6000, idempotencyKey: 'fix-me' });
  assert.equal(fixed.ok, true, `the corrected call under the same key: ${JSON.stringify(fixed)}`);
  // A refused bootstrap (the judge: a member of another group) spends no key either.
  const twice = call(w.deps, 'group_set', { name: 'Muster Gruppe Drei', parentCompanyId: w.Y, idempotencyKey: 'boot' });
  assert.equal(twice.error, 'company_in_group', JSON.stringify(twice));
  assert.deepEqual(keyRows(w.deps, 'group_set', 'boot'), []);
});

/** explain_permission, by the seat `actor`, asked in `workspaceId` (the seat must be a member there). */
const explain = (deps, actor, workspaceId, verb, input) =>
  getAction('explain_permission').run({ ...deps, actor }, { workspaceId, verb, input });

test('class 2: explain_permission predicts the group door for every group verb and seat, reads included', () => {
  const w = world();
  seatPerson(w.deps, w.S, 'p-ute', 'ute@muster-holding.ch', 'owner');
  grant(w.deps, w.g, 'p-ute', 'group.view');
  grant(w.deps, w.g, 'p-ute', 'group.managers');
  seatPerson(w.deps, w.S, 'p-max', 'max@muster-holding.ch', 'owner');
  const calls = [
    ['p-ute', 'group_member_set', { groupId: w.g, companyWorkspaceId: w.S, capitalShareBp: 5000, idempotencyKey: 'x1' }],
    ['p-ute', 'group_member_set', { groupId: w.other, companyWorkspaceId: w.S, capitalShareBp: 5000, idempotencyKey: 'x2' }],
    ['p-ute', 'group_member_set', { groupId: w.g, companyWorkspaceId: 'ws-does-not-exist', idempotencyKey: 'x3' }],
    ['p-max', 'group_member_set', { groupId: w.g, companyWorkspaceId: w.S, capitalShareBp: 5000, idempotencyKey: 'x4' }],
    ['p-ute', 'group_get', { groupId: w.g }],
    ['p-ute', 'group_history', { groupId: w.other }],
    ['p-max', 'group_report', { groupId: w.g, periodStart: '2026-01-01', periodEnd: '2026-12-31' }],
    ['p-ute', 'group_set', { name: 'Muster Gruppe Vier', parentCompanyId: 'ws-does-not-exist', idempotencyKey: 'x5' }],
  ];
  const verdicts = [];
  for (const [actor, verb, input] of calls) {
    const asked = explain(w.deps, actor, w.S, verb, input);
    assert.equal(asked.ok, true, JSON.stringify(asked));
    const real = call({ ...w.deps, actor }, verb, input);
    const happened = real.ok ? 'execute' : `refuse ${real.error}`;
    const predicted = asked.verdict === 'refuse' ? `refuse ${asked.reason}` : asked.verdict;
    assert.equal(predicted, happened, `${actor} ${verb} ${JSON.stringify(input)}`);
    verdicts.push(predicted);
  }
  // The walk is real: both a pass and the door's refusal were predicted.
  assert.ok(verdicts.includes('execute') && verdicts.includes('refuse permission_denied'), verdicts.join(', '));
});
