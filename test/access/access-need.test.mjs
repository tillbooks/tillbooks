/**
 * A24 US-A24.89 (the owner's pick of 23.12.2026, view C «Fragen»): a need in rights, answered with ways there, and the way
 * a new role reaches one person in the same act. Through the same `action.run` the transports call.
 *
 * What must BITE: the plan writes nothing; carrying out a proposal leaves exactly what it said, for exactly the people it
 * said; it never proposes the owner role and says beforehand what the judge refuses; a refused gift leaves no role behind;
 * an agent never gives a role by copying it; nothing crosses into another workspace. Invented names only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { CAPABILITY_IDS, rightsAfterNeed } from '../../dist/core/access/index.js';
import { placeOfRight } from '../../dist/core/access/areaWords.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);
const ok = (r, why = '') => {
  assert.equal(r.ok, true, `${why} ${JSON.stringify(r)}`);
  return r;
};
const sorted = (xs) => [...xs].sort();
function served(deps, subject) {
  const id = resolveServedActor(deps.store, subject);
  return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}
let n = 0;
function book(roles, people) {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const run = (name, input = {}, who = deps) => call(who, name, { workspaceId, ...input });
  const role = {};
  for (const [name, capabilities] of Object.entries(roles)) role[name] = ok(run('define_role', { name, capabilities, idempotencyKey: `r-${++n}` })).roleId;
  const ids = {};
  for (const [name, r] of Object.entries(people)) {
    const inv = ok(run('invite_member', { email: `${name}@muster.example`, role: role[r] ?? r, idempotencyKey: `i-${++n}` }));
    ok(call(served(deps, `${name}@muster.example`), 'accept_invite', { token: inv.token }));
    ids[name] = inv.memberId;
  }
  const held = (name) => {
    const m = deps.store.db.prepare('SELECT role FROM workspace_member WHERE id = ?').get(ids[name]);
    return ok(run('list_roles')).roles.find((x) => x.id === m.role).capabilities;
  };
  const rows = () => JSON.stringify(['role_def', 'workspace_member', 'role_action_right', 'audit_log'].map((t) => deps.store.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
  return { deps, workspaceId, run, role, ids, held, rows, as: (name) => served(deps, `${name}@muster.example`), agent: { ...deps, actor: 'agent' } };
}
const by = (r, kind) => r.proposals.find((p) => p.kind === kind);

const tryIt = (b, p, who) => b.run(p.action, { ...p.input, ...(p.action === 'copy_role' ? { name: 'Mehr', idempotencyKey: `m-${++n}` } : {}) }, who);

const SALES = ['read_sales', 'read_master_data', 'pay'];

test('the plan writes nothing, and a proposal carried out leaves exactly what it said', () => {
  for (const kind of ['change', 'new_role']) {
    const b = book({ Verkauf: SALES }, { anna: 'Verkauf', beat: 'Verkauf' });
    const before = b.rows();
    const r = ok(b.run('plan_access_need', { memberId: b.ids.anna, may: ['issue'], mayNot: ['pay'] }));
    assert.equal(b.rows(), before, 'a read');
    assert.equal(r.met, false);
    assert.deepEqual(r.today, [{ capability: 'issue', holds: false }, { capability: 'pay', holds: true }]);
    assert.deepEqual(r.proposals.map((p) => [p.kind, p.people]), [['new_role', 1], ['change', 2]], 'one person before two');
    const p = by(r, kind);
    assert.deepEqual([p.give, p.take], [['issue'], ['pay']]);
    const had = b.held('anna');
    ok(b.run(p.action, { ...p.input, ...(p.action === 'copy_role' ? { name: 'Verkauf ohne Zahlung', idempotencyKey: `k-${++n}` } : {}) }));
    const expected = sorted([...had.filter((c) => !p.take.includes(c)), ...p.give]);
    assert.deepEqual(sorted(b.held('anna')), expected);
    assert.deepEqual(sorted(b.held('beat')), kind === 'change' ? expected : sorted(SALES), `${kind}: the other person`);
    const again = ok(b.run('plan_access_need', { memberId: b.ids.anna, may: ['issue'], mayNot: ['pay'] }));
    assert.deepEqual([again.met, again.proposals], [true, []]);
  }
});

test('another role is proposed only where it gives nothing beyond the need, and never the owner role', () => {
  const b = book({ Lager: ['read_master_data'], Rechnung: ['read_sales', 'issue', 'read_master_data'], Chef: CAPABILITY_IDS.filter((c) => c !== 'pay') }, { anna: 'Lager', beat: 'Lager' });
  const p = by(ok(b.run('plan_access_need', { memberId: b.ids.anna, may: ['issue'] })), 'role');
  assert.equal(p.roleId, b.role.Rechnung);
  assert.deepEqual([p.action, p.input], ['set_role', { memberId: b.ids.anna, role: b.role.Rechnung, expectedRole: b.role.Lager }]);
  assert.deepEqual([sorted(p.give), p.take], [['issue', 'read_sales'], []]);
  assert.deepEqual(p.areas, [{ area: 'verkauf', from: 'kein', to: 'teilweise' }, { area: 'zahlungen', from: 'kein', to: 'lesen' }], 'the area that borrows the reading too');
  const all = ok(b.run('plan_access_need', { memberId: b.ids.anna, may: CAPABILITY_IDS.slice() }));
  assert.equal(all.proposals.some((x) => x.roleId === 'owner' || x.input.role === 'owner'), false);
});

test('for every right: the need holds afterwards, a right brings its reading, a lost reading closes the area, and nothing else moves', () => {
  for (const start of [[], CAPABILITY_IDS]) {
    for (const right of CAPABILITY_IDS) {
      const held = new Set(start);
      const given = rightsAfterNeed(held, [right], []);
      assert.ok(given.has(right));
      const added = [...given].filter((c) => !held.has(c) && c !== right);
      assert.ok(added.every((c) => placeOfRight(c).step === 'lesen'), `${right}: only readings come along: ${added}`);
      const taken = rightsAfterNeed(held, [], [right]);
      assert.equal(taken.has(right), false);
      const lost = [...held].filter((c) => !taken.has(c) && c !== right);
      assert.ok(lost.every((c) => placeOfRight(c).area === placeOfRight(right).area && placeOfRight(right).step === 'lesen'), `${right}: ${lost}`);
      assert.equal([...taken].every((c) => held.has(c)), true, 'withdrawing gives nothing');
    }
  }
});

test('a need that excludes itself is refused, and so is a wrong name', () => {
  const b = book({ Lager: ['read_master_data'] }, { anna: 'Lager' });
  const plan = (input) => b.run('plan_access_need', { memberId: b.ids.anna, ...input });
  assert.equal(plan({ may: ['pay'], mayNot: ['pay'] }).error, 'need_contradicts_itself');
  assert.equal(plan({ may: ['issue'], mayNot: ['read_sales'] }).error, 'need_contradicts_itself');
  assert.equal(plan({}).error, 'invalid_input');
  assert.equal(plan({ may: ['fly'] }).error, 'unknown_capability');
  assert.equal(b.run('plan_access_need', { memberId: 'member_x', may: ['pay'] }).error, 'member_not_found');
});

test('it says beforehand what the judge refuses: the last owner, the own role, rights beyond the own', () => {
  const b = book({ Leitung: ['manage_members', 'read_members', 'read_sales'], Lager: ['read_master_data', 'read_sales'] }, { mara: 'Leitung', anna: 'Lager' });
  const owner = ok(b.run('list_members')).members.find((m) => m.role === 'owner' && m.actorId === 'studio') ?? ok(b.run('list_members')).members.find((m) => m.role === 'owner');
  const mara = b.as('mara');
  const forHerself = ok(b.run('plan_access_need', { memberId: b.ids.mara, may: ['pay'] }, mara));
  assert.ok(forHerself.proposals.length > 0 && forHerself.proposals.every((p) => p.refused !== undefined), JSON.stringify(forHerself.proposals));
  // The owner took «pay» from anna; a manager does not give it back, by no way.
  ok(b.run('set_role_area', { roleId: b.role.Lager, rights: { give: ['pay'] } }));
  ok(b.run('set_role_area', { roleId: b.role.Lager, rights: { take: ['pay'] } }));
  const bound = ok(b.run('plan_access_need', { memberId: b.ids.anna, may: ['pay'] }, mara));
  assert.ok(bound.proposals.some((p) => p.refused === 'owner_only'), JSON.stringify(bound.proposals));
  for (const p of bound.proposals) assert.equal(p.refused === undefined, tryIt(b, p, mara).ok, `${p.kind}: said ${p.refused}`);
  ok(b.run('settings_set', { key: 'access.grant_ceiling', value: 'own_rights', idempotencyKey: `s-${++n}` }));
  const beyond = ok(b.run('plan_access_need', { memberId: b.ids.anna, may: ['issue'] }, mara));
  assert.ok(beyond.proposals.every((p) => p.refused !== undefined), JSON.stringify(beyond.proposals));
  for (const p of [...forHerself.proposals, ...beyond.proposals]) {
    const before = b.rows();
    const r = tryIt(b, p, mara);
    assert.equal(r.ok, false, `${p.kind} ${p.refused}`);
    assert.equal(b.rows(), before, 'a refusal leaves nothing, no role without its person either');
  }
  assert.ok(owner !== undefined);
  assert.equal(b.run('plan_access_need', { memberId: b.ids.anna, may: ['pay'] }, b.as('anna')).error, 'permission_denied');
});

test('a new role for one person is one act: the copy keeps the blocks, replays once, and its answer takes it back', () => {
  const b = book({ Einkauf: ['read_master_data', 'manage_master_data', 'read_books', 'post'] }, { anna: 'Einkauf', beat: 'Einkauf' });
  ok(b.run('settings_set', { key: 'access.action_rights', value: 'on', idempotencyKey: `s-${++n}` }));
  ok(b.run('set_role_action_rights', { roleId: b.role.Einkauf, blocked: ['po_send'] }));
  const p = by(ok(b.run('plan_access_need', { memberId: b.ids.anna, mayNot: ['post'] })), 'new_role');
  const input = { ...p.input, name: 'Einkauf ohne Buchen', idempotencyKey: 'once' };
  const made = ok(b.run('copy_role', input));
  const after = b.rows();
  assert.deepEqual(ok(b.run('copy_role', input)), made);
  assert.equal(b.rows(), after, 'the same call again adds no row');
  assert.deepEqual(ok(b.run('list_actions', { roleId: made.roleId })).blocked, ['po_send'], 'a block is no right somebody gains by a copy');
  assert.deepEqual(made.before, { memberId: b.ids.anna, role: b.role.Einkauf });
  ok(b.run('set_role', made.before));
  ok(b.run('archive_role', { roleId: made.roleId, idempotencyKey: `a-${++n}` }));
  assert.deepEqual(sorted(b.held('anna')), sorted(b.held('beat')));
  assert.equal(b.run('copy_role', { ...input, memberId: 'member_x', idempotencyKey: 'x' }).error, 'member_not_found');
});

test('an agent may plan and never gives a role by copying it, and explain_permission says so', () => {
  const b = book({ Lager: ['read_master_data'] }, { anna: 'Lager' });
  const plan = ok(b.run('plan_access_need', { memberId: b.ids.anna, may: ['read_sales'] }, b.agent));
  assert.equal('memberId' in by(plan, 'new_role').input, false);
  const before = b.rows();
  const give = { fromRoleId: b.role.Lager, name: 'Mehr', memberId: b.ids.anna, idempotencyKey: 'ag' };
  assert.equal(b.run('copy_role', give, b.agent).error, 'person_only');
  assert.equal(b.rows(), before);
  assert.notEqual(ok(b.run('explain_permission', { verb: 'copy_role', input: give }, b.agent)).verdict, 'execute');
});

test('nothing crosses into another workspace', () => {
  const b = book({ Lager: ['read_master_data'] }, { anna: 'Lager' });
  const other = mintWorkspace(b.deps, 'Beta Muster', 'ws-need-2').workspaceId;
  assert.equal(call(b.deps, 'plan_access_need', { workspaceId: other, memberId: b.ids.anna, may: ['pay'] }).error, 'member_not_found');
  assert.equal(call(b.deps, 'copy_role', { workspaceId: other, template: 'leer', name: 'X', memberId: b.ids.anna, idempotencyKey: 'o' }).error, 'member_not_found');
  assert.equal(ok(call(b.deps, 'list_roles', { workspaceId: other })).roles.some((r) => r.name === 'X'), false);
});
